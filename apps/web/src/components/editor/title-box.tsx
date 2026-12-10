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

import React, { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Textarea } from "@theme-ui/components";
import { SaveState, useEditorStore } from "../../stores/editor-store";
import { debounceWithId } from "@notesnook/common";
import { useEditorConfig, useEditorManager } from "./manager";
import { getFontById } from "@notesnook/editor";
import { replaceDateTime } from "@notesnook/editor";
import { useStore as useSettingsStore } from "../../stores/setting-store";
import { AppEventManager, AppEvents } from "../../common/app-events";
import { strings } from "@notesnook/intl";
import { NEWLINE_STRIP_REGEX } from "@notesnook/core";

import { useSharedNotes } from "../shared-notes/service";
import { updateSharedTitle } from "../shared-notes/use-shared-editor";

type TitleBoxProps = {
  id: string;
  readonly: boolean;
};

function TitleBox(props: TitleBoxProps) {
  const { readonly, id } = props;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pendingChanges = useRef(false);
  const isComposingRef = useRef(false);
  const sessionType = useEditorStore((store) => store.getSession(id)?.type);
  const sessionTitle = useEditorStore((store) => {
    const session = store.getSession(id, ["default"]);
    return session?.note.isGeneratedTitle ? session.note.title : null;
  });
  const sessionSpellcheck = useEditorStore((store) => {
    const session = store.getSession(id);
    return session && "note" in session && session?.note.spellcheck;
  });
  const noteId = useEditorStore((store) => {
    const session = store.getSession(id, ["default", "readonly"]);
    return session?.note.id;
  });
  const shared = useSharedNotes((state) => !!noteId && !!state.notes[noteId]);
  const { editorConfig } = useEditorConfig();
  const dateFormat = useSettingsStore((store) => store.dateFormat);
  const timeFormat = useSettingsStore((store) => store.timeFormat);

  const fontFamily = useMemo(
    () => getFontById(editorConfig.fontFamily)?.font || "heading",
    [editorConfig.fontFamily]
  );

  useLayoutEffect(() => {
    const session = useEditorStore.getState().getSession(id);
    if (!session || !("note" in session) || !session.note || !inputRef.current)
      return;
    if (pendingChanges.current || shared) return;

    const { title } = session.note;
    if (inputRef.current.value === title) return;

    withSelectionPersist(inputRef.current, (input) => {
      input.value = title || "";
      setTimeout(() => resizeTextarea(input));
    });
  }, [sessionType, id, sessionTitle, shared]);

  useEffect(() => {
    const { unsubscribe } = AppEventManager.subscribe(
      AppEvents.changeNoteTitle,
      ({
        preventSave,
        title,
        sessionId
      }: {
        title: string;
        preventSave: boolean;
        sessionId: string;
      }) => {
        if (!inputRef.current || sessionId !== id) return;
        withSelectionPersist(inputRef.current, (input) => {
          input.value = title;
          resizeTextarea(input);
        });
        if (!preventSave && !shared) {
          pendingChanges.current = true;
          debouncedOnTitleChange(sessionId, sessionId, title, pendingChanges);
        }
      }
    );

    return () => {
      unsubscribe();
    };
  }, [id, shared]);

  return (
    <Textarea
      ref={inputRef}
      variant="clean"
      id={`editor-title-${id}`}
      data-test-id="editor-title"
      data-session-id={id}
      className="editorTitle"
      placeholder={strings.noteTitle()}
      readOnly={readonly || (!!noteId?.startsWith("lume-") && !shared)}
      spellCheck={sessionSpellcheck}
      dir="auto"
      wrap="soft"
      rows={1}
      sx={{
        m: 0,
        py: 1,
        px: 0,
        fontFamily,
        fontSize: ["1.625em", "1.625em", "1.8em"],
        fontWeight: "heading",
        width: "100%",
        fieldSizing: "content",
        whiteSpace: "pre-wrap",
        resize: "none",
        overflow: "hidden",
        "::placeholder": {
          color: "placeholder"
        }
      }}
      onCompositionStart={() => {
        isComposingRef.current = true;
      }}
      onCompositionEnd={(e) => {
        isComposingRef.current = false;
        const target = e.currentTarget;
        const next = replaceDateTime(
          target.value,
          dateFormat,
          timeFormat
        ).replace(NEWLINE_STRIP_REGEX, " ");
        if (next !== target.value) {
          target.value = next;
        }
        if (shared) {
          updateSharedTitle(id, next);
          pendingChanges.current = false;
        } else {
          pendingChanges.current = true;
          debouncedOnTitleChange(id, id, next, pendingChanges);
        }
        resizeTextarea(target);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          if (
            isComposingRef.current ||
            e.nativeEvent.isComposing ||
            e.keyCode === 229
          ) {
            return;
          }
          e.preventDefault();
          const context = useEditorManager.getState().getEditor(id);
          if (!context) return;
          context.editor?.focus({ position: "start", scrollIntoView: false });
        }
      }}
      onChange={(e) => {
        if (!(e.target instanceof HTMLTextAreaElement)) return;
        if (
          isComposingRef.current ||
          (e.nativeEvent as InputEvent)?.isComposing
        ) {
          resizeTextarea(e.target);
          return;
        }
        pendingChanges.current = true;
        const next = replaceDateTime(
          e.target.value,
          dateFormat,
          timeFormat
        ).replace(NEWLINE_STRIP_REGEX, " ");
        if (next !== e.target.value) {
          e.target.value = next;
        }
        if (shared) {
          updateSharedTitle(id, next);
          pendingChanges.current = false;
        } else {
          debouncedOnTitleChange(id, id, next, pendingChanges);
        }
        resizeTextarea(e.target);
      }}
    />
  );
}

export default React.memo(TitleBox, (prevProps, nextProps) => {
  return prevProps.readonly === nextProps.readonly;
});

export function resizeTextarea(input: HTMLTextAreaElement) {
  if (input.scrollHeight === 0) return;

  input.style.height = "auto";
  requestAnimationFrame(() => {
    input.style.height = input.scrollHeight + "px";
  });
}

async function onTitleChange(
  noteId: string,
  title: string,
  pendingChanges: React.MutableRefObject<boolean>
) {
  await useEditorStore.getState().setTitle(noteId, title);
  pendingChanges.current = false;
}

const debouncedOnTitleChange = debounceWithId(onTitleChange, 100);

function withSelectionPersist(
  input: HTMLTextAreaElement,
  action: (input: HTMLTextAreaElement) => void
) {
  const selection = {
    start: input.selectionStart,
    end: input.selectionEnd,
    direction: input.selectionDirection
  };
  action(input);
  input.setSelectionRange(
    selection.start,
    selection.end,
    selection.direction || undefined
  );
}
