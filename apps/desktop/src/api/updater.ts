/*
This file is part of the Notesnook project (https://notesnook.com/)

Copyright (C) 2023 Streetwriters (Private) Limited

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

import { EventEmitter } from "node:events";
import { initTRPC } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import { CancellationToken, autoUpdater } from "electron-updater";
import { z } from "zod";
import { config } from "../utils/config";
import { app, shell } from "electron";
import { isDevelopment, isFlatpak, isPortable, isSnap } from "../utils";
import { reloadRendererWithRoot } from "../utils/autoupdater";
import {
  MacNativeRelease,
  checkMacNativeRelease,
  downloadMacDmg,
  parseMacNativeRelease
} from "../utils/mac-updater";
import { LUME_OTA_ORIGIN, OtaRendererBundle } from "../utils/ota-verify";
import {
  RendererOtaManager,
  getDesktopBuildNumber,
  getRendererOtaManager
} from "../utils/renderer-ota";

export type DesktopUpdateKind = "ota" | "native" | "native-mac";
export type DesktopUpdateInfo = {
  version: string;
  kind?: DesktopUpdateKind;
  otaId?: string;
  notes?: string;
  build?: number;
  autoApply?: boolean;
};
export type DesktopUpdateProgress = {
  percent: number;
  kind?: DesktopUpdateKind;
};

type UpdaterEventMap = {
  "checking-for-update": undefined;
  "update-available": DesktopUpdateInfo;
  "update-not-available": DesktopUpdateInfo;
  "download-progress": DesktopUpdateProgress;
  "update-downloaded": DesktopUpdateInfo;
  error: Error;
};

type PendingUpdate =
  | { kind: "ota"; bundle: OtaRendererBundle }
  | { kind: "native-mac"; release: MacNativeRelease }
  | { kind: "native" };

const t = initTRPC.create();
const updaterEvents = new EventEmitter();

const AUTO_CHECK_DEBOUNCE_MS = 5_000;

let cancellationToken: CancellationToken | undefined = undefined;
let downloadTimeout: NodeJS.Timeout | undefined = undefined;
let checkInFlight = false;
let lastAutoCheckAt = 0;
let activeDownloadKind: DesktopUpdateKind | null = null;
let pendingUpdate: PendingUpdate | null = null;
let downloadedMacDmgPath: string | null = null;
let electronUpdaterWired = false;

const nativeElectronUpdaterSupported =
  process.platform !== "darwin" && !isFlatpak() && !isSnap() && !isPortable();
const otaSupported = () => !MAC_APP_STORE && !isDevelopment();
const autoUpdatesSupported = () =>
  !MAC_APP_STORE &&
  (nativeElectronUpdaterSupported ||
    process.platform === "darwin" ||
    !isDevelopment());

function getOtaManager(): RendererOtaManager {
  return getRendererOtaManager({
    userDataDir: app.getPath("userData"),
    nativeVersion: app.getVersion(),
    nativeBuild: getDesktopBuildNumber()
  });
}

function wireElectronUpdaterBridge() {
  if (electronUpdaterWired || !nativeElectronUpdaterSupported) return;
  electronUpdaterWired = true;

  autoUpdater.on("checking-for-update", () => {
    updaterEvents.emit("checking-for-update");
  });
  autoUpdater.on("update-available", (info) => {
    pendingUpdate = { kind: "native" };
    if (config.automaticUpdates) {
      updaterEvents.emit("download-progress", { percent: 0, kind: "native" });
      return;
    }
    updaterEvents.emit("update-available", {
      version: info.version,
      kind: "native"
    });
  });
  autoUpdater.on("download-progress", (progress) => {
    updaterEvents.emit("download-progress", {
      percent: progress.percent,
      kind: "native"
    });
  });
  autoUpdater.on("update-downloaded", (info) => {
    pendingUpdate = { kind: "native" };
    updaterEvents.emit("update-downloaded", {
      version: info.version,
      kind: "native"
    });
  });
  autoUpdater.on("error", (err) => {
    updaterEvents.emit("error", err);
  });
}

async function runOtaDownload(bundle: OtaRendererBundle) {
  if (activeDownloadKind) return;
  activeDownloadKind = "ota";
  const ota = getOtaManager();
  try {
    updaterEvents.emit("download-progress", { percent: 0, kind: "ota" });
    const staged = await ota.downloadAndStage(bundle, (percent) => {
      updaterEvents.emit("download-progress", { percent, kind: "ota" });
    });
    pendingUpdate = null;
    updaterEvents.emit("update-downloaded", {
      version: staged.version,
      kind: "ota",
      otaId: staged.otaId,
      notes: staged.notes,
      autoApply: config.automaticUpdates
    });
  } catch (err) {
    console.error("[RendererOTA] Download/stage failed:", err);
    updaterEvents.emit(
      "error",
      err instanceof Error ? err : new Error(String(err))
    );
  } finally {
    activeDownloadKind = null;
  }
}

async function runMacDmgDownload(release: MacNativeRelease) {
  if (activeDownloadKind) return;
  if (process.arch !== "arm64") {
    await shell.openExternal(`${LUME_OTA_ORIGIN}/#downloads`);
    updaterEvents.emit("update-not-available", {
      version: app.getVersion(),
      kind: "native-mac"
    });
    return;
  }
  activeDownloadKind = "native-mac";
  try {
    updaterEvents.emit("download-progress", { percent: 0, kind: "native-mac" });
    const dmgPath = await downloadMacDmg({
      release,
      tempDir: app.getPath("temp"),
      onProgress: (percent) => {
        updaterEvents.emit("download-progress", {
          percent,
          kind: "native-mac"
        });
      }
    });
    downloadedMacDmgPath = dmgPath;
    updaterEvents.emit("update-downloaded", {
      version: `${release.version} (${release.build})`,
      kind: "native-mac",
      build: release.build
    });
  } catch (err) {
    console.error("[MacUpdater] DMG download failed:", err);
    updaterEvents.emit(
      "error",
      err instanceof Error ? err : new Error(String(err))
    );
  } finally {
    activeDownloadKind = null;
  }
}

export async function applyStagedOtaIfReady(): Promise<boolean> {
  if (!otaSupported() || !config.automaticUpdates) return false;
  if (pendingUpdate?.kind === "native") return false;
  const ota = getOtaManager();
  const status = ota.getStatus();
  if (!status.stagedOtaId) return false;
  const newRoot = ota.applyStaged();
  await reloadRendererWithRoot(newRoot, true);
  return true;
}

export function resetUpdaterStateForTests() {
  lastAutoCheckAt = 0;
  checkInFlight = false;
  activeDownloadKind = null;
  pendingUpdate = null;
  downloadedMacDmgPath = null;
}

export async function checkForUpdatesNow(options?: {
  automatic?: boolean;
  reason?: "cold-start" | "warm-start" | "manual";
}): Promise<void> {
  const automatic = Boolean(options?.automatic);
  const reason = options?.reason ?? (automatic ? "warm-start" : "manual");
  if (automatic) {
    if (!autoUpdatesSupported() || !config.automaticUpdates) return;
    if (
      reason === "warm-start" &&
      lastAutoCheckAt > 0 &&
      Date.now() - lastAutoCheckAt < AUTO_CHECK_DEBOUNCE_MS
    ) {
      return;
    }
  }
  if (checkInFlight || activeDownloadKind || cancellationToken) return;
  if (automatic) {
    lastAutoCheckAt = Date.now();
  }
  wireElectronUpdaterBridge();
  checkInFlight = true;
  if (!automatic) {
    updaterEvents.emit("checking-for-update");
  }

  try {
    let nativeMacUpdate: MacNativeRelease | null = null;
    let nativeElectronUpdateFound = false;

    // Step 1: Check native full-app updates first.
    if (process.platform === "darwin" && !MAC_APP_STORE) {
      try {
        nativeMacUpdate = await checkMacNativeRelease({
          currentVersion: app.getVersion(),
          currentBuild: getDesktopBuildNumber()
        });
      } catch (err) {
        console.error("[MacUpdater] Native release check failed:", err);
      }
    } else if (nativeElectronUpdaterSupported) {
      try {
        const result = await autoUpdater.checkForUpdates();
        if (
          result?.updateInfo?.version &&
          result.updateInfo.version !== app.getVersion()
        ) {
          nativeElectronUpdateFound = true;
        }
      } catch (err) {
        console.error("[AutoUpdater] Native check failed:", err);
      }
    }

    // Step 2: Check renderer OTA manifest (always enforces kill-switch first).
    if (otaSupported()) {
      const ota = getOtaManager();
      try {
        const outcome = await ota.checkForUpdate();
        if (outcome.rolledBack) {
          await reloadRendererWithRoot(outcome.activeRoot, false);
          return;
        }

        if (!nativeMacUpdate && !nativeElectronUpdateFound) {
          if (outcome.decision.action === "update") {
            const bundle = outcome.decision.bundle;
            pendingUpdate = { kind: "ota", bundle };
            if (config.automaticUpdates || bundle.mandatory) {
              await runOtaDownload(bundle);
            } else {
              updaterEvents.emit("update-available", {
                version: bundle.version,
                kind: "ota",
                otaId: bundle.id,
                notes: bundle.notes
              });
            }
            return;
          }

          const status = ota.getStatus();
          if (status.stagedOtaId && status.stagedVersion) {
            updaterEvents.emit("update-downloaded", {
              version: status.stagedVersion,
              kind: "ota",
              otaId: status.stagedOtaId,
              notes: status.stagedNotes ?? "",
              autoApply: config.automaticUpdates
            });
            return;
          }
        }
      } catch (err) {
        console.error("[RendererOTA] Manifest check failed:", err);
      }
    }

    // Step 3: Surface macOS native DMG update if newer native build exists.
    if (nativeMacUpdate) {
      pendingUpdate = { kind: "native-mac", release: nativeMacUpdate };
      updaterEvents.emit("update-available", {
        version: `${nativeMacUpdate.version} (${nativeMacUpdate.build})`,
        kind: "native-mac",
        build: nativeMacUpdate.build,
        notes: `Lume ${nativeMacUpdate.version}（构建 ${nativeMacUpdate.build}）原生客户端已发布，点击下载并打开 DMG 安装包。`
      });
      return;
    }

    if (!automatic && !nativeElectronUpdateFound) {
      updaterEvents.emit("update-not-available", {
        version: app.getVersion()
      });
    }
  } finally {
    checkInFlight = false;
  }
}

export const updaterRouter = t.router({
  checkMacRelease: t.procedure.query(async () => {
    if (process.platform !== "darwin") return;
    const response = await fetch(`${LUME_OTA_ORIGIN}/downloads/latest.json`, {
      redirect: "error",
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Cannot load the Lume release manifest.");
    const release = parseMacNativeRelease(await response.json());
    return release?.version;
  }),

  otaStatus: t.procedure.query(() => getOtaManager().getStatus()),

  confirmOtaBoot: t.procedure
    .input(z.object({ otaId: z.string().optional() }).optional())
    .mutation(({ input }) => {
      const ota = getOtaManager();
      ota.confirmBoot(input?.otaId);
      return ota.getStatus();
    }),

  reportOtaBootFailure: t.procedure
    .input(z.object({ reason: z.string().max(256) }))
    .mutation(async ({ input }) => {
      const ota = getOtaManager();
      if (!ota.isPendingConfirmation()) return ota.getStatus();
      const newRoot = ota.rollback(`renderer-error:${input.reason}`, "previous");
      await reloadRendererWithRoot(newRoot, false);
      return ota.getStatus();
    }),

  rollbackOta: t.procedure
    .input(
      z
        .object({
          target: z.enum(["previous", "builtin"]).optional()
        })
        .optional()
    )
    .mutation(async ({ input }) => {
      const ota = getOtaManager();
      const newRoot = ota.rollback(
        "manual-rollback",
        input?.target ?? "builtin"
      );
      await reloadRendererWithRoot(newRoot, false);
      return ota.getStatus();
    }),

  autoUpdates: t.procedure.query(
    () => autoUpdatesSupported() && config.automaticUpdates
  ),

  releaseTrack: t.procedure.query(() => config.releaseTrack),

  install: t.procedure.query(async () => {
    const ota = getOtaManager();
    const otaStatus = ota.getStatus();

    // 1. Apply staged renderer OTA immediately (sub-second reload, no full restart).
    if (otaStatus.stagedOtaId && pendingUpdate?.kind !== "native") {
      const newRoot = ota.applyStaged();
      await reloadRendererWithRoot(newRoot, true);
      return;
    }

    // 2. Open verified macOS DMG in Finder so the user can drag Lume to Applications.
    if (process.platform === "darwin" && downloadedMacDmgPath) {
      const openErr = await shell.openPath(downloadedMacDmgPath);
      if (openErr) {
        shell.showItemInFolder(downloadedMacDmgPath);
      }
      return;
    }

    // 3. Windows/Linux native installer via electron-updater.
    if (nativeElectronUpdaterSupported) {
      autoUpdater.quitAndInstall();
    }
  }),

  download: t.procedure.query(async () => {
    if (activeDownloadKind || cancellationToken) return;

    if (pendingUpdate?.kind === "ota") {
      await runOtaDownload(pendingUpdate.bundle);
      return;
    }

    if (pendingUpdate?.kind === "native-mac") {
      await runMacDmgDownload(pendingUpdate.release);
      return;
    }

    if (!nativeElectronUpdaterSupported) return;
    clearTimeout(downloadTimeout);
    await new Promise<string[]>((resolve, reject) => {
      downloadTimeout = setTimeout(async () => {
        cancellationToken = new CancellationToken();
        autoUpdater.isUpdaterActive();
        await autoUpdater
          .downloadUpdate(cancellationToken)
          .then(resolve)
          .catch(reject)
          .finally(() => (cancellationToken = undefined));
      }, 1000);
    });
  }),

  check: t.procedure.query(() =>
    checkForUpdatesNow({ automatic: false, reason: "manual" })
  ),

  toggleAutoUpdates: t.procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input: { enabled } }) => {
      config.automaticUpdates = enabled;
      if (nativeElectronUpdaterSupported) {
        autoUpdater.autoDownload = enabled;
      }
    }),

  changeReleaseTrack: t.procedure
    .input(z.object({ track: z.string() }))
    .mutation(({ input: { track } }) => {
      config.releaseTrack = track;
      app.relaunch();
      app.exit();
    }),

  onChecking: createSubscription("checking-for-update"),
  onDownloaded: createSubscription("update-downloaded"),
  onDownloadProgress: createSubscription("download-progress"),
  onNotAvailable: createSubscription("update-not-available"),
  onAvailable: createSubscription("update-available"),
  onError: createSubscription("error")
});

function createSubscription<TName extends keyof UpdaterEventMap>(
  eventName: TName
) {
  return t.procedure.subscription(() => {
    return observable<UpdaterEventMap[TName]>((emit) => {
      const listener = (payload: UpdaterEventMap[TName]) => {
        emit.next(payload);
      };
      updaterEvents.removeAllListeners(eventName);
      updaterEvents.addListener(eventName, listener);
      return () => {
        updaterEvents.removeListener(eventName, listener);
      };
    });
  });
}
