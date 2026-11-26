import { Alert, AppState, Linking, Platform } from "react-native";
import BlobUtil from "react-native-blob-util";
import DeviceInfo from "react-native-device-info";
import {
  LUME_RELEASE_ORIGIN,
  LumeRelease,
  readLumeRelease
} from "../utils/lume-release";

export const isLumeBuild =
  DeviceInfo.getBundleId() === "cn.objchen.family.notesnook.android" ||
  DeviceInfo.getBundleId() === "cn.objchen.family.notesnook.full" ||
  (Platform.OS === "ios" && DeviceInfo.getApplicationName() === "Lume");

const android = Platform.OS === "android";
let lastCheck = 0;
let promptedBuild: number | undefined;
let checking = false;
let downloading = false;

async function openUpdate(release: LumeRelease) {
  const url = LUME_RELEASE_ORIGIN + release.path;
  if (!android) {
    try {
      await Linking.openURL(url);
    } catch {
      Alert.alert("无法打开下载链接", "请在 Safari 中打开 Lume 官网下载。");
    }
    return;
  }
  if (downloading) return;
  downloading = true;
  const path = `${BlobUtil.fs.dirs.CacheDir}/lume-${release.build}.apk`;
  try {
    const verify = async () =>
      Number((await BlobUtil.fs.stat(path)).size) === release.size &&
      (await BlobUtil.fs.hash(path, "sha256")) === release.sha256;
    if (!(await BlobUtil.fs.exists(path)) || !(await verify())) {
      const response = await BlobUtil.config({
        path,
        overwrite: true,
        followRedirect: false,
        timeout: 180000
      }).fetch("GET", url);
      if (response.info().status !== 200 || !(await verify())) {
        throw new Error("APK verification failed");
      }
    }
    await BlobUtil.android.actionViewIntent(
      path,
      "application/vnd.android.package-archive"
    );
  } catch {
    Alert.alert(
      "更新未完成",
      "请检查网络后重试。如果系统要求授权，请允许 Lume 安装未知应用。也可以到官网下载。",
      [
        { text: "关闭", style: "cancel" },
        {
          text: "打开官网",
          onPress: () =>
            void Linking.openURL(LUME_RELEASE_ORIGIN).catch(() => {})
        }
      ]
    );
  } finally {
    downloading = false;
  }
}

export async function checkLumeUpdate(manual = false) {
  if (!isLumeBuild || checking || downloading) return;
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
      android ? "android" : "ios",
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
    Alert.alert(
      `Lume ${release.version} 有更新`,
      android
        ? `构建 ${release.build}。下载完成后，请在系统安装界面确认更新。`
        : `构建 ${release.build}。请在 Safari 下载 IPA 到「文件」，用原有签名配置自签后安装。`,
      [
        { text: "稍后", style: "cancel" },
        {
          text: android ? "下载并安装" : "下载 IPA",
          onPress: () => void openUpdate(release)
        }
      ]
    );
  } catch {
    if (manual) Alert.alert("暂时无法检查更新", "请检查网络后重试。");
  } finally {
    clearTimeout(timeout);
    checking = false;
  }
}
