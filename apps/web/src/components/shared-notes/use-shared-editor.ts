import type { Editor } from "@notesnook/editor";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SharedDocument } from "@notesnook/editor/shared-document.js";
import { AppEventManager, AppEvents } from "../../common/app-events";
import { showToast } from "../../utils/toast";
import {
  loadSharedEditor,
  markSharedEditing,
  saveSharedUpdate,
  useSharedNotes
} from "./service";

const bindings = new Map<string, SharedDocument>();

export function updateSharedTitle(sessionId: string, title: string) {
  const binding = bindings.get(sessionId);
  if (!binding) return;
  if (binding.title.get("value") !== title) binding.setTitle(title);
}

export function useSharedEditor(
  editor: Editor,
  sessionId: string,
  noteId: string | undefined,
  shared: boolean
) {
  const binding = useRef<SharedDocument>();
  const pending = useRef<Promise<void>>(Promise.resolve());
  const revision = useSharedNotes((state) => state.revision);
  const [boundEditor, setBoundEditor] = useState<Editor>();

  useLayoutEffect(
    () => () => {
      bindings.delete(sessionId);
      binding.current?.destroy();
      binding.current = undefined;
      setBoundEditor(undefined);
    },
    [noteId, sessionId, shared]
  );

  useEffect(() => {
    if (!noteId || !shared) return;
    let active = true;
    void loadSharedEditor(noteId)
      .then((state) => {
        if (!state || !active || editor.isDestroyed) return;
        if (binding.current?.key === state.key) {
          binding.current.bind(editor);
          binding.current.apply(state.updates);
          setBoundEditor(editor);
          return;
        }
        binding.current?.destroy();
        binding.current = new SharedDocument(
          editor,
          state.key,
          state.seed,
          state.updates,
          (update) => {
            markSharedEditing(noteId);
            const saving = saveSharedUpdate(noteId, state.key, update);
            pending.current = saving;
            void saving.catch(() =>
              showToast("error", "共享编辑尚未保存，请保留当前笔记。")
            );
          },
          (title) => {
            AppEventManager.publish(AppEvents.changeNoteTitle, {
              sessionId,
              title,
              preventSave: true
            });
          }
        );
        bindings.set(sessionId, binding.current);
        setBoundEditor(editor);
      })
      .catch((error) =>
        console.warn("Unable to load shared editor state.", error)
      );
    return () => {
      active = false;
    };
  }, [editor, noteId, sessionId, shared, revision]);

  return {
    ready: shared && boundEditor === editor,
    persist: () => pending.current
  };
}
