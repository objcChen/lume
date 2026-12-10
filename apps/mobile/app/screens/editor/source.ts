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

import { Platform } from "react-native";
import { create } from "zustand";
import { DatabaseLogger } from "../../common/database";
import { eSendEvent } from "../../services/event-manager";
import { eEditorReset } from "../../utils/events";
import { fluidTabsRef } from "../../utils/global-refs";
import {
  applyEditorSourceTransition,
  createBuiltinEditorSourceState,
  EditorSourceState,
  TrackStatus
} from "../../utils/lume-ota";
import { isLumeOtaSupported, LumeOtaNative } from "../../utils/lume-ota-native";
import { editorState } from "./tiptap/utils";

const EditorMobileSourceUrl =
  Platform.OS === "android"
    ? "file:///android_asset/index.html"
    : "build.bundle/index.html";

export const BUILTIN_EDITOR_URI = EditorMobileSourceUrl;

/**
 * Replace this with dev url when debugging or working on the editor mobile repo.
 * The url should be something like this: http://192.168.100.126:3000/index.html
 */
export const EDITOR_URI = __DEV__
  ? EditorMobileSourceUrl
  : EditorMobileSourceUrl;

export const useEditorSourceStore = create<{
  source: EditorSourceState;
}>(() => ({
  source: createBuiltinEditorSourceState(BUILTIN_EDITOR_URI)
}));

function toFileDirUri(dir: string): string {
  const trimmed = dir.replace(/\/+$/, "");
  return trimmed.startsWith("file://") ? `${trimmed}/` : `file://${trimmed}/`;
}

function toFileIndexUri(uriOrDir: string, isFullUri: boolean): string {
  if (isFullUri) {
    return uriOrDir.startsWith("file://") ? uriOrDir : `file://${uriOrDir}`;
  }
  return `${toFileDirUri(uriOrDir)}index.html`;
}

function isUserActivelyEditing(): boolean {
  try {
    return Boolean(
      editorState().currentlyEditing &&
        fluidTabsRef.current?.page() === "editor"
    );
  } catch {
    return false;
  }
}

export function resolveEditorTrackUris(track: TrackStatus): {
  otaId: string;
  uri: string;
  allowingReadAccessToURL?: string;
} | null {
  if (!track.activeBundleId) return null;
  const uri = track.activeIndexUri
    ? toFileIndexUri(track.activeIndexUri, true)
    : track.activeDir
      ? toFileIndexUri(track.activeDir, false)
      : null;
  if (!uri) return null;

  const readAccessBase = track.readAccessDir || track.activeDir;
  const allowingReadAccessToURL =
    Platform.OS === "ios" && readAccessBase
      ? toFileDirUri(readAccessBase)
      : undefined;

  return {
    otaId: track.activeBundleId,
    uri,
    allowingReadAccessToURL
  };
}

export function syncEditorSourceFromTrack(
  track: TrackStatus | null | undefined,
  options?: { deferIfEditing?: boolean }
): boolean {
  const prev = useEditorSourceStore.getState().source;
  const resolved = track ? resolveEditorTrackUris(track) : null;

  if (!resolved) {
    const next = applyEditorSourceTransition(prev, {
      type: "fallback-builtin",
      builtinUri: BUILTIN_EDITOR_URI
    });
    if (next !== prev) {
      useEditorSourceStore.setState({ source: next });
      if (next.revision !== prev.revision) {
        eSendEvent(eEditorReset);
      }
      return true;
    }
    return false;
  }

  const currentlyEditing =
    options?.deferIfEditing === false ? false : isUserActivelyEditing();
  const next = applyEditorSourceTransition(prev, {
    type: "apply-ota",
    otaId: resolved.otaId,
    uri: resolved.uri,
    allowingReadAccessToURL: resolved.allowingReadAccessToURL,
    currentlyEditing
  });
  if (next !== prev) {
    useEditorSourceStore.setState({ source: next });
    if (next.revision !== prev.revision) {
      eSendEvent(eEditorReset);
    }
    return true;
  }
  return false;
}

export function flushPendingEditorSwap(): boolean {
  const prev = useEditorSourceStore.getState().source;
  if (!prev.pendingSwap) return false;
  const next = applyEditorSourceTransition(prev, { type: "flush-pending" });
  if (next !== prev) {
    useEditorSourceStore.setState({ source: next });
    if (next.revision !== prev.revision) {
      eSendEvent(eEditorReset);
    }
    return true;
  }
  return false;
}

let confirmedEditorOtaId: string | null = null;

export async function confirmActiveEditorBoot(): Promise<void> {
  const { source } = useEditorSourceStore.getState();
  if (!source.isOta || !source.otaId || !isLumeOtaSupported) return;
  if (confirmedEditorOtaId === source.otaId) return;
  confirmedEditorOtaId = source.otaId;
  try {
    await LumeOtaNative.confirmBoot("editor");
  } catch (e) {
    confirmedEditorOtaId = null;
    DatabaseLogger.error(e as Error, "Failed to confirm editor OTA boot");
  }
}

export async function fallbackToBuiltinEditor(
  reason: string
): Promise<boolean> {
  const prev = useEditorSourceStore.getState().source;
  if (!prev.isOta) return false;
  const failedOtaId = prev.otaId;
  DatabaseLogger.warn(
    `Editor OTA failed (${failedOtaId ?? "unknown"}): ${reason}. Falling back to built-in editor.`
  );

  const next = applyEditorSourceTransition(prev, {
    type: "fallback-builtin",
    builtinUri: BUILTIN_EDITOR_URI,
    failedOtaId
  });
  useEditorSourceStore.setState({ source: next });
  if (confirmedEditorOtaId === failedOtaId) {
    confirmedEditorOtaId = null;
  }

  if (isLumeOtaSupported) {
    try {
      await LumeOtaNative.rollback("editor", reason);
    } catch (e) {
      DatabaseLogger.error(e as Error, "Failed to persist editor OTA rollback");
    }
  }
  return true;
}

export async function hydrateEditorSourceFromNative(): Promise<void> {
  if (__DEV__ || !isLumeOtaSupported) return;
  try {
    const status = await LumeOtaNative.getStatus();
    syncEditorSourceFromTrack(status.editor, { deferIfEditing: false });
  } catch (e) {
    DatabaseLogger.error(e as Error, "Failed to hydrate editor OTA source");
  }
}
