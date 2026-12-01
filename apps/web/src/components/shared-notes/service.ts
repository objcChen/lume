import {
  hosts,
  isDeleted,
  isEncryptedContent,
  type Note,
  type Notebook
} from "@notesnook/core";
import type { Cipher, SerializedKey } from "@notesnook/crypto";
import { createTiptapSchema } from "@notesnook/editor";
import { Mutex } from "async-mutex";
import * as pgp from "openpgp";
import { create } from "zustand";
import { projectSharedNote } from "@notesnook/editor/shared-document.js";
import { db } from "../../common/db";
import { desktop } from "../../common/desktop-bridge";
import { useKeyStore } from "../../interfaces/key-store";
import { useStore as useUserStore } from "../../stores/user-store";
import { retainPendingUpdates, type SharedUpdate } from "./pending-updates";

const origin = "https://lume.objchen.cn";
const notebookEntry = "notebook-metadata";
const remoteNotice = "共享服务暂不可用。";
const mutex = new Mutex();
const keys = new Map<string, SerializedKey>();
let registered: string | undefined;
let cache: Cache | undefined;
let generation = 0;
let pollInProgress = false;
const lastEditing = new Map<string, number>();

export type SharedNote = {
  shareId: string;
  id: string;
  title: string;
  headline?: string;
  owner: boolean;
  notebookTitle?: string;
};
type Entry = { id: string; head: number; revision: number };
type Share = {
  id: string;
  kind: "note" | "notebook";
  sourceId: string;
  key: string;
  role: "owner" | "editor";
  members: string[];
  entries: Entry[];
};
type Seed = { title: string; html: string };
type Track = {
  shareId: string;
  entryId: string;
  seed: Seed;
  revision: number;
  cursor: number;
  received: SharedUpdate[];
  pending: SharedUpdate[];
};
type Cache = {
  account: string;
  shares: Share[];
  tracks: Record<string, Track>;
};
type Session = { account: string; generation: number };

export const useSharedNotes = create<{
  notes: Record<string, SharedNote>;
  notebooks: Record<string, boolean>;
  incomingNotebooks: Record<string, string>;
  editing: Record<string, string>;
  loaded: boolean;
  revision: number;
}>(() => ({
  notes: {},
  notebooks: {},
  incomingNotebooks: {},
  editing: {},
  loaded: false,
  revision: 0
}));

export function hasIntegratedSharing() {
  return (
    hosts.API_HOST === `${origin}/_sync` &&
    hosts.AUTH_HOST === `${origin}/_auth`
  );
}

export function sharingAccount() {
  if (hasIntegratedSharing() && !useKeyStore.getState().isLocked)
    return useUserStore.getState().user?.id;
}

function assertSession(session: Session) {
  if (generation !== session.generation || sharingAccount() !== session.account)
    throw new Error("共享会话已结束。");
}

class ShareError extends Error {
  constructor(readonly status: number) {
    super(remoteNotice);
  }
}

async function request<T>(
  session: Session,
  path = "",
  method: "GET" | "PUT" = "GET",
  body?: object
) {
  for (const refresh of [false, true]) {
    assertSession(session);
    const token = await db.tokenManager.getAccessToken(
      ["notesnook.sync"],
      refresh
    );
    assertSession(session);
    if (!token) throw new Error("请重新登录 Lume。");
    const json = body && JSON.stringify(body);
    const { status, data } = desktop
      ? method === "PUT"
        ? await desktop.sharing.write.mutate({ path, token, body: json })
        : await desktop.sharing.read.query({ path, token })
      : await fetch(`${origin}/family-api/v2/shares${path}`, {
          method,
          body: json,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(json ? { "Content-Type": "application/json" } : {})
          },
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(12_000)
        }).then(async (response) => ({
          status: response.status,
          data:
            response.ok && response.status !== 204
              ? await response.json()
              : null
        }));
    assertSession(session);
    if (status === 401 && !refresh) continue;
    if (status < 200 || status >= 300) throw new ShareError(status);
    return data as T;
  }
  throw new ShareError(401);
}

