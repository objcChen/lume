import {
  app,
  clipboard,
  dialog,
  globalShortcut,
  Notification,
  safeStorage
} from "electron";
import { randomUUID } from "node:crypto";
import { rename, rm, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createWriteStream,
  openAsBlob,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

const endpoint = "https://lume.objchen.cn/family-api/v2/clipboard";
const clipboardToken = z.string().regex(/^lcb_[A-Za-z0-9_-]{43}$/);
const credentialSchema = z.object({
  account: z.string(),
  token: clipboardToken
});
const maxFileBytes = 100 * 1024 * 1024;
const fileMime: { getType(name: string): string | null } = require("mime/lite");
const itemFields = z.object({ deviceName: z.string(), updatedAt: z.string() });
const fileRecord = itemFields.extend({
  kind: z.literal("file"),
  name: z.string().min(1),
  mimeType: z.string(),
  size: z.number().int().min(0).max(maxFileBytes),
  revision: z.number().int().positive().safe()
});
const cloudRecord = z.discriminatedUnion("kind", [
  fileRecord,
  itemFields.extend({ kind: z.literal("text"), content: z.string() })
]);
export type ClipboardAction = "push" | "pull" | "clear" | "upload";
const shortcuts = {
  push: "CommandOrControl+Shift+Alt+C",
  pull: "CommandOrControl+Shift+Alt+V"
} as const;
const expired = "剪贴板凭证已失效，请在 Lume 设置中重新同步。";
const unavailable = "无法连接云端剪贴板，请检查网络后重试。";
type Credential = z.infer<typeof credentialSchema>;
export type CredentialAction = "create" | "import" | "reset" | "revoke";
let account: string | null | undefined;
let saved: Credential | undefined;
let session = new AbortController();
let updating = false;
let transferring = false;
let onEnabledChanged: (() => void) | undefined;

function filename() {
  return join(app.getPath("userData"), "lume-clipboard.enc");
}

function notify(body: string) {
  if (Notification.isSupported())
    new Notification({ title: "Lume 剪贴板", body }).show();
}

function requireEncryption() {
  if (
    !safeStorage.isEncryptionAvailable() ||
    (process.platform === "linux" &&
      safeStorage.getSelectedStorageBackend() === "basic_text")
  )
    throw new Error("系统安全存储不可用，无法保存剪贴板凭证。");
}

function discardSession() {
  session.abort();
  session = new AbortController();
}

function updateShortcuts() {
  for (const action of ["push", "pull"] as const) {
    const key = shortcuts[action];
    globalShortcut.unregister(key);
    if (
      saved &&
      !globalShortcut.register(key, () => void transferClipboard(action))
    )
      notify(`快捷键 ${key} 已被占用，可以从托盘操作。`);
  }
  onEnabledChanged?.();
}

export function initializeClipboard(onChange: () => void) {
  onEnabledChanged = onChange;
  app.once("will-quit", () => {
    discardSession();
    for (const key of Object.values(shortcuts)) globalShortcut.unregister(key);
  });
}

export function clipboardEnabled() {
  return !!saved;
}

// The renderer supplies an account only after resolving its login and server settings.
export function setClipboardAccount(next: string | null) {
  if (next === account) return;
  discardSession();
  account = next;
  saved = undefined;
  try {
    if (next) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(filename());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      requireEncryption();
      const previous = credentialSchema.parse(
        JSON.parse(safeStorage.decryptString(bytes))
      );
      if (previous.account === next) {
        saved = previous;
        return;
      }
    }
    rmSync(filename(), { force: true });
  } finally {
    updateShortcuts();
  }
}

function ensureAccount(owner: string) {
  if (owner !== account) throw new Error("登录账号已更改，请重新打开设置。");
}

function ensureSession(signal: AbortSignal) {
  if (signal.aborted) throw new Error("剪贴板会话已更改。");
}

async function request(
  token: string,
  method: string,
  signal: AbortSignal,
  options: {
    management?: boolean;
    headers?: Record<string, string>;
    body?: string | Blob;
    path?: string;
  } = {}
) {
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(options.body instanceof Blob ? 600_000 : 4000)
  ]);
  try {
    const response = await fetch(
      endpoint + (options.management ? "/token" : options.path || ""),
      {
        method,
        redirect: "error",
        signal: deadline,
        headers: { Authorization: `Bearer ${token}`, ...options.headers },
        body: options.body
      }
    );
    const data: unknown =
      response.ok && method !== "HEAD" && response.status !== 204
        ? await response.json()
        : undefined;
    ensureSession(signal);
    return { status: response.status, data };
  } catch {
    ensureSession(signal);
    throw new Error(unavailable);
  }
}

