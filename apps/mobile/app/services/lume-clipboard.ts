import Clipboard from "@react-native-clipboard/clipboard";
import { Mutex } from "async-mutex";
import { Buffer } from "buffer";
import { NativeModules, Platform } from "react-native";
import DeviceInfo from "react-native-device-info";
import { db } from "../common/database";
import { useSettingStore } from "../stores/use-setting-store";
import { useUserStore } from "../stores/use-user-store";

const origin = "https://lume.objchen.cn";
const baseUrl = origin + "/family-api";
export const clipboardUrl = baseUrl + "/v2/clipboard";
export type ShortcutKind = "push" | "pull";
export type ClipboardSession = {
  owner: string;
  token: string;
  baseUrl: string;
};
interface NativeClipboard {
  getClipboardCredentials(): Promise<ClipboardSession | null>;
  setClipboardCredentials(
    url: string,
    token: string,
    owner: string
  ): Promise<void>;
  clearClipboardCredentials(): Promise<void>;
  openClipboardShortcut(kind: ShortcutKind): Promise<void>;
}
const native: NativeClipboard =
  Platform.OS === "ios"
    ? NativeModules.LumeClipboard
    : NativeModules.NNativeModule;
const storage = new Mutex();
const validToken = /^lcb_[a-zA-Z0-9_-]{43}$/;

export function isClipboardServer() {
  const urls = useSettingStore.getState().settings.serverUrls;
  return (
    urls?.AUTH_HOST?.replace(/\/+$/, "") === origin + "/_auth" &&
    urls?.API_HOST?.replace(/\/+$/, "") === origin + "/_sync"
  );
}

async function currentOwner(): Promise<string> {
  const user = await db.user.getUser();
  const session = useUserStore.getState();
  if (
    !isClipboardServer() ||
    session.isLoggingOut ||
    session.appLocked ||
    !user ||
    (session.user && session.user.id !== user.id)
  )
    throw new Error("请先解锁并登录 Lume 账号");
  return user.id;
}

async function checkOwner(owner: string) {
  if ((await currentOwner()) !== owner) throw new Error("剪贴板账号已切换");
}

export async function reconcileClipboardAccount() {
  await storage.runExclusive(async () => {
    const credentials = await native.getClipboardCredentials();
    if (!credentials) return;
    const user = await db.user.getUser();
    if (
      !isClipboardServer() ||
      credentials.owner !== user?.id ||
      credentials.baseUrl !== baseUrl
    )
      await native.clearClipboardCredentials();
  });
}

export function forgetClipboardCredentials() {
  return storage.runExclusive(() => native.clearClipboardCredentials());
}

async function localCredentials(owner: string) {
  const saved = await native.getClipboardCredentials();
  return saved?.owner === owner && saved.baseUrl === baseUrl ? saved : null;
}

async function request(
  owner: string,
  method: string,
  options: {
    manage?: boolean;
    token?: string;
    headers?: Record<string, string>;
    body?: object;
    path?: string;
  } = {}
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("剪贴板请求超时，请检查网络后重试"));
      controller.abort();
    }, 4000);
  });
  const perform = async () => {
    for (const refresh of [false, true]) {
      const token =
        options.token ||
        (await db.tokenManager.getAccessToken(["notesnook.sync"], refresh));
      if (!token) throw new Error("请重新登录 Lume");
      await checkOwner(owner);
      if (controller.signal.aborted) throw new Error("剪贴板请求超时");
      const response = await fetch(
        clipboardUrl + (options.manage ? "/token" : options.path || ""),
        {
          method,
          signal: controller.signal,
          redirect: "error",
          headers: {
            Authorization: "Bearer " + token,
            ...options.headers,
            ...(options.body ? { "Content-Type": "application/json" } : {})
          },
          ...(options.body ? { body: JSON.stringify(options.body) } : {})
        }
      );
      if (response.status === 401 && !options.token && !refresh) continue;
      if (response.status === 401)
        throw new Error(
          options.token
            ? "剪贴板凭证已失效，请在 Lume 设置中重新同步"
            : "请重新登录 Lume"
        );
      if (response.status === 412)
        throw new Error(
          "此账号已有凭据。请从另一台设备复制并导入，或选择重置。"
        );
      if (response.status === 403)
        throw new Error("凭据已失效或不属于当前账号");
      if (response.status === 409 || response.status === 410)
        throw new Error("云端内容已更改或过期，请刷新后重试");
      if (!response.ok) throw new Error(`剪贴板服务返回 ${response.status}`);
      const result =
        response.status === 204 || method === "HEAD"
          ? undefined
          : await response.json();
      await checkOwner(owner);
      return result;
    }
  };
  try {
    return await Promise.race([perform(), deadline]);
  } catch (error) {
    if (error instanceof TypeError)
      throw new Error("无法连接剪贴板服务，请检查网络");
    throw error;
  } finally {
    clearTimeout(timer!);
  }
}