const cacheKey = (account: string) => `lume-desktop-shares-v1:${account}`;
const pathFor = (shareId: string, entryId: string) =>
  `/${shareId}/entries/${encodeURIComponent(entryId)}`;
const keyFor = ({ shareId, entryId }: Track) => `${shareId}/${entryId}`;
const versionFor = ({ revision, cursor, pending }: Track) =>
  JSON.stringify([revision, cursor, pending.map(({ id }) => id)]);
const active = (share: Share) =>
  share.role === "editor" || share.members.length > 0;

async function openCache(session: Session) {
  assertSession(session);
  if (cache?.account === session.account) return cache;
  const key = await db.user.getMasterKey();
  if (!key) throw new Error("请先解锁笔记数据库。");
  const cipher = await db
    .storage()
    .read<Cipher<"base64">>(cacheKey(session.account));
  const saved = cipher
    ? (JSON.parse(await db.storage().decrypt(key, cipher)) as Cache)
    : undefined;
  assertSession(session);
  cache =
    saved?.account === session.account
      ? saved
      : { account: session.account, shares: [], tracks: {} };
  return cache;
}

async function persist(session: Session, data: Cache) {
  assertSession(session);
  const key = await db.user.getMasterKey();
  if (!key) throw new Error("请先解锁笔记数据库。");
  const cipher = await db.storage().encrypt(key, JSON.stringify(data));
  assertSession(session);
  await db.storage().write(cacheKey(session.account), cipher);
  assertSession(session);
  cache = data;
}

async function register(session: Session) {
  if (registered === session.account) return;
  const pair = await db.user.getInboxKeys();
  if (!pair) throw new Error("暂时无法初始化共享密钥。");
  await request(session, "/identity", "PUT", { publicKey: pair.publicKey });
  registered = session.account;
}

async function unwrap(session: Session, share: Share) {
  const existing = keys.get(share.id);
  if (existing) return existing;
  const pair = await db.user.getInboxKeys();
  if (!pair) throw new Error("无法解锁共享笔记。");
  const key = JSON.parse(
    await db.storage().decryptPGPMessage(pair.privateKey, share.key)
  ) as SerializedKey;
  assertSession(session);
  keys.set(share.id, key);
  return key;
}

async function wrap(key: SerializedKey, publicKey: string) {
  return pgp.encrypt({
    message: await pgp.createMessage({ text: JSON.stringify(key) }),
    encryptionKeys: await pgp.readKey({ armoredKey: publicKey })
  });
}

const seal = async (key: SerializedKey, value: string) =>
  JSON.stringify(await db.storage().encrypt({ ...key }, value));
const unseal = (key: SerializedKey, cipher: string) =>
  db.storage().decrypt({ ...key }, JSON.parse(cipher));

async function noteSeed(note: Note): Promise<Seed> {
  if (note.localOnly || (await db.vaults.itemExists(note)))
    throw new Error("请先解除笔记的本机专用或保险库锁定状态。");
  const content = note.contentId && (await db.content.get(note.contentId));
  if (
    content &&
    (isEncryptedContent(content) ||
      isDeleted(content) ||
      content.locked ||
      content.type !== "tiptap")
  )
    throw new Error("请在编辑器中保存正文后再共享。");
  return { title: note.title, html: content ? content.data : "" };
}

async function putSeed(session: Session, share: Share, id: string, seed: Seed) {
  if (share.entries.some((entry) => entry.id === id)) return;
  const path = pathFor(share.id, id);
  const cipher = await seal(await unwrap(session, share), JSON.stringify(seed));
  try {
    await request(session, path, "PUT", { revision: 0, cipher });
  } catch (error) {
    if (!(error instanceof ShareError) || error.status !== 409) throw error;
    await request(session, path);
  }
}

async function notebookNotes(notebook: Notebook) {
  const refs = await db.relations.from(notebook, "note").get();
  return refs.map((ref) => ref.toId);
}

