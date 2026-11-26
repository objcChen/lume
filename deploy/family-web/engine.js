import * as Y from "yjs";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const subject = /^[A-Za-z0-9_.:@-]{1,255}$/;
const remote = Symbol("remote update");
const encoder = new TextEncoder();

class RequestError extends Error {
  constructor(status) {
    super(`Shared notes request failed (${status})`);
    this.status = status;
  }
}

function networkError(error) {
  return error instanceof TypeError || error?.name === "TimeoutError" ||
    error?.status === 429 || error?.status >= 500;
}

function base64(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64(value) {
  return Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (character) => character.charCodeAt(0)
  );
}

function database(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("documents", { keyPath: "id" });
      const updates = request.result.createObjectStore("updates", {
        keyPath: ["documentId", "id"],
      });
      updates.createIndex("document", "documentId");
      updates.createIndex("outbox", "outboxId");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transaction(db, stores, mode, run) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let request;
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error ?? new Error("Shared storage transaction aborted"));
    try {
      request = run(tx);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

function associatedData(documentId, updateId) {
  return encoder.encode(`notesnook-family-v1:${documentId}:${updateId}`);
}

async function encrypt(key, documentId, updateId, update) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: "AES-GCM",
    iv,
    additionalData: associatedData(documentId, updateId),
  }, key, update);
  const output = new Uint8Array(13 + ciphertext.byteLength);
  output[0] = 1;
  output.set(iv, 1);
  output.set(new Uint8Array(ciphertext), 13);
  return output;
}

async function decrypt(key, documentId, updateId, envelope) {
  if (envelope.length < 30 || envelope[0] !== 1) {
    throw new Error("Invalid encrypted shared update");
  }
  return new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: envelope.subarray(1, 13),
    additionalData: associatedData(documentId, updateId),
  }, key, envelope.subarray(13)));
}

