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

import { useEffect } from "react";
import { checkForUpdate, installUpdate } from "../utils/updater";
import { AppEventManager, AppEvents } from "../common/app-events";
import BaseStore from "../stores";
import createStore from "../common/store";
import { useStore as useSettingStore } from "../stores/setting-store";
import { desktop } from "../common/desktop-bridge";
import type {
  DesktopUpdateInfo,
  DesktopUpdateKind,
  DesktopUpdateProgress,
  RendererOtaPublicStatus
} from "@notesnook/desktop";

export function isActivelyEditingDom(
  activeElement: Element | null | undefined
): boolean {
  if (!activeElement) return false;
  const tag = activeElement.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  if ((activeElement as HTMLElement).isContentEditable) return true;
  if (typeof activeElement.closest === "function") {
    return Boolean(activeElement.closest(".ProseMirror"));
  }
  return false;
}

const autoAppliedOtaIds = new Set<string>();
let pendingAutoApplyOtaId: string | null = null;

type CompletedUpdateStatus = {
  type: "completed";
  version: string;
  kind?: DesktopUpdateKind;
  otaId?: string;
  notes?: string;
  build?: number;
};
type DownloadingUpdateStatus = {
  type: "downloading";
  progress: number;
  kind?: DesktopUpdateKind;
};
type AvailableUpdateStatus = {
  type: "available";
  version: string;
  kind?: DesktopUpdateKind;
  otaId?: string;
  notes?: string;
  build?: number;
};
type GenericUpdateStatus = { type: "checking" | "updated" };
export type UpdateStatus =
  | AvailableUpdateStatus
  | CompletedUpdateStatus
  | DownloadingUpdateStatus
  | GenericUpdateStatus;

class AutoUpdateStore extends BaseStore<AutoUpdateStore> {
  status?: UpdateStatus;
  otaStatus?: RendererOtaPublicStatus;

  setStatus = (status?: UpdateStatus) => {
    this.set({ status });
  };

  refreshOtaStatus = async () => {
    if (!IS_DESKTOP_APP) return;
    try {
      const otaStatus = await desktop?.updater.otaStatus.query();
      if (otaStatus) this.set({ otaStatus });
    } catch (err) {
      console.error("Failed to fetch OTA status:", err);
    }
  };
}

const [useAutoUpdateStore] = createStore<AutoUpdateStore>(
  (set, get) => new AutoUpdateStore(set, get)
);

type DesktopUpdateInfoWithAutoApply = DesktopUpdateInfo & {
  autoApply?: boolean;
};

let checkingForUpdateTimeout = 0;
export function useAutoUpdater() {
  const { status, setStatus, refreshOtaStatus } = useAutoUpdateStore();

  useEffect(() => {
    void refreshOtaStatus();

    function changeStatus(status?: UpdateStatus) {
      clearTimeout(checkingForUpdateTimeout);
      setStatus(status);
    }

    function checkingForUpdate() {
      changeStatus({ type: "checking" });
      checkingForUpdateTimeout = setTimeout(() => {
        changeStatus({ type: "updated" });
      }, 15000) as unknown as number;
    }

    function updateAvailable(info: DesktopUpdateInfo) {
      changeStatus({
        type: "available",
        version: info.version,
        kind: info.kind,
        otaId: info.otaId,
        notes: info.notes,
        build: info.build
      });
    }

    function updateNotAvailable() {
      if (IS_DESKTOP_APP) changeStatus({ type: "updated" });
      else changeStatus();
      void refreshOtaStatus();
    }

    function updateDownloadCompleted(info: DesktopUpdateInfoWithAutoApply) {
      changeStatus({
        type: "completed",
        version: info.version,
        kind: info.kind,
        otaId: info.otaId,
        notes: info.notes,
        build: info.build
      });
      void refreshOtaStatus();

      if (
        IS_DESKTOP_APP &&
        info.kind === "ota" &&
        info.otaId &&
        info.autoApply &&
        !autoAppliedOtaIds.has(info.otaId)
      ) {
        if (!isActivelyEditingDom(document.activeElement)) {
          autoAppliedOtaIds.add(info.otaId);
          pendingAutoApplyOtaId = null;
          void installUpdate().catch(console.error);
        } else {
          pendingAutoApplyOtaId = info.otaId;
        }
      }
    }

    function updateDownloadProgress(progressInfo: DesktopUpdateProgress) {
      changeStatus({
        type: "downloading",
        progress: progressInfo.percent,
        kind: progressInfo.kind
      });
    }

    const checkingForUpdateEvent = AppEventManager.subscribe(
      AppEvents.checkingForUpdate,
      checkingForUpdate
    );
    const updateAvailableEvent = AppEventManager.subscribe(
      AppEvents.updateAvailable,
      updateAvailable
    );
    const updateNotAvailableEvent = AppEventManager.subscribe(
      AppEvents.updateNotAvailable,
      updateNotAvailable
    );
    const updateCompletedEvent = AppEventManager.subscribe(
      AppEvents.updateDownloadCompleted,
      updateDownloadCompleted
    );
    const updateProgressEvent = AppEventManager.subscribe(
      AppEvents.updateDownloadProgress,
      updateDownloadProgress
    );

    const settingStoreUnsub = useSettingStore.subscribe(
      (s) => s.autoUpdates,
      (autoUpdates) => {
        checkingForUpdate();
        checkForUpdate(autoUpdates).catch(console.error);
      }
    );

    const flushDeferredAutoApply = () => {
      if (!pendingAutoApplyOtaId) return;
      if (
        document.visibilityState === "hidden" ||
        !isActivelyEditingDom(document.activeElement)
      ) {
        const otaId = pendingAutoApplyOtaId;
        if (autoAppliedOtaIds.has(otaId)) {
          pendingAutoApplyOtaId = null;
          return;
        }
        autoAppliedOtaIds.add(otaId);
        pendingAutoApplyOtaId = null;
        void installUpdate().catch(console.error);
      }
    };

    const onFocusOut = () => {
      setTimeout(flushDeferredAutoApply, 0);
    };

    document.addEventListener("focusout", onFocusOut);
    document.addEventListener("visibilitychange", flushDeferredAutoApply);

    return () => {
      document.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("visibilitychange", flushDeferredAutoApply);
      checkingForUpdateEvent.unsubscribe();
      updateAvailableEvent.unsubscribe();
      updateNotAvailableEvent.unsubscribe();
      updateCompletedEvent.unsubscribe();
      updateProgressEvent.unsubscribe();
      settingStoreUnsub();
    };
  }, [refreshOtaStatus, setStatus]);

  return status;
}

export { useAutoUpdateStore };