async function seedNotebook(
  session: Session,
  share: Share,
  notebook: Notebook,
  tracks: Cache["tracks"]
) {
  await putSeed(session, share, notebookEntry, {
    title: notebook.title,
    html: ""
  });
  for (const id of await notebookNotes(notebook)) {
    if (
      id.startsWith("lume-") ||
      tracks[id] ||
      share.entries.some((entry) => entry.id === id)
    )
      continue;
    const note = await db.notes.note(id);
    if (!note || note.localOnly || (await db.vaults.itemExists(note))) continue;
    await putSeed(session, share, id, await noteSeed(note));
  }
}

export async function shareItem(item: Note | Notebook, username: string) {
  const account = sharingAccount();
  if (!account) throw new Error("请先登录 Lume。");
  if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(username))
    throw new Error("请输入对方的 Lume 用户名。");
  if (item.id.startsWith("lume-")) throw new Error("请由原共享者添加成员。");
  const session = { account, generation };
  await mutex.runExclusive(async () => {
    const data = await openCache(session);
    const seed = item.type === "note" ? await noteSeed(item) : undefined;
    await register(session);
    let recipient: { subject: string; publicKey: string };
    try {
      recipient = await request(session, `/identity/${username}`);
    } catch (error) {
      if (!(error instanceof ShareError) || error.status !== 404) throw error;
      throw new Error("找不到已启用共享的用户名，请对方先登录新版 Lume。");
    }
    if (recipient.subject === account) throw new Error("请输入对方的用户名。");
    const { shares } = await request<{ shares: Share[] }>(session);
    let share = shares.find(
      (entry) =>
        entry.role === "owner" &&
        entry.sourceId === item.id &&
        entry.kind === item.type
    );
    if (!share) {
      const ids = new Set(
        item.type === "note" ? [item.id] : await notebookNotes(item)
      );
      if (
        shares.some(
          (candidate) =>
            active(candidate) && candidate.entries.some(({ id }) => ids.has(id))
        )
      )
        throw new Error("笔记已在其他位置共享，请在原共享位置添加成员。");
      const pair = await db.user.getInboxKeys();
      if (!pair) throw new Error("暂时无法初始化共享密钥。");
      const key = await db.crypto().generateRandomKey();
      const wrapped = await wrap(key, pair.publicKey);
      const id = crypto.randomUUID();
      await request(session, `/${id}`, "PUT", {
        kind: item.type,
        sourceId: item.id,
        key: wrapped
      });
      share = {
        id,
        kind: item.type,
        sourceId: item.id,
        key: wrapped,
        role: "owner",
        entries: [],
        members: []
      };
      keys.set(id, key);
    }
    if (item.type === "notebook")
      await seedNotebook(session, share, item, data.tracks);
    else if (seed) await putSeed(session, share, item.id, seed);
    await request(session, `/${share.id}/members/${username}`, "PUT", {
      key: await wrap(await unwrap(session, share), recipient.publicKey)
    });
  });
  void pollSharing();
}

function projectedId(share: Share, entryId: string) {
  return share.role === "owner" && !entryId.startsWith("by-")
    ? entryId
    : `lume-${share.id}-${entryId}`;
}

export async function createIncomingNotebookNote(
  shareId: string,
  requestId: string
) {
  const account = sharingAccount();
  if (!account) throw new Error("请先登录 Lume。");
  const session = { account, generation };
  await mutex.runExclusive(async () => {
    const data = await openCache(session);
    const share = data.shares.find(
      (item) =>
        item.id === shareId &&
        item.kind === "notebook" &&
        item.role === "editor"
    );
    if (!share) throw new Error("这本笔记本已停止共享。");
    await putSeed(session, share, `by-${requestId}`, { title: "", html: "" });
  });
  await pollSharing();
}

async function trackState(session: Session, data: Cache, track: Track) {
  const share = data.shares.find((share) => share.id === track.shareId);
  if (!share) throw new Error("这篇笔记已停止共享。");
  const key = await unwrap(session, share);
  const updates = await Promise.all(
    [...track.received, ...track.pending].map(({ cipher }) =>
      unseal(key, cipher)
    )
  );
  assertSession(session);
  return {
    key: keyFor(track),
    version: versionFor(track),
    seed: track.seed,
    updates
  };
}

