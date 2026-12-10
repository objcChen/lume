import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  userDataDir: "",
  automaticUpdates: true,
  isDev: false,
  checkMacNativeRelease: vi.fn(async () => null),
  reloadRendererWithRoot: vi.fn(async () => {}),
  otaCheckForUpdate: vi.fn(),
  otaDownloadAndStage: vi.fn(),
  otaApplyStaged: vi.fn(() => "/tmp/ota-slot-a"),
  otaGetStatus: vi.fn(() => ({
    nativeVersion: "3.4.16",
    nativeBuild: 241,
    activeSlot: null,
    activeOtaId: null,
    activeVersion: null,
    activeStatus: "builtin" as const,
    stagedOtaId: null as string | null,
    stagedVersion: null as string | null,
    stagedNotes: null as string | null,
    lastCheckedAt: null,
    lastRollbackReason: null
  }))
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => mocks.userDataDir),
    getVersion: vi.fn(() => "3.4.16"),
    relaunch: vi.fn(),
    exit: vi.fn()
  },
  shell: {
    openExternal: vi.fn(),
    openPath: vi.fn(),
    showItemInFolder: vi.fn()
  }
}));

vi.mock("electron-updater", () => ({
  CancellationToken: class {},
  autoUpdater: {
    on: vi.fn(),
    checkForUpdates: vi.fn(async () => null),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
    isUpdaterActive: vi.fn()
  }
}));

vi.mock("../src/utils", () => ({
  isDevelopment: () => mocks.isDev,
  isFlatpak: () => false,
  isPortable: () => false,
  isSnap: () => false
}));

vi.mock("../src/utils/config", () => ({
  config: {
    get automaticUpdates() {
      return mocks.automaticUpdates;
    },
    set automaticUpdates(v: boolean) {
      mocks.automaticUpdates = v;
    },
    releaseTrack: "stable"
  }
}));

vi.mock("../src/utils/autoupdater", () => ({
  reloadRendererWithRoot: mocks.reloadRendererWithRoot
}));

vi.mock("../src/utils/mac-updater", () => ({
  checkMacNativeRelease: mocks.checkMacNativeRelease,
  downloadMacDmg: vi.fn(),
  parseMacNativeRelease: vi.fn()
}));

