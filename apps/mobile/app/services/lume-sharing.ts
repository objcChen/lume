import { AppState } from "react-native";
import OpenPGP from "react-native-fast-openpgp";
import { Buffer } from "buffer";
import { Mutex } from "async-mutex";
import { create } from "zustand";
import { isEncryptedContent, isDeleted, Note, Notebook } from "@notesnook/core";
import { Cipher, SerializedKey } from "@notesnook/crypto";
import { db } from "../common/database";
import { useNotebookStore } from "../stores/use-notebook-store";
import { useUserStore } from "../stores/use-user-store";
import { useSettingStore } from "../stores/use-setting-store";
import { useRelationStore } from "../stores/use-relation-store";
import Navigation from "./navigation";

const origin = "https://lume.objchen.cn";
const api = "/family-api/v2/shares";
const mutex = new Mutex();
const storageKey = "lume-sharing-v2";
const notebookEntry = "notebook-metadata";

export type SharedUpdate = { id: string; cipher: string };
export type SharedSeed = { title: string; html: string };
export type SharedEditorState = {
  key: string;
  version: string;
  seed: SharedSeed;
  updates: string[];
};
type EditingStatus = { shareId: string; entryId: string; usernames: string[] };
type Entry = { id: string; head: number; revision: number };
type Share = {
  id: string;
  kind: "note" | "notebook";
  sourceId: string;
  owner: string;
  role: "owner" | "editor";
  key: string;
  entries: Entry[];
  members: string[];
};
type Track = {
  shareId: string;
  entryId: string;
  seed: SharedSeed;
  revision: number;
  cursor: number;
  received: SharedUpdate[];
  pending: SharedUpdate[];
};
type Cache = {
  account: string;
  shares: Share[];
  notes: Record<string, Track>;
};

export const useLumeSharing = create<{
  notebookIds: Record<string, boolean>;
  noteIds: Record<string, boolean>;
  editing: Record<string, string>;
  changed: number;
}>(() => ({ notebookIds: {}, noteIds: {}, editing: {}, changed: 0 }));

let cache: Cache | undefined;
let editingTimeout: ReturnType<typeof setTimeout> | undefined;
let registered: string | undefined;
const keys = new Map<string, SerializedKey>();

export function lumeShareAccount() {
  const settings = useSettingStore.getState();
  const user = useUserStore.getState();
  if (
    settings.isAppLoading ||
    user.appLocked ||
    user.isLoggingOut ||
    settings.settings.serverUrls?.AUTH_HOST !== `${origin}/_auth` ||
    settings.settings.serverUrls?.API_HOST !== `${origin}/_sync`
  )
    return;
  return user.user?.id;
}

function assertAccount(account: string) {
  if (lumeShareAccount() !== account) throw new Error("共享会话已结束");
}

class ShareError extends Error {
  constructor(readonly status: number) {
    super(`共享服务暂不可用（${status}）`);
  }
}