export async function manageClipboard(
  owner: string,
  jwt: string,
  action: CredentialAction
) {
  ensureAccount(owner);
  if (updating) throw new Error("正在更新剪贴板凭证。");
  updating = true;
  try {
    if (action !== "revoke") requireEncryption();
    const signal = session.signal;
    let token: string | undefined;
    let method = "POST";
    const headers: Record<string, string> = {};
    if (action === "import") {
      const result = clipboardToken.safeParse(clipboard.readText().trim());
      if (!result.success) throw new Error("请先复制另一台设备的剪贴板凭证。");
      token = result.data;
      headers["X-Clipboard-Token"] = token;
      method = "HEAD";
    } else if (action === "create") {
      headers["If-None-Match"] = "*";
    } else if (action === "revoke") {
      method = "DELETE";
    }
    const response = await request(jwt, method, signal, {
      management: true,
      headers
    });
    ensureSession(signal);
    if (response.status === 401)
      throw new Error("账号登录已过期，请重新登录 Lume。");
    if (response.status === 403)
      throw new Error("凭证与当前账号不匹配或已失效。");
    if (response.status === 412)
      throw new Error("账号已有凭证，请从另一台设备复制并导入，或手动重置。");
    if (response.status < 200 || response.status >= 300)
      throw new Error(unavailable);
    if (action === "revoke") {
      discardSession();
      saved = undefined;
      try {
        rmSync(filename(), { force: true });
      } finally {
        updateShortcuts();
      }
      return;
    }
    if (!token)
      token = z.object({ token: clipboardToken }).parse(response.data).token;
    const next = { account: owner, token };
    const path = filename();
    writeFileSync(
      path + ".tmp",
      safeStorage.encryptString(JSON.stringify(next)),
      { mode: 0o600 }
    );
    renameSync(path + ".tmp", path);
    discardSession();
    saved = next;
    updateShortcuts();
  } finally {
    updating = false;
  }
}

export function copyClipboardCredential(owner: string) {
  ensureAccount(owner);
  if (!saved) throw new Error("请先启用跨端剪贴板。");
  clipboard.writeText(saved.token);
}

async function dataRequest(
  method: string,
  signal: AbortSignal,
  options: Parameters<typeof request>[3] = {}
) {
  if (!saved) throw new Error("请在桌面端设置中启用跨端剪贴板。");
  const response = await request(saved.token, method, signal, options);
  ensureSession(signal);
  if (response.status === 401) throw new Error(expired);
  if (response.status === 409 || response.status === 404)
    throw new Error("云端内容已变更，请刷新后重试。");
  if (response.status === 413) throw new Error("单个文件不能超过 100 MiB。");
  if (response.status < 200 || response.status >= 300)
    throw new Error(`剪贴板服务返回 ${response.status}，请重试。`);
  return response.data;
}

async function readCloud(signal: AbortSignal) {
  const data = await dataRequest("GET", signal, { path: "/item" });
  return data === undefined ? undefined : cloudRecord.parse(data);
}

function deviceName() {
  let name = Array.from(hostname()).slice(0, 128);
  while (Buffer.byteLength(name.join("")) > 128) name.pop();
  return name.join("");
}

async function uploadFile(name: string, blob: Blob, signal: AbortSignal) {
  if (blob.size > maxFileBytes) throw new Error("单个文件不能超过 100 MiB。");
  const query = new URLSearchParams({ name, deviceName: deviceName() });
  await dataRequest("PUT", signal, {
    path: "/file?" + query,
    body: blob,
    headers: { "Content-Type": blob.type || "application/octet-stream" }
  });
  return "已上传 " + name;
}

async function saveCloudFile(
  record: z.infer<typeof fileRecord>,
  signal: AbortSignal
) {
  const safeName = basename(record.name.replace(/\\/g, "/")).replace(
    /[<>:"|?*\u0000-\u001f]/g,
    "_"
  );
  const destination = await dialog.showSaveDialog({
    defaultPath: safeName.replace(/^\.+/, "") || "download"
  });
  ensureSession(signal);
  if (destination.canceled || !destination.filePath) return;
  const { url } = z.object({ url: z.string().url() }).parse(
    await dataRequest("GET", signal, {
      path: "/file?revision=" + record.revision
    })
  );
  const address = new URL(url);
  if (address.protocol !== "https:" || address.username || address.password)
    throw new Error("下载地址无效。");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(600_000)]);
  const response = await fetch(url, {
    redirect: "error",
    signal: deadline,
    headers: { "User-Agent": "Lume-Clipboard/1.0" }
  });
  if (!response.ok || !response.body)
    throw new Error("文件下载失败，请刷新后重试。");
  const temporary = join(
    dirname(destination.filePath),
    ".lume-" + randomUUID() + ".part"
  );
  let length = 0;
  const measure = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      length += chunk.length;
      if (length > record.size) done(new Error("文件大小与记录不符。"));
      else done(null, chunk);
    }
  });
  try {
    await pipeline(
      Readable.fromWeb(
        response.body as import("node:stream/web").ReadableStream<Uint8Array>
      ),
      measure,
      createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      { signal: deadline }
    );
    if (length !== record.size) throw new Error("文件下载不完整，请重试。");
    ensureSession(signal);
    await rename(temporary, destination.filePath);
  } finally {
    await rm(temporary, { force: true });
  }
  return "已保存 " + record.name;
}

