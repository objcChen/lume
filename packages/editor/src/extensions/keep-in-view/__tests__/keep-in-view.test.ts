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

import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createEditor, h, p } from "../../../../test-utils/index.js";
import { KeepInView, keepLastLineInView } from "../keep-in-view.js";

function setupScrollableHost() {
  const scroller = h("div");
  scroller.style.overflowY = "auto";
  const editorElement = h("div");
  scroller.appendChild(editorElement);
  document.body.appendChild(scroller);

  scroller.getBoundingClientRect = () =>
    ({
      top: 50,
      bottom: 550,
      left: 0,
      right: 390,
      width: 390,
      height: 500,
      x: 0,
      y: 50,
      toJSON: () => ({})
    }) as DOMRect;
  const scrollBySpy = vi.fn();
  scroller.scrollBy = scrollBySpy;

  return { scroller, editorElement, scrollBySpy };
}

describe("KeepInView", () => {
  const createdEditors: Editor[] = [];

  afterEach(() => {
    while (createdEditors.length) {
      createdEditors.pop()?.destroy();
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  test("does not scroll when editor is unfocused or selection is non-empty", () => {
    const { editorElement, scrollBySpy } = setupScrollableHost();
    const { editor } = createEditor({
      element: editorElement,
      initialContent: h("div", [p(["hello world"])]).innerHTML,
      extensions: {
        keepinview: KeepInView.configure({ scrollIntoViewOnWindowResize: false })
      }
    });
    createdEditors.push(editor);

    vi.spyOn(editor.view, "coordsAtPos").mockReturnValue({
      top: 540,
      bottom: 560,
      left: 10,
      right: 10
    });

    // Unfocused -> should not scroll
    vi.spyOn(editor, "isFocused", "get").mockReturnValue(false);
    keepLastLineInView(editor);
    expect(scrollBySpy).not.toHaveBeenCalled();

    // Focused with non-empty selection -> should not scroll
    vi.spyOn(editor, "isFocused", "get").mockReturnValue(true);
    editor.commands.setTextSelection({ from: 1, to: 5 });
    keepLastLineInView(editor);
    expect(scrollBySpy).not.toHaveBeenCalled();
  });

  test("does not scroll on selection update alone", () => {
    vi.useFakeTimers();
    const { editorElement, scrollBySpy } = setupScrollableHost();
    const { editor } = createEditor({
      element: editorElement,
      initialContent: h("div", [p(["line 1"]), p(["line 2"])]).innerHTML,
      extensions: {
        keepinview: KeepInView.configure({ scrollIntoViewOnWindowResize: false })
      }
    });
    createdEditors.push(editor);

    vi.spyOn(editor, "isFocused", "get").mockReturnValue(true);
    vi.spyOn(editor.view, "coordsAtPos").mockReturnValue({
      top: 540,
      bottom: 560,
      left: 10,
      right: 10
    });

    editor.commands.setTextSelection(10);
    vi.advanceTimersByTime(250);
    expect(scrollBySpy).not.toHaveBeenCalled();
  });

  test("only scrolls minimally when caret is clipped outside container bounds", () => {
    const { editorElement, scrollBySpy } = setupScrollableHost();
    const { editor } = createEditor({
      element: editorElement,
      initialContent: h("div", [p(["hello world"])]).innerHTML,
      extensions: {
        keepinview: KeepInView.configure({ scrollIntoViewOnWindowResize: false })
      }
    });
    createdEditors.push(editor);

    vi.spyOn(editor, "isFocused", "get").mockReturnValue(true);
    editor.commands.setTextSelection(3);

    // Inside safe viewport [74, 518] -> no scroll
    const coordsSpy = vi.spyOn(editor.view, "coordsAtPos").mockReturnValue({
      top: 120,
      bottom: 144,
      left: 10,
      right: 10
    });
    keepLastLineInView(editor, 32, 24);
    expect(scrollBySpy).not.toHaveBeenCalled();

    // Clipped at bottom (560 > 550 - 32 = 518) -> delta +42
    coordsSpy.mockReturnValue({
      top: 536,
      bottom: 560,
      left: 10,
      right: 10
    });
    keepLastLineInView(editor, 32, 24);
    expect(scrollBySpy).toHaveBeenCalledWith({ top: 42, behavior: "auto" });

    scrollBySpy.mockClear();

    // Clipped at top (60 < 50 + 24 = 74) -> delta -14
    coordsSpy.mockReturnValue({
      top: 60,
      bottom: 84,
      left: 10,
      right: 10
    });
    keepLastLineInView(editor, 32, 24);
    expect(scrollBySpy).toHaveBeenCalledWith({ top: -14, behavior: "auto" });
  });
});