async function openKey(secret) {
  return crypto.subtle.importKey("raw", fromBase64(secret), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

class DocumentSession {
  constructor(client, record, key) {
    this.client = client;
    this.id = record.id;
    this.role = record.role;
    this.cursor = record.cursor;
    this.key = key;
    this.status = "syncing";
    this.doc = new Y.Doc();
    this.listeners = new Set();
    this.saving = Promise.resolve();
    this.closed = false;
    this.onUpdate = (update, origin) => {
      if (origin === remote || this.closed) return;
      const id = crypto.randomUUID();
      this.saving = this.saving.then(async () => {
        const envelope = await encrypt(this.key, this.id, id, update);
        await this.client.saveUpdate({ documentId: this.id, id, envelope, outboxId: this.id });
      });
      this.saving.catch(() => this.setStatus("local-error"));
      this.setStatus("syncing");
      clearTimeout(this.localTimer);
      this.localTimer = setTimeout(() => void this.sync(), 100);
    };
  }

  setStatus(status) {
    if (status === this.status) return;
    this.status = status;
    for (const listener of this.listeners) listener(this);
  }

  setRole(role) {
    if (this.role === role || !["owner", "editor", "viewer"].includes(role)) return;
    this.role = role;
    for (const listener of this.listeners) listener(this);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start() {
    const cached = await this.client.getUpdates(this.id);
    const updates = await Promise.all(cached.map((op) =>
      decrypt(this.key, this.id, op.id, op.envelope)
    ));
    this.doc.transact(() => {
      for (const update of updates) Y.applyUpdate(this.doc, update);
    }, remote);
    this.doc.on("update", this.onUpdate);
  }

  monitor() {
    this.timer = setInterval(() => void this.sync(), 1250);
    this.online = () => void this.sync();
    globalThis.addEventListener?.("online", this.online);
  }

  async pull() {
    let hasMore;
    do {
      const page = await this.client.request(
        `/${this.id}/updates?after=${this.cursor}&limit=32`
      );
      const encrypted = page.updates.map((entry) => ({
        documentId: this.id,
        id: entry.id,
        envelope: fromBase64(entry.data),
      }));
      const updates = await Promise.all(encrypted.map((entry) =>
        decrypt(this.key, this.id, entry.id, entry.envelope)
      ));
      if (this.closed) return;
      this.setRole(page.role);
      await this.client.savePage(this.id, page.next, encrypted, this.role);
      this.cursor = page.next;
      this.doc.transact(() => {
        for (const update of updates) Y.applyUpdate(this.doc, update);
      }, remote);
      hasMore = page.has_more;
    } while (hasMore && !this.closed);
  }

  sync() {
    if (this.closed || this.status === "forbidden") return Promise.resolve();
    this.syncing ??= this.runSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  async runSync() {
    const lastSave = this.saving;
    try {
      await lastSave;
    } catch {
      this.setStatus("local-error");
      return;
    }
    try {
      const pending = await this.client.getPending(this.id);
      for (const { documentId, id, envelope } of pending) {
        if (this.closed) return;
        await this.client.request(`/${this.id}/updates/${id}`, {
          method: "PUT",
          type: "application/octet-stream",
          body: envelope,
        });
        await this.client.saveUpdate({ documentId, id, envelope });
      }
      if (this.closed) return;
      await this.pull();
      if (!this.closed && this.saving === lastSave) this.setStatus("synced");
    } catch (error) {
      if (this.closed) return;
      if (error?.status === 404) {
        try {
          await this.client.markInaccessible(this.id);
        } catch {
          this.setStatus("forbidden");
          return;
        }
        this.setStatus("forbidden");
      } else if (error?.status === 403) {
        this.setRole("viewer");
        this.setStatus("error");
      } else if (error?.status === 401) {
        this.setStatus("signed-out");
      } else {
        this.setStatus(networkError(error) ? "offline" : "error");
      }
    }
  }

  close() {
    this.closing ??= this.release();
    return this.closing;
  }

  async release() {
    this.closed = true;
    clearTimeout(this.localTimer);
    clearInterval(this.timer);
    globalThis.removeEventListener?.("online", this.online);
    this.doc.off("update", this.onUpdate);
    try {
      await Promise.all([this.saving, this.syncing]);
    } finally {
      this.listeners.clear();
      this.doc.destroy();
      if (this.client.sessions.get(this.id) === this) this.client.sessions.delete(this.id);
    }
  }
}

export class SharedNotes {
  constructor({ accountId, getAccessToken, base = "/family-api/v1/documents" }) {
    if (typeof accountId !== "string" || !subject.test(accountId) ||
        !/^\/(?!\/)[A-Za-z0-9/-]+$/.test(base)) {
      throw new Error("Invalid shared notes configuration");
    }
    this.getAccessToken = getAccessToken;
    this.base = base;
    this.sessions = new Map();
    this.opening = new Map();
    this.db = database(`notesnook-shared:${base}:${accountId}`);
    this.abort = new AbortController();
  }

  async request(path, options = {}) {
    for (const refresh of [false, true]) {
      this.checkOpen();
      const token = await this.getAccessToken(refresh);
      if (!token) throw new RequestError(401);
      this.checkOpen();
      const headers = { Authorization: `Bearer ${token}` };
      if (options.type) headers["Content-Type"] = options.type;
      const request = new AbortController();
      const cancel = () => request.abort();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        cancel();
      }, 12000);
      this.abort.signal.addEventListener("abort", cancel, { once: true });
      try {
        const response = await fetch(this.base + path, {
          method: options.method ?? "GET",
          body: options.body,
          headers,
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          signal: request.signal,
        });
        if (response.status === 401 && !refresh) continue;
        if (!response.ok) throw new RequestError(response.status);
        return response.status === 204 ? null : await response.json();
      } catch (error) {
        if (timedOut) throw new DOMException("Shared notes request timed out", "TimeoutError");
        throw error;
      } finally {
        clearTimeout(timer);
        this.abort.signal.removeEventListener("abort", cancel);
      }
    }
  }

  checkOpen() {
    if (this.abort.signal.aborted)
      throw new DOMException("Shared notes account was closed", "AbortError");
  }

  async getUpdates(id) {
    return transaction(await this.db, ["updates"], "readonly", (tx) =>
      tx.objectStore("updates").index("document").getAll(id)
    );
  }

  async getPending(id) {
    return transaction(await this.db, ["updates"], "readonly", (tx) =>
      tx.objectStore("updates").index("outbox").getAll(id)
    );
  }

  async saveUpdate(update) {
    return transaction(await this.db, ["updates"], "readwrite", (tx) =>
      tx.objectStore("updates").put(update)
    );
  }

  async getDocument(id) {
    return transaction(await this.db, ["documents"], "readonly", (tx) =>
      tx.objectStore("documents").get(id)
    );
  }

  async saveDocument(record) {
    return transaction(await this.db, ["documents"], "readwrite", (tx) =>
      tx.objectStore("documents").put(record)
    );
  }

  async markInaccessible(id) {
    return transaction(await this.db, ["documents"], "readwrite", (tx) => {
      const store = tx.objectStore("documents");
      const read = store.get(id);
      read.onsuccess = () => {
        if (read.result) store.put({ ...read.result, accessible: false });
      };
    });
  }

  async savePage(id, cursor, updates, role) {
    return transaction(await this.db, ["documents", "updates"], "readwrite", (tx) => {
      const documents = tx.objectStore("documents");
      const store = tx.objectStore("updates");
      const read = documents.get(id);
      read.onsuccess = () => {
        const record = read.result;
        if (!record) {
          tx.abort();
          return;
        }
        for (const update of updates) store.put(update);
        documents.put({ ...record, cursor: Math.max(record.cursor, cursor), role });
      };
    });
  }

  async list() {
    const local = await transaction(await this.db, ["documents"], "readonly", (tx) =>
      tx.objectStore("documents").getAll()
    );
    const byId = new Map(local.map((record) => [record.id, record]));
    try {
      const { documents } = await this.request("");
      const accessible = new Set(documents.map(({ id }) => id));
      await transaction(await this.db, ["documents"], "readwrite", (tx) => {
        const store = tx.objectStore("documents");
        for (const { id, role, head } of documents) {
          const read = store.get(id);
          read.onsuccess = () => {
            if (read.result) store.put({ ...read.result, role, head, accessible: true });
          };
          this.sessions.get(id)?.setRole(role);
        }
        for (const { id } of local) {
          if (accessible.has(id)) continue;
          const read = store.get(id);
          read.onsuccess = () => {
            if (read.result) store.put({ ...read.result, accessible: false });
          };
          this.sessions.get(id)?.setStatus("forbidden");
        }
      });
      return documents.map((record) => ({ ...record, hasKey: !!byId.get(record.id)?.secret }));
    } catch (error) {
      if (!networkError(error)) throw error;
      return local.filter((record) => record.accessible).map(({ id, role, head, secret }) =>
        ({ id, role, head, hasKey: !!secret })
      );
    }
  }

  async create(title = "未命名笔记") {
    const id = crypto.randomUUID();
    const secret = base64(crypto.getRandomValues(new Uint8Array(32)));
    await this.request(`/${id}`, { method: "PUT" });
    await this.saveDocument({ id, secret, role: "owner", cursor: 0, head: 0, accessible: true });
    const session = await this.open(id);
    session.doc.getText("title").insert(0, title || "未命名笔记");
    await session.sync();
    return session;
  }

  async readTitle(id) {
    const open = this.sessions.get(id);
    if (open && !open.closed) return open.doc.getText("title").toString();
    const record = await this.getDocument(id);
    if (!record?.accessible || !record.secret) return "";
    const key = await openKey(record.secret);
    const updates = await this.getUpdates(id);
    const document = new Y.Doc();
    try {
      for (const update of updates) {
        Y.applyUpdate(document, await decrypt(key, id, update.id, update.envelope));
      }
      return document.getText("title").toString();
    } finally {
      document.destroy();
    }
  }

  async open(id) {
    this.checkOpen();
    const current = this.sessions.get(id);
    if (current && !current.closed) return current;
    if (this.opening.has(id)) return this.opening.get(id);
    const opening = this.openStored(id).finally(() => this.opening.delete(id));
    this.opening.set(id, opening);
    return opening;
  }

  async openStored(id) {
    const record = await this.getDocument(id);
    if (!record?.accessible) throw new RequestError(404);
    const session = new DocumentSession(this, record, await openKey(record.secret));
    try {
      await session.start();
      this.checkOpen();
      this.sessions.set(id, session);
      await session.sync();
      this.checkOpen();
      session.monitor();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  async acceptInvite(code) {
    const match = /^nn-family-v1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(code.trim());
    if (!match || !uuid.test(match[1])) throw new Error("Invalid shared note invitation");
    const [, id, secret] = match;
    const document = (await this.list()).find((item) => item.id === id);
    if (!document) throw new RequestError(404);
    const page = await this.request(`/${id}/updates?after=0&limit=1`);
    const first = page.updates[0];
    if (!first) throw new Error("The shared note has not synchronized");
    await decrypt(await openKey(secret), id, first.id, fromBase64(first.data));
    const previous = await this.getDocument(id);
    if (!previous) {
      await this.saveDocument({ ...document, secret, cursor: 0, accessible: true });
    } else if (previous.secret !== secret) {
      throw new Error("The invitation does not match the locally saved key");
    }
    return this.open(id);
  }

  async invite(id, accountId, role = "editor") {
    if (typeof accountId !== "string" || !subject.test(accountId) ||
        !["editor", "viewer"].includes(role)) {
      throw new Error("Invalid member or role");
    }
    const session = await this.open(id);
    await session.sync();
    if (session.status !== "synced" || session.cursor === 0) {
      throw new Error("Synchronize the shared note before inviting a member");
    }
    const { secret } = await this.getDocument(id);
    await this.request(`/${id}/members/${encodeURIComponent(accountId)}`, {
      method: "PUT",
      type: "application/json",
      body: JSON.stringify({ role }),
    });
    return `nn-family-v1.${id}.${secret}`;
  }

  async revoke(id, accountId) {
    if (!uuid.test(id) || typeof accountId !== "string" || !subject.test(accountId)) {
      throw new Error("Invalid document or member");
    }
    await this.request(`/${id}/members/${encodeURIComponent(accountId)}`, { method: "DELETE" });
  }

  async close() {
    this.abort.abort();
    await Promise.allSettled(this.opening.values());
    try {
      await Promise.all([...this.sessions.values()].map((session) => session.close()));
    } finally {
      (await this.db).close();
    }
  }
}
