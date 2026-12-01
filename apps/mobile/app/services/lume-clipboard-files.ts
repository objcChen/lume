import { saveDocuments } from "@react-native-documents/picker";
import BlobUtil, {
  type FetchBlobResponse,
  type StatefulPromise
} from "react-native-blob-util";
import {
  checkClipboardSession,
  clipboardDeviceName,
  clipboardResource,
  clipboardUrl,
  type ClipboardSession
} from "./lume-clipboard";
import { useUserStore } from "../stores/use-user-store";
import { useSettingStore } from "../stores/use-setting-store";

export const maxClipboardFileSize = 100 * 1024 * 1024;
type ItemMetadata = {
  revision: number;
  deviceName: string;
  updatedAt: string;
  expiresAt: string | null;
};
export type ClipboardFileItem = ItemMetadata & {
  kind: "file";
  name: string;
  mimeType: string;
  size: number;
};
export type ClipboardItem =
  | ClipboardFileItem
  | (ItemMetadata & { kind: "text"; content: string });
type Transfer = { signal: AbortSignal; progress: (percent: number) => void };
export type ClipboardFileSource = {
  name: string;
  path: string;
  mimeType: string;
};

function validSize(size: number) {
  return (
    Number.isSafeInteger(size) && size >= 0 && size <= maxClipboardFileSize
  );
}

export function checkClipboardFileSize(size: number) {
  if (!validSize(size)) throw new Error("文件大小无效或超过 100 MiB");
}

export async function getClipboardItem(
  session: ClipboardSession
): Promise<ClipboardItem | null> {
  const value = await clipboardResource(session, "GET", "/item");
  if (value === undefined) return null;
  if (
    value &&
    Number.isSafeInteger(value.revision) &&
    value.revision > 0 &&
    ((value.kind === "text" && typeof value.content === "string") ||
      (value.kind === "file" &&
        typeof value.name === "string" &&
        value.name &&
        typeof value.mimeType === "string" &&
        validSize(value.size)))
  )
    return value;
  throw new Error("无法读取云端剪贴板内容");
}

function checkSignal(signal: AbortSignal) {
  if (signal.aborted) throw new Error("已取消传输");
}

async function transferBytes(
  session: ClipboardSession,
  transfer: Transfer,
  direction: "uploadProgress" | "progress",
  start: () => StatefulPromise<FetchBlobResponse>
) {
  checkSignal(transfer.signal);
  const task = start();
  let accountChanged = false;
  const cancel = () => task.cancel();
  const unsubscribe = useUserStore.subscribe((state) => {
    if (
      state.isLoggingOut ||
      state.appLocked ||
      state.user?.id !== session.owner
    ) {
      accountChanged = true;
      cancel();
    }
  });
  transfer.signal.addEventListener("abort", cancel);
  try {
    const response = await task[direction](
      { interval: 200 },
      (bytes, total) => {
        if (total > 0 && !transfer.signal.aborted)
          transfer.progress(Math.min(100, Math.floor((100 * bytes) / total)));
      }
    );
    if (accountChanged) throw new Error("剪贴板账号已更改");
    checkSignal(transfer.signal);
    return response.info().status;
  } catch {
    if (accountChanged) throw new Error("剪贴板账号已更改");
    checkSignal(transfer.signal);
    throw new Error("文件传输失败，请检查网络后重试");
  } finally {
    unsubscribe();
    transfer.signal.removeEventListener("abort", cancel);
  }
}

export async function uploadClipboardFile(
  session: ClipboardSession,
  file: ClipboardFileSource,
  transfer: Transfer
) {
  checkClipboardFileSize(Number((await BlobUtil.fs.stat(file.path)).size));
  await checkClipboardSession(session);
  const url =
    clipboardUrl +
    "/file?name=" +
    encodeURIComponent(file.name) +
    "&deviceName=" +
    encodeURIComponent(clipboardDeviceName());
  const status = await transferBytes(session, transfer, "uploadProgress", () =>
    BlobUtil.config({ followRedirect: false, timeout: 600000 }).fetch(
      "PUT",
      url,
      {
        Authorization: "Bearer " + session.token,
        "Content-Type": file.mimeType
      },
      BlobUtil.wrap(file.path)
    )
  );
  if (status === 401) throw new Error("剪贴板凭证已失效，请重新同步");
  if (status === 413) throw new Error("文件超过服务端大小限制");
  if (status !== 200 && status !== 201)
    throw new Error(`文件上传失败（HTTP ${status}）`);
  await checkClipboardSession(session);
}

export async function withSystemPicker<T>(work: () => Promise<T>) {
  const { setAppDidEnterBackgroundForAction } = useSettingStore.getState();
  setAppDidEnterBackgroundForAction(true);
  try {
    return await work();
  } finally {
    setAppDidEnterBackgroundForAction(false);
  }
}

export function localFileName(name: string) {
  const safe = name.replace(/[\\/\u0000-\u001f\u007f]/g, "_").trim();
  return !safe || /^\.+$/.test(safe) ? "clipboard-file" : safe;
}

export async function saveClipboardFile(
  session: ClipboardSession,
  item: ClipboardFileItem,
  transfer: Transfer
) {
  const ticket = await clipboardResource(
    session,
    "GET",
    "/file?revision=" + item.revision
  );
  const url = new URL(ticket?.url || "");
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("下载链接无效");
  checkSignal(transfer.signal);
  const dir =
    BlobUtil.fs.dirs.CacheDir +
    "/lume-clipboard-" +
    Date.now() +
    "-" +
    Math.random().toString(36).slice(2);
  const name = localFileName(item.name);
  const path = dir + "/" + name;
  await BlobUtil.fs.mkdir(dir);
  try {
    const status = await transferBytes(session, transfer, "progress", () =>
      BlobUtil.config({ followRedirect: false, timeout: 600000, path }).fetch(
        "GET",
        ticket.url,
        {
          "User-Agent": "Lume-Clipboard/1.0"
        }
      )
    );
    if (
      status !== 200 ||
      Number((await BlobUtil.fs.stat(path)).size) !== item.size
    )
      throw new Error("文件下载不完整或链接已过期，请重试");
    await checkClipboardSession(session);
    checkSignal(transfer.signal);
    const [result] = await withSystemPicker(() =>
      saveDocuments({
        sourceUris: [
          "file://" + path.split("/").map(encodeURIComponent).join("/")
        ],
        fileName: name,
        mimeType: item.mimeType,
        copy: true
      })
    );
    if (result.error) throw new Error("无法保存文件");
  } finally {
    await BlobUtil.fs.unlink(dir).catch(() => {});
  }
}