let schema: ReturnType<typeof createTiptapSchema> | undefined;
async function publish(session: Session, data: Cache) {
  const notes: Record<string, SharedNote> = {};
  const notebooks: Record<string, boolean> = {};
  const incomingNotebooks: Record<string, string> = {};
  for (const share of data.shares) {
    if (!active(share)) continue;
    const notebookTitle =
      data.tracks[`${share.id}/${notebookEntry}`]?.seed.title;
    if (share.kind === "notebook") {
      if (share.role === "owner") notebooks[share.sourceId] = true;
      else if (notebookTitle !== undefined)
        incomingNotebooks[share.id] = notebookTitle || "未命名笔记本";
    }
    for (const entry of share.entries) {
      if (entry.id === notebookEntry) continue;
      const id = projectedId(share, entry.id);
      const track = data.tracks[id];
      if (!track || track.shareId !== share.id) continue;
      const state = await trackState(session, data, track);
      schema ??= createTiptapSchema({ isMobile: true, placeholder: " " });
      const projection = projectSharedNote(schema, state);
      notes[id] = {
        id,
        shareId: share.id,
        title: projection.title ?? track.seed.title,
        headline: projection.text?.replace(/\s+/g, " ").trim().slice(0, 400),
        owner: share.role === "owner",
        notebookTitle
      };
    }
  }
  assertSession(session);
  useSharedNotes.setState((state) => ({
    notes,
    notebooks,
    incomingNotebooks,
    loaded: true,
    revision: state.revision + 1
  }));
}

async function synchronize(session: Session, previous: Cache) {
  const { shares, editing = [] } = await request<{
    shares: Share[];
    editing?: { shareId: string; entryId: string; usernames: string[] }[];
  }>(session);
  const tracks: Cache["tracks"] = {};
  const labels: Record<string, string> = {};
  for (const share of shares) {
    if (!active(share)) continue;
    const key = await unwrap(session, share);
    for (const entry of share.entries) {
      const id =
        entry.id === notebookEntry
          ? `${share.id}/${entry.id}`
          : projectedId(share, entry.id);
      if (tracks[id]) continue;
      const path = pathFor(share.id, entry.id);
      let track = previous.tracks[id];
      if (
        !track ||
        track.shareId !== share.id ||
        track.revision !== entry.revision
      ) {
        const seed = await request<{ revision: number; cipher: string }>(
          session,
          path
        );
        track = {
          shareId: share.id,
          entryId: entry.id,
          seed: JSON.parse(await unseal(key, seed.cipher)),
          revision: seed.revision,
          cursor: 0,
          received: [],
          pending: []
        };
      }
      if (entry.id !== notebookEntry) {
        const pending = track.pending.slice(0, 8);
        for (const update of pending)
          await request(session, `${path}/updates/${update.id}`, "PUT", {
            cipher: update.cipher
          });
        const statuses = editing.find(
          (status) => status.shareId === share.id && status.entryId === entry.id
        );
        if (statuses?.usernames.length)
          labels[id] = statuses.usernames.join("、");
        if (entry.head > track.cursor || pending.length) {
          const page = await request<{ updates: SharedUpdate[]; next: number }>(
            session,
            `${path}/updates?after=${track.cursor}`
          );
          const confirmed = new Set(page.updates.map(({ id }) => id));
          if (
            page.updates.length &&
            Number.isSafeInteger(page.next) &&
            page.next > track.cursor
          ) {
            track = {
              ...track,
              cursor: page.next,
              received: [...track.received, ...page.updates],
              pending: track.pending.filter(({ id }) => !confirmed.has(id))
            };
          }
        }
      }
      tracks[id] = track;
    }
    if (share.kind === "notebook" && share.role === "owner") {
      const notebook = await db.notebooks.notebook(share.sourceId);
      if (notebook)
        await seedNotebook(session, share, notebook, {
          ...previous.tracks,
          ...tracks
        });
    }
  }
  assertSession(session);
  await mutex.runExclusive(async () => {
    const current = await openCache(session);
    useSharedNotes.setState({ editing: labels });
    if (
      JSON.stringify(shares) === JSON.stringify(previous.shares) &&
      Object.keys(tracks).length === Object.keys(previous.tracks).length &&
      Object.entries(tracks).every(
        ([id, track]) => previous.tracks[id] === track
      )
    )
      return;

    // Persist offline edits without waiting for network polling, then retain
    // any new updates that were queued while this poll was in flight.
    for (const [id, track] of Object.entries(tracks)) {
      const latest = current.tracks[id];
      if (
        !latest ||
        keyFor(latest) !== keyFor(track) ||
        latest.revision !== track.revision
      )
        continue;
      const pending = retainPendingUpdates(
        previous.tracks[id]?.pending ?? [],
        track.pending,
        latest.pending
      );
      if (pending !== track.pending) tracks[id] = { ...track, pending };
    }
    const data = { account: session.account, shares, tracks };
    await persist(session, data);
    await publish(session, data);
  });
}

