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

import { SettingsGroup } from "./types";
import { appVersion } from "../../utils/version";
import { checkForUpdate, downloadUpdate } from "../../utils/updater";
import { desktop } from "../../common/desktop-bridge";
import { isMac } from "../../utils/platform";
import { clearLogs, downloadLogs } from "../../utils/logger";
import { useAutoUpdateStore } from "../../hooks/use-auto-updater";
import { strings } from "@notesnook/intl";
import { showToast } from "../../utils/toast";

async function checkMacRelease() {
  const origin = "https://lume.objchen.cn";
  try {
    const version = await desktop?.updater.checkMacRelease.query();
    const versionPattern = /^\d+\.\d+\.\d+$/;
    if (
      !version ||
      !versionPattern.test(version) ||
      !versionPattern.test(appVersion.clean)
    )
      throw new Error();
    const current = appVersion.clean.split(".").map(Number);
    const latest: number[] = version.split(".").map(Number);
    const firstDifference = latest.findIndex(
      (part, index) => part !== current[index]
    );
    if (
      firstDifference < 0 ||
      latest[firstDifference] < current[firstDifference]
    ) {
      showToast("info", "当前已是最新版本");
      return;
    }
    showToast(
      "info",
      `Lume ${version} 可下载`,
      [
        { text: "前往官网", onClick: () => window.open(`${origin}/#downloads`) }
      ],
      0
    );
  } catch {
    showToast("error", "无法检查更新，请稍后再试");
  }
}

export const AboutSettings: SettingsGroup[] = [
  {
    key: "about",
    section: "about",
    header: strings.about(),
    settings: [
      {
        key: "version",
        title: "检查更新",
        description: appVersion.clean,
        onStateChange: (listener) =>
          useAutoUpdateStore.subscribe((state) => state.status, listener),
        components: () => {
          const isMacDesktop = IS_DESKTOP_APP && isMac();
          const isAvailable =
            !isMacDesktop &&
            useAutoUpdateStore.getState().status?.type === "available";
          return [
            {
              type: "button",
              action: isAvailable
                ? downloadUpdate
                : isMacDesktop
                ? checkMacRelease
                : checkForUpdate,
              title: isAvailable
                ? strings.installUpdate()
                : strings.checkForUpdates(),
              variant: "secondary"
            }
          ];
        }
      }
    ]
  }
];

export const SupportSettings: SettingsGroup[] = [
  {
    key: "troubleshooting",
    section: "support",
    header: "调试",
    settings: [
      {
        key: "download-logs",
        title: "查看日志",
        components: [
          {
            type: "button",
            action: downloadLogs,
            title: strings.network.download(),
            variant: "secondary"
          },
          {
            type: "button",
            action: clearLogs,
            title: strings.clear(),
            variant: "errorSecondary"
          }
        ]
      }
    ]
  }
];
