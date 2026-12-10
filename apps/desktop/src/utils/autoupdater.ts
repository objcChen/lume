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

import { app } from "electron";
import { autoUpdater } from "electron-updater";
import { config } from "./config";
import { PROTOCOL_URL, setActiveRendererRoot } from "./protocol";
import { getRendererOtaManager } from "./renderer-ota";

async function configureAutoUpdater() {
  // Squirrel.Mac requires Developer ID signing + notarization, which ad-hoc
  // macOS builds do not have. macOS updates are handled by renderer OTA +
  // mac-updater.ts (self-hosted latest.json + verified DMG).
  if (process.platform === "darwin") return;
  const releaseTrack =
    config.releaseTrack === "stable" ? "latest" : config.releaseTrack;
  const url =
    process.platform === "win32"
      ? `https://lume.objchen.cn/downloads/windows/${releaseTrack}`
      : `https://notesnook.com/api/v1/releases/${process.platform}/${releaseTrack}`;
  autoUpdater.setFeedURL({
    provider: "generic",
    url,
    useMultipleRangeRequest: false,
    channel: releaseTrack
  });

  autoUpdater.autoDownload = config.automaticUpdates;
  autoUpdater.allowDowngrade =
    // only allow downgrade if the current version is a prerelease
    // and the user has changed the release track to stable
    config.releaseTrack === "stable" &&
    autoUpdater.currentVersion.prerelease.length > 0;
  autoUpdater.allowPrerelease = false;
  // Do NOT auto-install on quit. On Windows, if the system shuts down while
  // the NSIS installer is running, it first removes all old files and then
  // gets killed before copying new ones — leaving an empty install directory.
  // Updates should only be installed when the user explicitly triggers it.
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.disableWebInstaller = true;
}

/**
 * Switches the active renderer asset root used by protocol.ts, clears Chromium's
 * HTTP cache so index.html is never stale, arms the boot watchdog if requested,
 * and reloads the main window.
 */
async function reloadRendererWithRoot(
  newRoot: string | null,
  armWatchdog: boolean
): Promise<void> {
  setActiveRendererRoot(newRoot);
  const win = globalThis.window;
  if (!win || win.isDestroyed()) {
    app.relaunch();
    app.exit(0);
    return;
  }

  if (armWatchdog) {
    const ota = getRendererOtaManager({
      userDataDir: app.getPath("userData"),
      nativeVersion: app.getVersion()
    });
    ota.armBootWatchdog(win, PROTOCOL_URL, (fallbackRoot) => {
      void reloadRendererWithRoot(fallbackRoot, false);
    });
  }

  try {
    await win.webContents.session.clearCache();
    await win.webContents.loadURL(PROTOCOL_URL);
  } catch (err) {
    console.error("[RendererOTA] Failed to reload window in-place:", err);
    app.relaunch();
    app.exit(0);
  }
}

export { configureAutoUpdater, reloadRendererWithRoot };
