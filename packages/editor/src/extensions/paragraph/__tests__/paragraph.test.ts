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

import { afterEach, describe, expect, test } from "vitest";
import { Editor } from "@tiptap/core";
import { createEditor, h } from "../../../../test-utils/index.js";
import { Paragraph } from "../paragraph.js";
import { clipboardTextParser } from "../../clipboard/clipboard-text-parser.js";
import { clipboardTextSerializer } from "../../clipboard/clipboard-text-serializer.js";

describe("paragraph spacing & enter behavior", () => {
  const createdEditors: Editor[] = [];

  afterEach(() => {
    while (createdEditors.length) {
      createdEditors.pop()?.destroy();
    }
  });

  test("pressing Enter at start, middle, and end in single-spaced mode keeps paragraphs intact", () => {
    const editorElement = h("div");
    const { editor } = createEditor({
      element: editorElement,
      initialContent: `<p data-spacing="single">hello</p><p data-spacing="single">world</p>`,
      extensions: {
        paragraph: Paragraph.configure({ doubleSpaced: false })
      }
    });
    createdEditors.push(editor);

    // At start of second paragraph (pos 8 is start of "world": <p>hello</p> = 7, <p> = +1 -> 8)
    editor.commands.setTextSelection(8);
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter" })
    );
    expect(editor.getHTML()).toBe(
      `<p data-spacing="single">hello</p><p data-spacing="single"></p><p data-spacing="single">world</p>`
    );

    // At middle of "world" (split into "wo" and "rld")
    const worldStart = editor.state.doc.content.size - 6; // "world" + closing </p>
    editor.commands.setTextSelection(worldStart + 2);
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter" })
    );
    expect(editor.getHTML()).toBe(
      `<p data-spacing="single">hello</p><p data-spacing="single"></p><p data-spacing="single">wo</p><p data-spacing="single">rld</p>`
    );

    // At end of "rld"
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter" })
    );
    expect(editor.getHTML()).toBe(
      `<p data-spacing="single">hello</p><p data-spacing="single"></p><p data-spacing="single">wo</p><p data-spacing="single">rld</p><p data-spacing="single"></p>`
    );
  });

  test("clipboardTextParser normalizes plain-text and markdown paragraphs to active spacing", () => {
    const editorElement = h("div");
    const { editor } = createEditor({
      element: editorElement,
      initialContent: `<p data-spacing="single"></p>`,
      extensions: {
        paragraph: Paragraph.configure({ doubleSpaced: false })
      }
    });
    createdEditors.push(editor);

    editor.view.dom.setAttribute("data-paragraph-spacing", "single");
    const plainSingle = clipboardTextParser(
      "line 1\nline 2",
      editor.state.selection.$from,
      true,
      editor.view
    );
    expect(plainSingle.content.childCount).toBe(2);
    expect(plainSingle.content.child(0).attrs.spacing).toBe("single");
    expect(plainSingle.content.child(1).attrs.spacing).toBe("single");

    const markdownSingle = clipboardTextParser(
      "**bold**\n\nsecond para",
      editor.state.selection.$from,
      false,
      editor.view
    );
    for (let i = 0; i < markdownSingle.content.childCount; i++) {
      const child = markdownSingle.content.child(i);
      if (child.type.name === "paragraph") {
        expect(child.attrs.spacing).toBe("single");
      }
    }

    editor.view.dom.setAttribute("data-paragraph-spacing", "double");
    const plainDouble = clipboardTextParser(
      "line 1\nline 2",
      editor.state.selection.$from,
      true,
      editor.view
    );
    expect(plainDouble.content.child(0).attrs.spacing).toBe("double");
    expect(plainDouble.content.child(1).attrs.spacing).toBe("double");
  });

  test("clipboardTextSerializer respects data-paragraph-spacing='single' on legacy double-spaced paragraphs", () => {
    const editorElement = h("div");
    const { editor } = createEditor({
      element: editorElement,
      initialContent: `<p data-spacing="double">first</p><p data-spacing="double">second</p>`,
      extensions: {
        paragraph: Paragraph
      }
    });
    createdEditors.push(editor);

    const slice = editor.state.doc.slice(0, editor.state.doc.nodeSize - 2);

    editor.view.dom.setAttribute("data-paragraph-spacing", "single");
    expect(clipboardTextSerializer(slice, editor.view)).toBe("first\nsecond");

    editor.view.dom.setAttribute("data-paragraph-spacing", "double");
    expect(clipboardTextSerializer(slice, editor.view)).toBe("first\n\nsecond");
  });
});