async function request<T>(
  account: string,
  path = "",
  method = "GET",
  body?: object
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("共享请求超时"));
      controller.abort();
    }, 8000);
  });
  const perform = async () => {
    for (const refresh of [false, true]) {
      assertAccount(account);
      const token = await db.tokenManager.getAccessToken(
        ["notesnook.sync"],
        refresh
      );
      assertAccount(account);
      if (controller.signal.aborted) throw new Error("共享请求超时");
      if (!token) throw new Error("请先登录后再共享");
      const response = await fetch(`${origin}${api}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        signal: controller.signal,
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      assertAccount(account);
      if (response.status === 401 && !refresh) continue;
      if (!response.ok) throw new ShareError(response.status);
      const value = response.status === 204 ? undefined : await response.json();
      assertAccount(account);
      return value as T;
    }
    throw new ShareError(401);
  };
  try {
    return await Promise.race([perform(), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

function uuid() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(
    12,
    16
  )}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function notebookId(share: Share) {
  return share.role === "owner" ? share.sourceId : `lume-${share.id}`;
}

function entryPath(shareId: string, entryId: string) {
  return `/${shareId}/entries/${encodeURIComponent(entryId)}`;
}

async function openCache(account: string) {
  assertAccount(account);
  if (cache?.account === account) return cache;
  const key = await db.user.getMasterKey();
  if (!key) throw new Error("请先解锁笔记数据库");
  const encrypted = await db
    .storage()
    .read<Cipher<"base64">>(`${storageKey}:${account}`);
  const saved = encrypted
    ? (JSON.parse(await db.storage().decrypt(key, encrypted)) as Cache)
    : undefined;
  assertAccount(account);
  if (cache?.account === account) return cache;
  keys.clear();
  cache = saved || { account, shares: [], notes: {} };
  showIndicators(cache);
  return cache;
}

async function persist(data: Cache) {
  assertAccount(data.account);
  const key = await db.user.getMasterKey();
  if (!key) throw new Error("请先解锁笔记数据库");
  const encrypted = await db.storage().encrypt(key, JSON.stringify(data));
  assertAccount(data.account);
  await db.storage().write(`${storageKey}:${data.account}`, encrypted);
}

export function getLumeSharedNotes() {
  const account = lumeShareAccount();
  const ids = account && cache?.account === account
    ? Object.keys(useLumeSharing.getState().noteIds)
    : [];
  return db.notes.exportable.where((eb) =>
    ids.length ? eb("notes.id", "in", ids) : eb.val(false)
  );
}

function showIndicators(data: Cache) {
  const activeShares = new Set(
    data.shares
      .filter((share) => share.role === "editor" || share.members.length > 0)
      .map((share) => share.id)
  );
  useLumeSharing.setState((state) => ({
    notebookIds: Object.fromEntries(
      data.shares
        .filter((share) => share.kind === "notebook")
        .map((share) => [notebookId(share), true])
    ),
    noteIds: Object.fromEntries(
      Object.entries(data.notes)
        .filter(([, note]) => activeShares.has(note.shareId))
        .map(([id]) => [id, true])
    ),
    changed: state.changed + 1
  }));
}

async function register(account: string) {
  if (registered === account) return;
  const pair = await db.user.getInboxKeys();
  if (!pair) throw new Error("暂时无法初始化共享密钥");
  await request(account, "/identity", "PUT", { publicKey: pair.publicKey });
  registered = account;
}

async function shareKey(share: Share) {
  const cached = keys.get(share.id);
  if (cached) return cached;
  const pair = await db.user.getInboxKeys();
  if (!pair) throw new Error("暂时无法解锁共享内容");
  const key = JSON.parse(
    await OpenPGP.decrypt(share.key, pair.privateKey, "")
  ) as SerializedKey;
  keys.set(share.id, key);
  return key;
}

async function seal(key: SerializedKey, value: string) {
  return JSON.stringify(await db.storage().encrypt({ ...key }, value));
}

async function unseal(key: SerializedKey, cipher: string) {
  return db.storage().decrypt({ ...key }, JSON.parse(cipher));
}

async function noteSeed(note: Note): Promise<SharedSeed> {
  if (note.localOnly || (await db.vaults.itemExists(note))) {
    throw new Error("请先解除笔记的本机专用或保险库锁定状态");
  }
  const content = note.contentId
    ? await db.content.get(note.contentId)
    : undefined;
  if (
    content &&
    (isEncryptedContent(content) || isDeleted(content) || content.locked)
  ) {
    throw new Error("笔记正文当前不可用于共享");
  }
  if (content && content.type !== "tiptap")
    throw new Error("请在编辑器中保存一次后再共享");
  return { title: note.title, html: content?.data || "" };
}

async function putSeed(
  account: string,
  share: Share,
  entryId: string,
  seed: SharedSeed
) {
  if (share.entries.some((entry) => entry.id === entryId)) return;
  const cipher = await seal(await shareKey(share), JSON.stringify(seed));
  try {
    await request(account, entryPath(share.id, entryId), "PUT", {
      revision: 0,
      cipher
    });
  } catch (error) {
    if (!(error instanceof ShareError) || error.status !== 409) throw error;
    await request(account, entryPath(share.id, entryId));
  }
}

async function seedNotebook(account: string, share: Share, notebook: Notebook) {
  await putSeed(account, share, notebookEntry, {
    title: notebook.title,
    html: ""
  });
  const refs = await db.relations.from(notebook, "note").get();
  for (const { toId } of refs) {
    const note = await db.notes.note(toId);
    if (!note || note.localOnly || (await db.vaults.itemExists(note))) continue;
    if (toId.startsWith("lume-") || cache?.notes[toId]?.shareId === share.id)
      continue;
    if (cache?.notes[toId]) continue;
    const id = share.role === "editor" ? `by-${toId}` : toId;
    if (!share.entries.some((entry) => entry.id === id)) {
      await putSeed(account, share, id, await noteSeed(note));
    }
  }
}

export async function shareLumeItem(item: Note | Notebook, username: string) {
  const account = lumeShareAccount();
  if (!account) throw new Error("请先登录 Lume 再共享");
  if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(username))
    throw new Error("请输入对方的 Lume 用户名");
  await mutex.runExclusive(async () => {
    await register(account);
    const data = await openCache(account);
    if (item.id.startsWith("lume-")) throw new Error("请由原共享者添加成员");
    const seed = item.type === "note" ? await noteSeed(item) : undefined;
    let recipient: { subject: string; publicKey: string };
    try {
      recipient = await request(account, `/identity/${username}`);
    } catch (error) {
      if (!(error instanceof ShareError) || error.status !== 404) throw error;
      throw new Error("找不到已启用共享的用户名，请对方先登录新版 Lume");
    }
    if (recipient.subject === account) throw new Error("请输入对方的用户名");
    const { shares } = await request<{ shares: Share[] }>(account);
    let share = shares.find(
      (entry) =>
        entry.role === "owner" &&
        entry.sourceId === item.id &&
        entry.kind === item.type
    );
    if (
      !share &&
      item.type === "note" &&
      shares.some(
        (candidate) =>
          candidate.role === "owner" &&
          candidate.members.length &&
          candidate.entries.some((entry) => entry.id === item.id)
      )
    ) {
      throw new Error("这篇笔记已随笔记本共享。请在笔记本属性里添加成员");
    }
    if (!share && item.type === "notebook") {
      const refs = await db.relations.from(item, "note").get();
      const noteIds = new Set(refs.map((ref) => ref.toId));
      if (
        shares.some(
          (candidate) =>
            candidate.role === "owner" &&
            candidate.members.length &&
            candidate.entries.some((entry) => noteIds.has(entry.id))
        )
      ) {
        throw new Error("此笔记本包含已在其他位置共享的笔记");
      }
    }
    if (!share) {
      const pair = await db.user.getInboxKeys();
      if (!pair) throw new Error("暂时无法初始化共享密钥");
      const key = await db.crypto().generateRandomKey();
      const wrapped = await OpenPGP.encrypt(
        JSON.stringify(key),
        pair.publicKey
      );
      const id = uuid();
      await request(account, `/${id}`, "PUT", {
        kind: item.type,
        sourceId: item.id,
        key: wrapped
      });
      share = {
        id,
        kind: item.type,
        sourceId: item.id,
        owner: account,
        role: "owner",
        key: wrapped,
        entries: [],
        members: []
      };
      keys.set(id, key);
    }
    if (item.type === "notebook") await seedNotebook(account, share, item);
    else if (seed) await putSeed(account, share, item.id, seed);
    await request(account, `/${share.id}/members/${username}`, "PUT", {
      key: await OpenPGP.encrypt(
        JSON.stringify(await shareKey(share)),
        recipient.publicKey
      )
    });
    await synchronize(data);
  });
}

function shareVersion(entry: Track) {
  return JSON.stringify([entry.revision, entry.cursor, entry.pending.map(({ id }) => id)]);
}

export async function sharedEditorState(
  noteId: string
): Promise<SharedEditorState | undefined> {
  const account = lumeShareAccount();
  if (!account) return;
  const data = await openCache(account);
  const entry = data.notes[noteId];
  if (!entry) return;
  const share = data.shares.find((share) => share.id === entry.shareId);
  if (!share) return;
  const key = await shareKey(share);
  const version = shareVersion(entry);
  const updates = await Promise.all(
    [...entry.received, ...entry.pending].map((update) =>
      unseal(key, update.cipher)
    )
  );
  assertAccount(account);
  return {
    key: `${entry.shareId}/${entry.entryId}`,
    version,
    seed: entry.seed,
    updates
  };
}

export async function saveSharedUpdate(
  noteId: string,
  documentKey: string,
  updateId: string,
  update: string,
  expectedVersion?: string,
  authorize?: () => boolean
) {
  if (!/^[0-9a-f-]{36}$/.test(updateId) || update.length > 180_000)
    throw new Error("共享更新过大或格式无效");
  const account = lumeShareAccount();
  if (!account) return false;
  return mutex.runExclusive(async () => {
    const data = await openCache(account);
    const entry = data.notes[noteId];
    if (!entry || `${entry.shareId}/${entry.entryId}` !== documentKey ||
        (expectedVersion !== undefined && shareVersion(entry) !== expectedVersion) ||
        (authorize && !authorize())) return false;
    const share = data.shares.find((share) => share.id === entry.shareId);
    if (!share) return false;
    if (
      entry.pending.some(({ id }) => id === updateId) ||
      entry.received.some(({ id }) => id === updateId)
    )
      return true;
    const pending = {
      id: updateId,
      cipher: await seal(await shareKey(share), update)
    };
    if (authorize && !authorize()) return false;
    assertAccount(account);
    entry.pending.push(pending);
    try {
      await persist(data);
    } catch (error) {
      entry.pending.pop();
      throw error;
    }
    return true;
  });
}

export async function commitAssistantSharedUpdate(
  noteId: string,
  state: Pick<SharedEditorState, "key" | "version">,
  update: string,
  authorize: () => boolean
) {
  return saveSharedUpdate(noteId, state.key, uuid(), update, state.version, authorize);
}

export function markLumeNoteEditing(noteId: string) {
  const account = lumeShareAccount();
  const entry = cache?.account === account ? cache?.notes[noteId] : undefined;
  if (
    !account || !entry || AppState.currentState !== "active"
  ) return;

  void request(account, `${entryPath(entry.shareId, entry.entryId)}/editing`, "PUT")
    .catch(() => {
      // Presence is best effort and must not be replayed like document changes.
    });
}

function showEditing(data: Cache, statuses: EditingStatus[]) {
  assertAccount(data.account);
  const labels = new Map(statuses.map(({ shareId, entryId, usernames }) => [
    `${shareId}/${entryId}`, usernames.join("、")
  ]));
  const editing: Record<string, string> = {};
  for (const [noteId, { shareId, entryId }] of Object.entries(data.notes)) {
    const label = labels.get(`${shareId}/${entryId}`);
    if (label) editing[noteId] = label;
  }

  useLumeSharing.setState({ editing });
  clearTimeout(editingTimeout);
  if (labels.size) {
    editingTimeout = setTimeout(() => useLumeSharing.setState({ editing: {} }), 5000);
  }
}

async function synchronize(previous: Cache) {
  const account = previous.account;
  const previousShares = previous.shares;
  const { shares, editing = [] } = await request<{
    shares: Share[];
    editing?: EditingStatus[];
  }>(account);
  showEditing(previous, editing);
  let changed = JSON.stringify(previousShares) !== JSON.stringify(shares);
  const data: Cache = { account, shares, notes: { ...previous.notes } };
  let notebooksChanged = false;
  for (const share of shares) {
    if (share.role === "owner" && !share.members.length) continue;
    const key = await shareKey(share);
    const parent = share.kind === "notebook" ? notebookId(share) : undefined;
    if (
      parent &&
      share.role === "editor" &&
      !(await db.notebooks.notebook(parent))
    ) {
      const meta = await request<{ cipher: string }>(
        account,
        entryPath(share.id, notebookEntry)
      );
      const seed = JSON.parse(await unseal(key, meta.cipher)) as SharedSeed;
      assertAccount(account);
      await db.notebooks.add({ id: parent, title: seed.title });
      notebooksChanged = true;
    }
    if (parent) {
      const notebook = await db.notebooks.notebook(parent);
      if (notebook) await seedNotebook(account, share, notebook);
    }
    for (const entry of share.entries) {
      if (entry.id === notebookEntry) continue;
      const ownId = entry.id.startsWith("by-") ? entry.id.slice(3) : entry.id;
      const locallyAdded =
        entry.id.startsWith("by-") &&
        parent &&
        (await db.relations
          .from({ id: parent, type: "notebook" }, "note")
          .has(ownId));
      const id =
        locallyAdded || (share.role === "owner" && !entry.id.startsWith("by-"))
          ? ownId
          : `lume-${share.id}-${entry.id}`;
      if (data.notes[id] && data.notes[id].shareId !== share.id) continue;
      const path = entryPath(share.id, entry.id);
      let local = data.notes[id];
      if (!local) {
        const value = await request<{ cipher: string; revision: number }>(
          account,
          path
        );
        const seed = JSON.parse(await unseal(key, value.cipher)) as SharedSeed;
        assertAccount(account);
        if (id !== entry.id && !(await db.notes.note(id))) {
          if (await db.notes.exists(id)) continue;
          await db.notes.add({
            id,
            title: seed.title,
            content: { type: "tiptap", data: seed.html },
            localOnly: true
          });
          if (parent)
            await db.relations.add(
              { id: parent, type: "notebook" },
              { id, type: "note" }
            );
        }
        local = data.notes[id] = {
          shareId: share.id,
          entryId: entry.id,
          seed,
          revision: value.revision,
          cursor: 0,
          received: [],
          pending: []
        };
        changed = true;
      }
      for (const update of local.pending.slice(0, 8)) {
        await request(account, `${path}/updates/${update.id}`, "PUT", {
          cipher: update.cipher
        });
      }
      if (entry.head > local.cursor || local.pending.length) {
        const page = await request<{
          updates: (SharedUpdate & { seq: number })[];
          next: number;
        }>(account, `${path}/updates?after=${local.cursor}`);
        if (page.updates.length) {
          const acknowledged = new Set(page.updates.map((update) => update.id));
          data.notes[id] = {
            ...local,
            received: [...local.received, ...page.updates],
            cursor: page.next,
            pending: local.pending.filter((update) => !acknowledged.has(update.id))
          };
          changed = true;
        }
      }
    }
  }
  for (const [id, entry] of Object.entries(data.notes)) {
    if (
      shares.some(
        (share) =>
          share.id === entry.shareId &&
          share.entries.some((candidate) => candidate.id === entry.entryId)
      )
    )
      continue;
    assertAccount(account);
    if (id.startsWith("lume-") && (await db.notes.note(id)))
      await db.notes.remove(id);
    delete data.notes[id];
    changed = true;
  }
  for (const share of previousShares) {
    if (
      share.kind === "notebook" &&
      share.role === "editor" &&
      !shares.some((item) => item.id === share.id)
    ) {
      assertAccount(account);
      if (await db.notebooks.notebook(notebookId(share))) {
        await db.notebooks.remove(notebookId(share));
        notebooksChanged = true;
      }
      keys.delete(share.id);
    }
  }
  if (changed) {
    await persist(data);
    assertAccount(account);
    cache = data;
    showIndicators(data);
    if (notebooksChanged) useNotebookStore.getState().refresh();
    useRelationStore.getState().update();
    Navigation.queueRoutesForUpdate();
  }
}

export function syncLumeSharing() {
  const account = lumeShareAccount();
  if (!account || AppState.currentState !== "active" || mutex.isLocked())
    return;
  void mutex
    .runExclusive(async () => {
      const data = await openCache(account);
      await register(account);
      await synchronize(data);
    })
    .catch(() => {
      // Polling resumes when the app returns to the foreground or reconnects.
    });
}

export function clearLumeSharing() {
  cache = undefined;
  registered = undefined;
  keys.clear();
  clearTimeout(editingTimeout);
  useLumeSharing.setState({ noteIds: {}, notebookIds: {}, editing: {}, changed: 0 });
}