export async function clipboardPreview() {
  const signal = session.signal;
  try {
    const record = await readCloud(signal);
    ensureSession(signal);
    if (!record) return "云端剪贴板为空";
    const singleLine = (s: string) => s.replace(/\s+/gu, " ").trim();
    const characters = Array.from(
      singleLine(record.kind === "file" ? record.name : record.content)
    );
    const text =
      characters.slice(0, 24).join("") + (characters.length > 24 ? "…" : "");
    const minutes = Math.max(
      0,
      Math.floor((Date.now() - Date.parse(record.updatedAt)) / 60000)
    );
    const age =
      minutes < 1
        ? "刚刚"
        : minutes < 60
        ? `${minutes} 分钟前`
        : minutes < 1440
        ? `${Math.floor(minutes / 60)} 小时前`
        : `${Math.floor(minutes / 1440)} 天前`;
    return [text, singleLine(record.deviceName), age]
      .filter(Boolean)
      .join(" · ");
  } catch (error) {
    return error instanceof Error ? error.message : unavailable;
  }
}

export async function runClipboardAction(action: ClipboardAction) {
  if (transferring) throw new Error("正在传输，请稍候。");
  if (!saved) throw new Error("请先启用跨端剪贴板。");
  transferring = true;
  const signal = session.signal;
  try {
    if (action === "upload") {
      const selection = await dialog.showOpenDialog({
        properties: ["openFile"]
      });
      ensureSession(signal);
      if (selection.canceled || !selection.filePaths.length) return;
      const path = selection.filePaths[0];
      const info = await stat(path);
      if (!info.isFile()) throw new Error("请选择单个文件。");
      if (info.size > maxFileBytes)
        throw new Error("单个文件不能超过 100 MiB。");
      const blob = await openAsBlob(path, {
        type: fileMime.getType(path) || "application/octet-stream"
      });
      ensureSession(signal);
      return await uploadFile(basename(path), blob, signal);
    }
    if (action === "push") {
      const content = clipboard.readText();
      if (!content) {
        const image = clipboard.readImage();
        if (image.isEmpty())
          throw new Error("剪贴板无文本或图片，请选择文件上传。");
        const png = image.toPNG();
        if (png.byteLength > maxFileBytes)
          throw new Error("图片不能超过 100 MiB。");
        return await uploadFile(
          "剪贴板图片.png",
          new Blob([new Uint8Array(png)], { type: "image/png" }),
          signal
        );
      }
      if (content.includes("\0") || Buffer.byteLength(content, "utf8") > 65536)
        throw new Error("请输入 64 KiB 以内且不含空字符的纯文本。");
      await dataRequest("PUT", signal, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, deviceName: deviceName() })
      });
      return "已推送到云端剪贴板。";
    }
    if (action === "pull") {
      const record = await readCloud(signal);
      ensureSession(signal);
      if (!record) throw new Error("云端剪贴板为空。");
      if (record.kind === "file") return await saveCloudFile(record, signal);
      clipboard.writeText(record.content);
      return "已拉取到本机剪贴板，可直接粘贴。";
    }
    await dataRequest("DELETE", signal);
    return "已清空云端剪贴板。";
  } finally {
    transferring = false;
  }
}

export async function transferClipboard(action: ClipboardAction) {
  const signal = session.signal;
  try {
    const message = await runClipboardAction(action);
    if (message && !signal.aborted) notify(message);
  } catch (error) {
    if (!signal.aborted)
      notify(error instanceof Error ? error.message : unavailable);
  }
}

export function runAccountClipboardAction(
  owner: string,
  action: ClipboardAction
) {
  ensureAccount(owner);
  return runClipboardAction(action);
}

export function accountClipboardPreview(owner: string) {
  ensureAccount(owner);
  return clipboardPreview();
}
