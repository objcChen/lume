import { Mutex } from "async-mutex";
import { Alert, AppState, Linking, Platform } from "react-native";
import BlobUtil from "react-native-blob-util";
import DeviceInfo from "react-native-device-info";
import { create } from "zustand";
import { DatabaseLogger } from "../common/database";
import {
  BUILTIN_EDITOR_URI,
  syncEditorSourceFromTrack,
  useEditorSourceStore
} from "../screens/editor/source";
import { editorState } from "../screens/editor/tiptap/utils";
import { useUserStore } from "../stores/use-user-store";
import { ToastManager } from "./event-manager";
import {
  buildBundleSignaturePayload,
  buildManifestSignaturePayload,
  canAutoApplyStagedRnOta,
  LUME_OTA_CHANNEL,
  LumeOtaStatus,
  OtaBundleEntry,
  OtaTrackName,
  parseOtaEnvelope,
  planOtaActions,
  shouldAutoCheckOta
} from "../utils/lume-ota";
import SettingsService from "./settings";
import {
  defaultReloadMode,
  isLumeOtaSupported,
  LumeOtaNative
} from "../utils/lume-ota-native";
import {
  LUME_RELEASE_ORIGIN,
  LumePlatform,
  LumeRelease,
  readLumeRelease
} from "../utils/lume-release";
import { NotesnookModule } from "../utils/notesnook-module";

const isNewAndroidPackage =
  DeviceInfo.getBundleId() === "cn.objchen.lume.android";

export const isLumeBuild =
  isNewAndroidPackage ||
  DeviceInfo.getBundleId() === "cn.objchen.family.notesnook.android" ||
  DeviceInfo.getBundleId() === "cn.objchen.family.notesnook.full" ||
  (Platform.OS === "ios" && DeviceInfo.getApplicationName() === "Lume");

const android = Platform.OS === "android";
const NATIVE_CHECK_INTERVAL_MS = 60 * 1000;
const OTA_RECHECK_DEBOUNCE_MS = 5 * 1000;

let lastNativeCheck = 0;
let lastOtaCheck = 0;
let promptedBuild: number | undefined;
let bootConfirmed = false;
const autoAppliedRnIds = new Set<string>();
const checkMutex = new Mutex();

export type PendingNativeUpdate = {
  kind: "native";
  release: LumeRelease;
} & (
  | { phase: "available" | "opening" | "verifying" | "permission" | "failed" }
  | { phase: "downloading"; received: number }
);

export type PendingOtaUpdate = {
  kind: "ota";
  version: string;
  notes: string | null;
  mandatory: boolean;
  requiresRestart: boolean;
  size: number;
} & (
  | { phase: "downloading"; received: number }
  | { phase: "verifying" | "ready" | "failed"; error?: string }
);

export type PendingUpdate = PendingNativeUpdate | PendingOtaUpdate;

export type StagedOtaNotice = {
  bundleId: string;
  version: string;
  notes: string | null;
  mandatory: boolean;
  dismissed: boolean;
};

export const useLumeUpdate = create<{ pending: PendingUpdate | null }>(() => ({
  pending: null
}));

export const useLumeOta = create<{
  supported: boolean;
  status: LumeOtaStatus | null;
  checking: boolean;
  lastCheckedAt: number;
  stagedNotice: StagedOtaNotice | null;
  lastError: string | null;
}>(() => ({
  supported: isLumeOtaSupported,
  status: null,
  checking: false,
  lastCheckedAt: 0,
  stagedNotice: null,
  lastError: null
}));

function getLumePlatform(): LumePlatform {
  return isNewAndroidPackage ? "androidNext" : android ? "android" : "ios";
}

function isBusy(pending: PendingUpdate) {
  if (pending.kind === "native") {
    return (
      pending.phase === "downloading" ||
      pending.phase === "verifying" ||
      pending.phase === "opening"
    );
  }
  return pending.phase === "downloading" || pending.phase === "verifying";
}