export async function pollSharing() {
  const account = sharingAccount();
  if (!account || pollInProgress) return;
  const session = { account, generation };
  pollInProgress = true;
  try {
    const data = await mutex.runExclusive(async () => {
      const data = await openCache(session);
      if (!useSharedNotes.getState().loaded) await publish(session, data);
      return data;
    });
    if (!navigator.onLine) return;
    await register(session);
    await synchronize(session, data);
  } catch {
    if (generation === session.generation)
      useSharedNotes.setState({ editing: {} });
  } finally {
    pollInProgress = false;
  }
}

export function clearSharing() {
  generation++;
  cache = undefined;
  registered = undefined;
  keys.clear();
  lastEditing.clear();
  useSharedNotes.setState({
    notes: {},
    notebooks: {},
    incomingNotebooks: {},
    editing: {},
    loaded: false
  });
}

export async function loadSharedEditor(noteId: string) {
  const account = sharingAccount();
  if (!account) return;
  const session = { account, generation };
  return mutex.runExclusive(async () => {
    const data = await openCache(session);
    const track = data.tracks[noteId];
    if (track) return trackState(session, data, track);
  });
}

export async function saveSharedUpdate(
  noteId: string,
  documentKey: string,
  update: string,
  options?: { expectedVersion: string; authorize: () => boolean }
) {
  const account = sharingAccount();
  if (!account || update.length > 180_000)
    throw new Error("共享更新过大或会话已结束。");
  const session = { account, generation };
  const id = crypto.randomUUID();
  await mutex.runExclusive(async () => {
    const data = await openCache(session);
    const track = data.tracks[noteId];
    const share = data.shares.find((share) => share.id === track?.shareId);
    if (!track || !share || !active(share) || documentKey !== keyFor(track))
      throw new Error("这篇笔记已停止共享。");
    if (
      options &&
      (options.expectedVersion !== versionFor(track) || !options.authorize())
    )
      throw new Error("共享笔记已更改，请重新生成。");
    const cipher = await seal(await unwrap(session, share), update);
    if (options && !options.authorize()) throw new Error("共享编辑已取消。");
    const next = {
      ...data,
      tracks: {
        ...data.tracks,
        [noteId]: { ...track, pending: [...track.pending, { id, cipher }] }
      }
    };
    await persist(session, next);
    await publish(session, next);
  });
  void pollSharing();
}

export function markSharedEditing(noteId: string) {
  const account = sharingAccount();
  const track = cache?.account === account ? cache?.tracks[noteId] : undefined;
  if (!account || !track || document.hidden || !navigator.onLine) return;
  const now = Date.now();
  if (now - (lastEditing.get(noteId) ?? 0) < 2000) return;
  lastEditing.set(noteId, now);
  void request(
    { account, generation },
    `${pathFor(track.shareId, track.entryId)}/editing`,
    "PUT"
  ).catch(() => undefined);
}