vi.mock("../src/utils/renderer-ota", () => ({
  getDesktopBuildNumber: () => 241,
  getRendererOtaManager: () => ({
    checkForUpdate: mocks.otaCheckForUpdate,
    downloadAndStage: mocks.otaDownloadAndStage,
    applyStaged: mocks.otaApplyStaged,
    getStatus: mocks.otaGetStatus,
    confirmBoot: vi.fn(),
    isPendingConfirmation: () => false,
    rollback: vi.fn()
  })
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal("MAC_APP_STORE", false);
  mocks.userDataDir = mkdtempSync(path.join(tmpdir(), "lume-updater-auto-"));
  mocks.automaticUpdates = true;
  mocks.isDev = false;
  mocks.otaCheckForUpdate.mockResolvedValue({
    rolledBack: false,
    activeRoot: null,
    decision: { action: "noop", reason: "already-active" }
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(mocks.userDataDir, { recursive: true, force: true });
});

test("automatic cold-start and warm-start checks respect automaticUpdates, 5s debounce, and stay silent when up-to-date", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);

  const mod = await import("../src/api/updater");
  mod.resetUpdaterStateForTests();

  const checkingListener = vi.fn();
  const notAvailableListener = vi.fn();
  const sub1 = (await mod.updaterRouter
    .createCaller({})
    .onChecking())
    .subscribe({ next: checkingListener });
  const sub2 = (await mod.updaterRouter
    .createCaller({})
    .onNotAvailable())
    .subscribe({ next: notAvailableListener });

  // Disabled automaticUpdates -> skipped
  mocks.automaticUpdates = false;
  await mod.checkForUpdatesNow({ automatic: true, reason: "cold-start" });
  expect(mocks.otaCheckForUpdate).not.toHaveBeenCalled();

  // Enabled -> cold start runs immediately, without noisy status events
  mocks.automaticUpdates = true;
  await mod.checkForUpdatesNow({ automatic: true, reason: "cold-start" });
  expect(mocks.otaCheckForUpdate).toHaveBeenCalledTimes(1);
  expect(checkingListener).not.toHaveBeenCalled();
  expect(notAvailableListener).not.toHaveBeenCalled();

  // Warm start within 5s debounce -> skipped
  vi.setSystemTime(102_000);
  await mod.checkForUpdatesNow({ automatic: true, reason: "warm-start" });
  expect(mocks.otaCheckForUpdate).toHaveBeenCalledTimes(1);

  // Warm start after >= 5s -> runs again
  vi.setSystemTime(106_000);
  await mod.checkForUpdatesNow({ automatic: true, reason: "warm-start" });
  expect(mocks.otaCheckForUpdate).toHaveBeenCalledTimes(2);

  // Manual check bypasses debounce and emits checking/not-available
  await mod.checkForUpdatesNow({ automatic: false, reason: "manual" });
  expect(mocks.otaCheckForUpdate).toHaveBeenCalledTimes(3);
  expect(checkingListener).toHaveBeenCalledTimes(1);
  expect(notAvailableListener).toHaveBeenCalledTimes(1);

  sub1.unsubscribe();
  sub2.unsubscribe();
});

test("automatic OTA download emits update-downloaded with autoApply=true and applyStagedOtaIfReady promotes staged slot", async () => {
  const mod = await import("../src/api/updater");
  mod.resetUpdaterStateForTests();

  const downloadedListener = vi.fn();
  const sub = (await mod.updaterRouter
    .createCaller({})
    .onDownloaded())
    .subscribe({ next: downloadedListener });

  const bundle = {
    id: "desktop-renderer-3.4.16-web.2",
    version: "3.4.16+web.2",
    scope: "desktop",
    path: "/downloads/ota/bundles/lume-ota-desktop-renderer-3.4.16-web.2-abcdef123456.zip",
    size: 12345,
    sha256: "a".repeat(64),
    signature: "sig",
    minNativeBuild: 241,
    maxNativeBuild: null,
    minAppVersion: "3.4.16",
    maxAppVersion: null,
    nativeFingerprint: "electron37-ipc-v1",
    hermesBytecodeVersion: null,
    excludedPaths: null,
    mandatory: false,
    notes: "hotfix",
    rollbackTo: null
  };

  mocks.otaCheckForUpdate.mockResolvedValueOnce({
    rolledBack: false,
    activeRoot: null,
    decision: { action: "update", bundle }
  });
  mocks.otaDownloadAndStage.mockResolvedValueOnce({
    otaId: bundle.id,
    version: bundle.version,
    notes: bundle.notes
  });

  await mod.checkForUpdatesNow({ automatic: true, reason: "warm-start" });

  expect(mocks.otaDownloadAndStage).toHaveBeenCalledTimes(1);
  expect(downloadedListener).toHaveBeenCalledWith({
    version: "3.4.16+web.2",
    kind: "ota",
    otaId: "desktop-renderer-3.4.16-web.2",
    notes: "hotfix",
    autoApply: true
  });

  mocks.otaGetStatus.mockReturnValueOnce({
    nativeVersion: "3.4.16",
    nativeBuild: 241,
    activeSlot: null,
    activeOtaId: null,
    activeVersion: null,
    activeStatus: "builtin",
    stagedOtaId: bundle.id,
    stagedVersion: bundle.version,
    stagedNotes: bundle.notes,
    lastCheckedAt: null,
    lastRollbackReason: null
  });
  const applied = await mod.applyStagedOtaIfReady();
  expect(applied).toBe(true);
  expect(mocks.otaApplyStaged).toHaveBeenCalledTimes(1);
  expect(mocks.reloadRendererWithRoot).toHaveBeenCalledWith("/tmp/ota-slot-a", true);

  sub.unsubscribe();
});