export function dismissLumeUpdate() {
  const pending = useLumeUpdate.getState().pending;
  if (!pending || isBusy(pending)) return;
  if (pending.kind === "ota" && pending.mandatory && pending.phase === "ready") {
    return;
  }
  useLumeUpdate.setState({ pending: null });
}

export function dismissOtaBanner() {
  const notice = useLumeOta.getState().stagedNotice;
  if (!notice || notice.mandatory) return;
  useLumeOta.setState({
    stagedNotice: { ...notice, dismissed: true }
  });
}

export async function applyStagedRnOta() {
  useLumeUpdate.setState({ pending: null });
  await LumeOtaNative.reloadApp(defaultReloadMode());
}

export async function maybeAutoApplyStagedRnOta(): Promise<boolean> {
  if (
    __DEV__ ||
    !isLumeBuild ||
    !isLumeOtaSupported ||
    !SettingsService.getProperty("checkForUpdates")
  ) {
    return false;
  }

  let stagedBundleId = useLumeOta.getState().status?.rn.stagedBundleId;
  if (!stagedBundleId) {
    const refreshed = await refreshLumeOtaStatus();
    stagedBundleId = refreshed?.rn.stagedBundleId ?? null;
  }

  const allowed = canAutoApplyStagedRnOta({
    stagedBundleId,
    appLocked: useUserStore.getState().appLocked,
    currentlyEditing: Boolean(editorState().currentlyEditing),
    hasPendingNative: useLumeUpdate.getState().pending?.kind === "native",
    alreadyAttemptedIds: autoAppliedRnIds
  });
  if (!allowed || !stagedBundleId) return false;

  autoAppliedRnIds.add(stagedBundleId);
  await applyStagedRnOta();
  return true;
}

function updateOtaStoreFromStatus(
  status: LumeOtaStatus,
  meta?: { notes?: string | null; mandatory?: boolean }
) {
  const prevNotice = useLumeOta.getState().stagedNotice;
  let nextNotice: StagedOtaNotice | null = null;
  if (status.rn.stagedBundleId && status.rn.stagedVersion) {
    const sameStaged = prevNotice?.bundleId === status.rn.stagedBundleId;
    nextNotice = {
      bundleId: status.rn.stagedBundleId,
      version: status.rn.stagedVersion,
      notes: meta?.notes ?? (sameStaged ? prevNotice?.notes ?? null : null),
      mandatory:
        meta?.mandatory ?? (sameStaged ? prevNotice?.mandatory ?? false : false),
      dismissed:
        meta?.mandatory === true
          ? false
          : sameStaged
            ? prevNotice?.dismissed ?? false
            : false
    };
  }
  useLumeOta.setState({
    status,
    stagedNotice: nextNotice
  });
  syncEditorSourceFromTrack(status.editor);
}

export async function refreshLumeOtaStatus(): Promise<LumeOtaStatus | null> {
  if (!isLumeBuild || !isLumeOtaSupported) return null;
  try {
    const status = await LumeOtaNative.getStatus();
    updateOtaStoreFromStatus(status);
    return status;
  } catch (e) {
    DatabaseLogger.error(e as Error, "Failed to read Lume OTA status");
    return null;
  }
}

export async function confirmOtaBoot(): Promise<void> {
  if (__DEV__ || !isLumeBuild || !isLumeOtaSupported || bootConfirmed) return;
  bootConfirmed = true;
  try {
    let status = await LumeOtaNative.getStatus();
    if (status.rn.status === "pending") {
      status = await LumeOtaNative.confirmBoot("rn");
    }
    updateOtaStoreFromStatus(status);
    if (status.rn.lastRollbackReason) {
      ToastManager.show({
        type: "info",
        message: "检测到上次热更新启动异常，已自动回退到稳定版本。"
      });
    }
  } catch (e) {
    bootConfirmed = false;
    DatabaseLogger.error(e as Error, "Failed to confirm RN OTA boot");
  }
}