export function configureClipboard(
  action: "create" | "reset" | "import" | "revoke" | "copy"
) {
  return storage.runExclusive(async () => {
    const owner = await currentOwner();
    if (action === "revoke") {
      await request(owner, "DELETE", { manage: true });
      await native.clearClipboardCredentials();
      return;
    }
    if (action === "copy") {
      const saved = await localCredentials(owner);
      if (!saved) throw new Error("本机尚未配置剪贴板凭据");
      await request(owner, "HEAD", {
        manage: true,
        headers: { "X-Clipboard-Token": saved.token }
      });
      Clipboard.setString(saved.token);
      return;
    }
    let token: string;
    if (action === "import") {
      token = (await Clipboard.getString()).trim();
      if (!validToken.test(token))
        throw new Error("请先从另一台 Lume 设备复制剪贴板凭据");
      await request(owner, "HEAD", {
        manage: true,
        headers: { "X-Clipboard-Token": token }
      });
    } else {
      const result = await request(owner, "POST", {
        manage: true,
        headers: action === "create" ? { "If-None-Match": "*" } : {}
      });
      token = result?.token;
      if (!validToken.test(token)) throw new Error("服务器返回的凭据无效");
    }
    await checkOwner(owner);
    await native.setClipboardCredentials(baseUrl, token, owner);
  });
}

export async function hasClipboardCredentials() {
  return !!(await localCredentials(await currentOwner()));
}

export async function getClipboardSession(): Promise<ClipboardSession> {
  const owner = await currentOwner();
  const saved = await localCredentials(owner);
  if (!saved) throw new Error("请先在 Lume 设置中启用跨端剪贴板");
  return saved;
}

export async function checkClipboardSession(session: ClipboardSession) {
  await checkOwner(session.owner);
  const active = await localCredentials(session.owner);
  if (active?.token !== session.token) throw new Error("剪贴板凭据已更改");
}

export async function clipboardResource(
  session: ClipboardSession,
  method: "GET" | "DELETE",
  path = ""
) {
  await checkClipboardSession(session);
  const result = await request(session.owner, method, {
    token: session.token,
    path
  });
  await checkClipboardSession(session);
  return result;
}

export function clipboardDeviceName() {
  const model = DeviceInfo.getModel();
  return Buffer.byteLength(model) <= 128 ? model : Platform.OS;
}

export async function transferClipboard(kind: ShortcutKind) {
  const saved = await getClipboardSession();
  const owner = saved.owner;
  if (kind === "pull") {
    const latest = await request(owner, "GET", { token: saved.token });
    if (!latest) throw new Error("云端剪贴板为空或已过期");
    if (typeof latest.content !== "string" || !latest.content.length)
      throw new Error("云端剪贴板格式有误");
    const active = await localCredentials(owner);
    if (active?.token !== saved.token) throw new Error("剪贴板凭据已更改");
    await checkOwner(owner);
    Clipboard.setString(latest.content);
    return;
  }
  const content = await Clipboard.getString();
  if (!content) throw new Error("当前剪贴板无文本内容");
  if (content.includes("\0")) throw new Error("文本包含不支持的空字符");
  if (Buffer.byteLength(content, "utf8") > 65536)
    throw new Error("纯文本不能超过 64 KiB");
  await request(owner, "PUT", {
    token: saved.token,
    body: {
      content,
      deviceName: clipboardDeviceName()
    }
  });
}

export function openClipboardShortcut(kind: ShortcutKind) {
  return native.openClipboardShortcut(kind);
}
