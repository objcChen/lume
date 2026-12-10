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
import { Editor, TiptapOptions, Toolbar, useTiptap } from "@notesnook/editor";
import { useEffect, useRef } from "react";
import { useTabContext } from "../hooks/useTabStore";
import { EmotionEditorToolbarTheme } from "../theme-factory";
import { postAsyncWithTimeout, Settings } from "../utils";
import { NoteAssistant, NoteAssistantButton } from "./note-assistant";
import { EditorEvents } from "../utils/editor-events";
export default function TiptapEditorWrapper(props: {
  options: Partial<TiptapOptions>;
  onEditorUpdate: (editor: Editor) => void;
  settings: Settings;
}) {
  const tab = useTabContext();
  const editor = useTiptap(props.options, [props.options]);
  globalThis.editors[tab.id] = editor;
  const onEditorUpdateRef = useRef(props.onEditorUpdate);
  onEditorUpdateRef.current = props.onEditorUpdate;

  useEffect(() => {
    onEditorUpdateRef.current(editor);
  }, [editor]);

  return (
    <>
      {tab.session?.locked ? null : (
        <EmotionEditorToolbarTheme>
          <Toolbar
            className="theme-scope-editorToolbar"
            sx={{
              display: props.settings.noToolbar ? "none" : "flex",
              flexShrink: 0,
              width: "100%",
              overflowY: "hidden",
              minHeight: "45px",
              borderTop: "0.5px solid var(--nn_primary_border)",
              overscrollBehaviorX: "contain",
              WebkitOverflowScrolling: "touch"
            }}
            familyNotes={{
              inspect: async () => {
                if (!tab.session?.noteId || tab.session.locked || tab.session.noteLocked || tab.session.readonly) return;
                const scope = await postAsyncWithTimeout(EditorEvents.familyNote, { action: "inspect" },
                  tab.id, tab.session.noteId, undefined, 5000);
                return typeof scope === "string" ? scope : undefined;
              },
              attach: async (scope, tag) => (await postAsyncWithTimeout(EditorEvents.familyNote,
                { action: "attach", scope, tag }, tab.id, tab.session?.noteId, undefined, 8000)) === true,
              models: async () => await postAsyncWithTimeout(EditorEvents.familyNote,
                { action: "models" }, tab.id, tab.session?.noteId, undefined, 5000) || {},
              generate: async (scope, kind, input, expected) => await postAsyncWithTimeout(EditorEvents.familyNote,
                { action: "generate", scope, kind, input, expected }, tab.id, tab.session?.noteId, undefined, 42000)
                || { error: "模型请求未完成。" }
            }}
            leadingTool={!tab.session?.readonly && !tab.session?.noteLocked ? <NoteAssistantButton tabId={tab.id} /> : undefined}
            editor={editor}
            location="bottom"
            tools={
              Array.isArray(props.settings.tools)
                ? [...props.settings.tools]
                : []
            }
            defaultFontFamily={props.settings.fontFamily}
            defaultFontSize={props.settings.fontSize}
          />
        </EmotionEditorToolbarTheme>
      )}
      <NoteAssistant editor={editor} tabId={tab.id} noteId={tab.session?.noteId} />
    </>
  );
}