export async function rollbackAllOtaToBuiltin(): Promise<void> {
  if (!isLumeOtaSupported) return;
  await LumeOtaNative.clearTrack("editor", "user-reset-to-builtin");
  const status = await LumeOtaNative.clearTrack("rn", "user-reset-to-builtin");
  useLumeOta.setState({
    status,
    stagedNotice: null,
    lastError: null
  });
  useEditorSourceStore.setState((prev) => ({
    source: {
      uri: BUILTIN_EDITOR_URI,
      allowingReadAccessToURL: undefined,
      isOta: false,
      otaId: null,
      revision: prev.source.revision + 1,
      pendingSwap: null,
      failedOtaIds: prev.source.failedOtaIds
    }
  }));
  await LumeOtaNative.reloadApp(defaultReloadMode());
}

export async function clearOtaFailedIds(): Promise<LumeOtaStatus | null> {
  if (!isLumeOtaSupported) return null;
  await LumeOtaNative.clearFailedIds("editor");
  const status = await LumeOtaNative.clearFailedIds("rn");
  updateOtaStoreFromStatus(status);
  return status;
}

export async function startLumeUpdate() {
  const pending = useLumeUpdate.getState().pending;
  if (!pending || isBusy(pending)) return;

  if (pending.kind === "ota") {
    if (pending.phase === "ready") {
      await applyStagedRnOta();
    } else if (pending.phase === "failed") {
      useLumeUpdate.setState({ pending: null });
      await checkLumeUpdate(true);
    }
    return;
  }

  const { release } = pending;
  const setPending = (update: PendingUpdate | null) =>
    useLumeUpdate.setState({ pending: update });
  const url = LUME_RELEASE_ORIGIN + release.path;
  if (!android) {
    setPending({ kind: "native", release, phase: "opening" });
    try {
      await Linking.openURL(url);
      setPending(null);
    } catch {
      setPending({ kind: "native", release, phase: "failed" });
    }
    return;
  }

  setPending({ kind: "native", release, phase: "verifying" });
  const path = `${BlobUtil.fs.dirs.CacheDir}/lume-${release.build}.apk`;
  try {
    const verify = async () =>
      Number((await BlobUtil.fs.stat(path)).size) === release.size &&
      (await BlobUtil.fs.hash(path, "sha256")) === release.sha256;
    if (!(await BlobUtil.fs.exists(path)) || !(await verify())) {
      setPending({ kind: "native", release, phase: "downloading", received: 0 });
      const response = await BlobUtil.config({
        path,
        overwrite: true,
        followRedirect: false,
        timeout: 600000
      })
        .fetch("GET", url)
        .progress({ interval: 250 }, (received) => {
          const current = useLumeUpdate.getState().pending;
          if (current?.kind === "native" && current.phase === "downloading") {
            setPending({
              kind: "native",
              release,
              phase: "downloading",
              received: Number(received)
            });
          }
        });
      setPending({ kind: "native", release, phase: "verifying" });
      if (response.info().status !== 200 || !(await verify())) {
        await BlobUtil.fs.unlink(path).catch(() => {});
        throw new Error("APK verification failed");
      }
    }
    if (!(await NotesnookModule.canRequestPackageInstalls())) {
      setPending({ kind: "native", release, phase: "permission" });
      return;
    }
    await BlobUtil.android.actionViewIntent(
      path,
      "application/vnd.android.package-archive"
    );
    setPending(null);
  } catch {
    setPending({ kind: "native", release, phase: "failed" });
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 12000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "Cache-Control": "no-cache" }
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${url}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function downloadAndInstallOtaBundle(
  track: OtaTrackName,
  bundle: OtaBundleEntry,
  keyId: string,
  showDialogProgress: boolean
): Promise<LumeOtaStatus> {
  const zipPath = `${BlobUtil.fs.dirs.CacheDir}/lume-ota-${track}-${bundle.id}.zip`;
  const url = `${LUME_RELEASE_ORIGIN}${bundle.path}`;
  const kind = track === "rn" ? "rnBundle" : "editorBundle";
  const signaturePayload = buildBundleSignaturePayload(kind, bundle);

  const setDialog = (update: PendingOtaUpdate | null) => {
    if (!showDialogProgress) return;
    useLumeUpdate.setState({ pending: update });
  };

  try {
    setDialog({
      kind: "ota",
      version: bundle.version,
      notes: bundle.notes,
      mandatory: bundle.mandatory,
      requiresRestart: track === "rn",
      size: bundle.size,
      phase: "downloading",
      received: 0
    });

    const response = await BlobUtil.config({
      path: zipPath,
      overwrite: true,
      followRedirect: false,
      timeout: 180000
    })
      .fetch("GET", url)
      .progress({ interval: 200 }, (received) => {
        if (!showDialogProgress) return;
        const current = useLumeUpdate.getState().pending;
        if (current?.kind === "ota" && current.phase === "downloading") {
          useLumeUpdate.setState({
            pending: {
              ...current,
              received: Number(received)
            }
          });
        }
      });

    if (response.info().status !== 200) {
      throw new Error(`OTA download failed with status ${response.info().status}`);
    }

    setDialog({
      kind: "ota",
      version: bundle.version,
      notes: bundle.notes,
      mandatory: bundle.mandatory,
      requiresRestart: track === "rn",
      size: bundle.size,
      phase: "verifying"
    });

    const stat = await BlobUtil.fs.stat(zipPath);
    if (Number(stat.size) !== bundle.size) {
      throw new Error(`OTA size mismatch: ${stat.size} !== ${bundle.size}`);
    }
    const actualSha = (await BlobUtil.fs.hash(zipPath, "sha256")).toLowerCase();
    if (actualSha !== bundle.sha256) {
      throw new Error("OTA SHA-256 verification failed");
    }

    const sigValid = await LumeOtaNative.verifySignature(
      signaturePayload,
      bundle.signature,
      keyId
    );
    if (!sigValid) {
      throw new Error("OTA bundle signature verification failed");
    }

    const hydrateEmbeddedFonts =
      track === "editor" &&
      (bundle.excludedPaths.includes("fonts/") ||
        bundle.excludedPaths.includes("static/media/"));

    const nextStatus = await LumeOtaNative.installUpdate({
      track,
      bundleId: bundle.id,
      version: bundle.version,
      zipPath,
      expectedSha256: bundle.sha256,
      expectedSize: bundle.size,
      signaturePayload,
      signatureBase64: bundle.signature,
      keyId,
      minNativeBuild: bundle.minNativeBuild,
      maxNativeBuild: bundle.maxNativeBuild,
      expectedHbcVersion: bundle.hermesBytecodeVersion,
      hydrateEmbeddedFonts
    });

    return nextStatus;
  } finally {
    await BlobUtil.fs.unlink(zipPath).catch(() => {});
  }
}

async function checkLumeOtaUpdates(manual: boolean): Promise<boolean> {
  if (!isLumeOtaSupported) return false;
  if (
    !manual &&
    !shouldAutoCheckOta(Date.now(), lastOtaCheck, OTA_RECHECK_DEBOUNCE_MS)
  ) {
    return false;
  }

  useLumeOta.setState({ checking: true, lastError: null });
  try {
    const manifestUrl = `${LUME_RELEASE_ORIGIN}/downloads/ota/${LUME_OTA_CHANNEL}/latest.json`;
    const rawEnvelope = await fetchJsonWithTimeout(manifestUrl, 12000);
    const envelope = parseOtaEnvelope(rawEnvelope);
    const manifestPayload = buildManifestSignaturePayload(envelope.manifest);
    const verified = await LumeOtaNative.verifySignature(
      manifestPayload,
      envelope.signature,
      envelope.keyId
    );
    if (!verified) {
      throw new Error("OTA manifest signature verification failed");
    }

    let deviceStatus = await LumeOtaNative.getStatus();
    const plan = planOtaActions(envelope, getLumePlatform(), deviceStatus);

    if (envelope.manifest.revision > deviceStatus.lastSeenRevision) {
      await LumeOtaNative.setLastSeenRevision(envelope.manifest.revision);
      deviceStatus = {
        ...deviceStatus,
        lastSeenRevision: envelope.manifest.revision
      };
    }
    lastOtaCheck = Date.now();
    useLumeOta.setState({ lastCheckedAt: lastOtaCheck });

    let anyChange = false;
    let rnNeedsRestart = false;
    let rnVersion: string | null = null;
    let rnNotes: string | null = null;
    let rnMandatory = false;
    let editorUpdatedVersion: string | null = null;

    // 1. Handle remote kill-switch / rollback actions first.
    if (plan.editor.type === "rollback") {
      anyChange = true;
      deviceStatus =
        plan.editor.reason === "rollback-to-builtin"
          ? await LumeOtaNative.clearTrack("editor", plan.editor.reason)
          : await LumeOtaNative.rollback("editor", plan.editor.reason);
      updateOtaStoreFromStatus(deviceStatus);
      if (plan.editor.replaceWith) {
        deviceStatus = await downloadAndInstallOtaBundle(
          "editor",
          plan.editor.replaceWith,
          plan.keyId,
          manual
        );
        editorUpdatedVersion = plan.editor.replaceWith.version;
        updateOtaStoreFromStatus(deviceStatus);
      }
    }

    if (plan.rn.type === "rollback") {
      anyChange = true;
      rnNeedsRestart = true;
      deviceStatus =
        plan.rn.reason === "rollback-to-builtin"
          ? await LumeOtaNative.clearTrack("rn", plan.rn.reason)
          : await LumeOtaNative.rollback("rn", plan.rn.reason);
      if (plan.rn.replaceWith) {
        deviceStatus = await downloadAndInstallOtaBundle(
          "rn",
          plan.rn.replaceWith,
          plan.keyId,
          manual
        );
        rnVersion = plan.rn.replaceWith.version;
        rnNotes = plan.rn.replaceWith.notes;
        rnMandatory = plan.rn.replaceWith.mandatory;
      } else {
        rnVersion = "内置版本";
        rnNotes = "当前热更新已被撤回，请重启恢复稳定版本。";
        rnMandatory = true;
      }
      updateOtaStoreFromStatus(deviceStatus, {
        notes: rnNotes,
        mandatory: rnMandatory
      });
    }

    // 2. Independent editorBundle install (no app restart needed).
    if (plan.editor.type === "install") {
      anyChange = true;
      deviceStatus = await downloadAndInstallOtaBundle(
        "editor",
        plan.editor.bundle,
        plan.keyId,
        manual
      );
      editorUpdatedVersion = plan.editor.bundle.version;
      updateOtaStoreFromStatus(deviceStatus);
    }

    // 3. Independent rnBundle install (stages to inactive slot, requires restart).
    if (plan.rn.type === "install") {
      anyChange = true;
      rnNeedsRestart = true;
      rnVersion = plan.rn.bundle.version;
      rnNotes = plan.rn.bundle.notes;
      rnMandatory = plan.rn.bundle.mandatory;
      deviceStatus = await downloadAndInstallOtaBundle(
        "rn",
        plan.rn.bundle,
        plan.keyId,
        manual
      );
      updateOtaStoreFromStatus(deviceStatus, {
        notes: rnNotes,
        mandatory: rnMandatory
      });
    }

    if (!anyChange) {
      updateOtaStoreFromStatus(deviceStatus);
      if (!manual && deviceStatus.rn.stagedBundleId) {
        await maybeAutoApplyStagedRnOta();
      }
      return false;
    }

    if (rnNeedsRestart) {
      if (manual || rnMandatory) {
        useLumeUpdate.setState({
          pending: {
            kind: "ota",
            version: rnVersion ?? deviceStatus.rn.stagedVersion ?? "热更新",
            notes: rnNotes,
            mandatory: rnMandatory,
            requiresRestart: true,
            size: 0,
            phase: "ready"
          }
        });
      }
      if (!manual && deviceStatus.rn.stagedBundleId) {
        await maybeAutoApplyStagedRnOta();
      }
    } else if (editorUpdatedVersion) {
      if (manual) {
        useLumeUpdate.setState({ pending: null });
        const deferred = Boolean(useEditorSourceStore.getState().source.pendingSwap);
        ToastManager.show({
          type: "success",
          message: deferred
            ? `编辑器已更新至 ${editorUpdatedVersion}，退出当前编辑后生效`
            : `编辑器已热更新至 ${editorUpdatedVersion}`
        });
      }
    }

    return true;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    DatabaseLogger.error(e as Error, "Lume OTA check/install failed");
    useLumeOta.setState({ lastError: message });
    if (manual) {
      const current = useLumeUpdate.getState().pending;
      if (current?.kind === "ota") {
        useLumeUpdate.setState({
          pending: { ...current, phase: "failed", error: message }
        });
        return true;
      }
    }
    throw e;
  } finally {
    useLumeOta.setState({ checking: false });
  }
}

export async function checkLumeUpdate(manual = false) {
  if (!isLumeBuild) return;
  if (useLumeUpdate.getState().pending) return;
  if (checkMutex.isLocked()) return;

  await checkMutex.runExclusive(async () => {
    const now = Date.now();
    const shouldCheckNative =
      manual || now - lastNativeCheck >= NATIVE_CHECK_INTERVAL_MS;
    let networkError = false;

    // Step 1: Check native full-app release first (latest.json).
    if (shouldCheckNative) {
      try {
        const rawRelease = await fetchJsonWithTimeout(
          `${LUME_RELEASE_ORIGIN}/downloads/latest.json`,
          12000
        );
        const release = readLumeRelease(
          rawRelease,
          getLumePlatform(),
          DeviceInfo.getBuildNumber()
        );
        if (!manual && AppState.currentState !== "active") return;
        lastNativeCheck = Date.now();

        if (release) {
          if (
            android &&
            !DeviceInfo.supportedAbisSync().includes("arm64-v8a")
          ) {
            if (manual) {
              Alert.alert(
                "暂无适用的安装包",
                "当前 Android 安装包需要 ARM64 设备。"
              );
              return;
            }
          } else if (manual || promptedBuild !== release.build) {
            promptedBuild = release.build;
            useLumeUpdate.setState({
              pending: { kind: "native", release, phase: "available" }
            });
            return;
          }
        }
      } catch (e) {
        networkError = true;
        DatabaseLogger.error(e as Error, "Lume native release check failed");
      }
    }

    // Step 2: Check OTA manifest (ota/stable/latest.json) independently for RN + Editor.
    if (!manual && AppState.currentState !== "active") return;
    let otaHandled = false;
    try {
      otaHandled = await checkLumeOtaUpdates(manual);
    } catch {
      networkError = true;
    }

    if (manual && !otaHandled && !useLumeUpdate.getState().pending) {
      if (networkError) {
        Alert.alert("暂时无法检查更新", "请检查网络后重试。");
      } else {
        const status = useLumeOta.getState().status;
        if (status?.rn.stagedBundleId && status.rn.stagedVersion) {
          useLumeUpdate.setState({
            pending: {
              kind: "ota",
              version: status.rn.stagedVersion,
              notes: useLumeOta.getState().stagedNotice?.notes ?? null,
              mandatory: useLumeOta.getState().stagedNotice?.mandatory ?? false,
              requiresRestart: true,
              size: 0,
              phase: "ready"
            }
          });
        } else {
          Alert.alert("已是最新版本");
        }
      }
    }
  });
}
