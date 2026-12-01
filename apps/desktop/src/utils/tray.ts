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

import { app, Menu, Tray, type MenuItemConstructorOptions } from "electron";
import { AssetManager } from "./asset-manager";
import { isFlatpak } from "./index";
import { bringToFront } from "./bring-to-front";
import { bridge } from "../api/bridge";
import { strings } from "@notesnook/intl";

import {
  clipboardEnabled,
  clipboardPreview,
  transferClipboard
} from "./clipboard-sync";

let tray: Tray | undefined = undefined;
export function destroyTray() {
  tray?.destroy();
  tray = undefined;
}

export function setupTray() {
  if (tray) tray.destroy();

  const trayIconSize =
    process.platform === "win32" || process.platform === "darwin" ? 16 : 32;

  tray = new Tray(
    AssetManager.icon("tray-icon", {
      size: process.platform === "darwin" ? 22 : 32
    })
  );

  const currentTray = tray;
  const menu = (preview?: string) =>
    Menu.buildFromTemplate([
      ...(preview === undefined
        ? []
        : ([
            {
              label:
                process.platform === "win32"
                  ? preview.replace(/&/g, "&&")
                  : preview,
              enabled: false
            },
            {
              label: "推送本机剪贴板到云端",
              click: () => void transferClipboard("push")
            },
            {
              label: "选择文件上传",
              click: () => void transferClipboard("upload")
            },
            {
              label: "拉取云端剪贴板到本机",
              click: () => void transferClipboard("pull")
            },
            {
              label: "清空云端剪贴板",
              click: () => void transferClipboard("clear")
            },
            { type: "separator" }
          ] satisfies MenuItemConstructorOptions[])),
      {
        label: strings.showApp(),
        type: "normal",
        icon: isFlatpak()
          ? undefined
          : AssetManager.icon("tray-icon", { size: trayIconSize }),
        click: bringToFront
      },
      { type: "separator" },
      {
        label: strings.newNote(),
        type: "normal",
        icon: isFlatpak()
          ? undefined
          : AssetManager.icon("note-add", { size: trayIconSize }),
        click: () => {
          bringToFront();
          bridge.onCreateItem("note");
        }
      },
      {
        label: strings.newNotebook(),
        type: "normal",
        icon: isFlatpak()
          ? undefined
          : AssetManager.icon("notebook-add", { size: trayIconSize }),
        click: () => {
          bringToFront();
          bridge.onCreateItem("notebook");
        }
      },
      { type: "separator" },
      {
        label: strings.quit(),
        icon: isFlatpak()
          ? undefined
          : AssetManager.icon("quit", { size: trayIconSize }),
        type: "normal",
        click: () => {
          app.exit(0);
        }
      }
    ]);
  tray.on("double-click", bringToFront);
  tray.setToolTip("Lume");
  if (
    clipboardEnabled() &&
    (process.platform === "darwin" || process.platform === "win32")
  ) {
    let opening = false;
    const openMenu = async () => {
      if (opening) return;
      opening = true;
      try {
        const preview = await clipboardPreview();
        if (tray === currentTray) currentTray.popUpContextMenu(menu(preview));
      } finally {
        opening = false;
      }
    };
    tray.on("click", openMenu);
    tray.on("right-click", openMenu);
  } else {
    if (process.platform !== "darwin") tray.on("click", bringToFront);
    tray.setContextMenu(menu(clipboardEnabled() ? "云端剪贴板" : undefined));
  }
}
