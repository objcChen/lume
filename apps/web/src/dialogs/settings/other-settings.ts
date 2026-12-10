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
import {
  checkForUpdate,
  downloadUpdate,
  installUpdate
} from "../../utils/updater";
import { desktop } from "../../common/desktop-bridge";
import { clearLogs, downloadLogs } from "../../utils/logger";
import { useAutoUpdateStore } from "../../hooks/use-auto-updater";
import { strings } from "@notesnook/intl";
import { showToast } from "../../utils/toast";

function getVersionDescription(): string {
  const { otaStatus } = useAutoUpdateStore.getState();
  if (!IS_DESKTOP_APP || !otaStatus) return appVersion.clean;
  const nativePart = `${otaStatus.nativeVersion} (构建 ${otaStatus.nativeBuild})`;
  const otaPart =
    otaStatus.activeStatus === "builtin" || !otaStatus.activeOtaId
      ? "内置版本"
      : `热更 ${otaStatus.activeVersion || otaStatus.activeOtaId}`;
  const rollbackPart = otaStatus.lastRollbackReason
    ? ` · 上次回退：${otaStatus.lastRollbackReason}`
    : "";
  return `${nativePart} · ${otaPart}${rollbackPart}`;
}

async function rollbackToBuiltin() {
  try {
    await desktop?.updater.rollbackOta.mutate({ target: "builtin" });
  } catch {
    showToast("error", "回退内置版本失败，请稍后重试");
  }
}

export const AboutSettings: SettingsGroup[] = [
  {
    key: "about",
    section: "about",
    header: strings.about(),
    onRender: () => useAutoUpdateStore.getState().refreshOtaStatus(),
    settings: [
      {
        key: "version",
        title: "检查更新",
        description: getVersionDescription,
        onStateChange: (listener) =>
          useAutoUpdateStore.subscribe(
            (state) => [state.status, state.otaStatus],
            listener
          ),
        components: () => {
          const { status, otaStatus } = useAutoUpdateStore.getState();
          const isAvailable = status?.type === "available";
          const isCompleted = status?.type === "completed";
          const isDownloading = status?.type === "downloading";

          const primaryTitle = isCompleted
            ? status.kind === "ota"
              ? "立即生效"
              : status.kind === "native-mac"
              ? "打开安装包"
              : strings.installUpdate()
            : isAvailable
            ? "下载更新"
            : isDownloading
            ? `下载中 ${Math.round(status.progress)}%`
            : strings.checkForUpdates();

          const primaryAction = isCompleted
            ? installUpdate
            : isAvailable
            ? downloadUpdate
            : checkForUpdate;

          const buttons: Array<{
            type: "button";
            action: () => void | Promise<void>;
            title: string;
            variant: "secondary" | "errorSecondary";
          }> = [
            {
              type: "button",
              action: primaryAction,
              title: primaryTitle,
              variant: "secondary"
            }
          ];

          if (
            IS_DESKTOP_APP &&
            otaStatus &&
            otaStatus.activeStatus !== "builtin" &&
            otaStatus.activeOtaId
          ) {
            buttons.push({
              type: "button",
              action: rollbackToBuiltin,
              title: "回退内置版本",
              variant: "errorSecondary"
            });
          }

          return buttons;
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
