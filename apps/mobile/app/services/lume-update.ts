import { Alert, AppState, Linking, Platform } from "react-native";
import BlobUtil from "react-native-blob-util";
import DeviceInfo from "react-native-device-info";
import { create } from "zustand";
import {
  LUME_RELEASE_ORIGIN,
  LumeRelease,
  readLumeRelease
} from "../utils/lume-release";
import { NotesnookModule } from "../utils/notesnook-module";

const isNewAndroidPackage = DeviceInfo.getBundleId() === "cn.objchen.lume.android";

export const isLumeBuild =
  isNewAndroidPackage ||
  DeviceInfo.getBundleId() === "cn.objchen.family.notesnook.android" ||
  DeviceInfo.getBundleId() === "cn.objchen.family.notesnook.full" ||
  (Platform.OS === "ios" && DeviceInfo.getApplicationName() === "Lume");

const android = Platform.OS === "android";
let lastCheck = 0;
let promptedBuild: number | undefined;
let checking = false;
type PendingUpdate = { release: LumeRelease } & (
  | { phase: "available" | "opening" | "verifying" | "permission" | "failed" }
  | { phase: "downloading"; received: number }
);

export const useLumeUpdate = create<{ pending: PendingUpdate | null }>(() => ({
  pending: null
}));

export function dismissLumeUpdate() {
  const pending = useLumeUpdate.getState().pending;
  if (!pending || isBusy(pending)) return;
  useLumeUpdate.setState({ pending: null });
}

function isBusy(pending: PendingUpdate) {
  return pending.phase === "downloading" ||
    pending.phase === "verifying" || pending.phase === "opening";
}

export async function startLumeUpdate() {
  const pending = useLumeUpdate.getState().pending;
  if (!pending || isBusy(pending)) return;
  const { release } = pending;
  const setPending = (update: PendingUpdate | null) =>
    useLumeUpdate.setState({ pending: update });
  const url = LUME_RELEASE_ORIGIN + release.path;
  if (!android) {
    setPending({ release, phase: "opening" });
    try {
      await Linking.openURL(url);
      setPending(null);
    } catch {
      setPending({ release, phase: "failed" });
    }
    return;
  }

  setPending({ release, phase: "verifying" });
  const path = `${BlobUtil.fs.dirs.CacheDir}/lume-${release.build}.apk`;
  try {
    const verify = async () =>
      Number((await BlobUtil.fs.stat(path)).size) === release.size &&
      (await BlobUtil.fs.hash(path, "sha256")) === release.sha256;
    if (!(await BlobUtil.fs.exists(path)) || !(await verify())) {
      setPending({ release, phase: "downloading", received: 0 });
      const response = await BlobUtil.config({
        path,
        overwrite: true,
        followRedirect: false,
        timeout: 600000
      }).fetch("GET", url).progress({ interval: 250 }, (received) => {
        if (useLumeUpdate.getState().pending?.phase === "downloading") {
          setPending({ release, phase: "downloading", received: Number(received) });
        }
      });
      setPending({ release, phase: "verifying" });
      if (response.info().status !== 200 || !(await verify())) {
        await BlobUtil.fs.unlink(path).catch(() => {});
        throw new Error("APK verification failed");
      }
    }
    if (!(await NotesnookModule.canRequestPackageInstalls())) {
      setPending({ release, phase: "permission" });
      return;
    }
    await BlobUtil.android.actionViewIntent(
      path,
      "application/vnd.android.package-archive"
    );
    setPending(null);
  } catch {
    setPending({ release, phase: "failed" });
  }
}

export async function checkLumeUpdate(manual = false) {
  if (!isLumeBuild || checking || useLumeUpdate.getState().pending) return;
  if (!manual && Date.now() - lastCheck < 6 * 60 * 60 * 1000) return;
  checking = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(
      `${LUME_RELEASE_ORIGIN}/downloads/latest.json`,
      {
        signal: controller.signal,
        headers: { "Cache-Control": "no-cache" }
      }
    );
    if (!response.ok)
      throw new Error(`Update check returned ${response.status}`);
    const release = readLumeRelease(
      await response.json(),
      isNewAndroidPackage ? "androidNext" : android ? "android" : "ios",
      DeviceInfo.getBuildNumber()
    );
    if (!manual && AppState.currentState !== "active") return;
    lastCheck = Date.now();
    if (!release) {
      if (manual) Alert.alert("已是最新版本");
      return;
    }
    if (!manual && promptedBuild === release.build) return;
    if (android && !DeviceInfo.supportedAbisSync().includes("arm64-v8a")) {
      if (manual)
        Alert.alert("暂无适用的安装包", "当前 Android 安装包需要 ARM64 设备。");
      return;
    }
    promptedBuild = release.build;
    useLumeUpdate.setState({ pending: { release, phase: "available" } });
  } catch {
    if (manual) Alert.alert("暂时无法检查更新", "请检查网络后重试。");
  } finally {
    clearTimeout(timeout);
    checking = false;
  }
}
