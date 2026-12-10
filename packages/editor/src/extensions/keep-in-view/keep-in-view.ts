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

import { Editor, Extension } from "@tiptap/core";
import { inlineDebounce } from "../../utils/debounce.js";

type KeepInViewOptions = {
  scrollIntoViewOnWindowResize: boolean;
};

export const KeepInView = Extension.create<
  KeepInViewOptions,
  {
    onWindowResize?: ((this: Window, ev: UIEvent) => void) | undefined;
  }
>({
  name: "keepinview",
  addOptions() {
    return {
      scrollIntoViewOnWindowResize: true
    };
  },

  addStorage() {
    return {
      onWindowResize: undefined
    };
  },

  onCreate() {
    if (!this.options.scrollIntoViewOnWindowResize) return;
    if (this.storage.onWindowResize) return;

    this.storage.onWindowResize = () => {
      if (this.editor.isFocused && this.editor.state.selection.empty) {
        keepLastLineInView(this.editor);
      }
    };
    window.addEventListener("resize", this.storage.onWindowResize);
  },

  onDestroy() {
    if (!this.storage.onWindowResize) return;
    window.removeEventListener("resize", this.storage.onWindowResize);
    this.storage.onWindowResize = undefined;
  },

  onUpdate() {
    if (!this.editor.isFocused) return;
    inlineDebounce(
      "keep_in_view",
      () => {
        keepLastLineInView(this.editor);
      },
      80
    );
  }
});

export function keepLastLineInView(
  editor: Editor,
  marginBottom = 32,
  marginTop = 24
) {
  if (
    !editor.view ||
    editor.view.isDestroyed ||
    !editor.isFocused ||
    !editor.state.selection.empty ||
    !editor.isEditable
  )
    return;

  const isPopupVisible = document.querySelector(".editor-mobile-toolbar-popup");
  const pos = Math.max(
    0,
    Math.min(editor.state.selection.$from.pos, editor.state.doc.content.size)
  );

  let coords: { top: number; bottom: number };
  try {
    coords = editor.view.coordsAtPos(pos);
  } catch {
    return;
  }
  if (coords.top === 0 && coords.bottom === 0) return;

  let { node: domNode } = editor.view.domAtPos(pos);
  if (domNode.nodeType === Node.TEXT_NODE && domNode.parentNode) {
    domNode = domNode.parentNode;
  }
  if (!(domNode instanceof HTMLElement)) return;

  const container = findScrollContainer(domNode);
  const containerRect =
    container === document.documentElement
      ? { top: 0, bottom: window.innerHeight }
      : container.getBoundingClientRect();

  const effectiveBottomMargin = marginBottom + (isPopupVisible ? 60 : 0);
  const lowerBound = containerRect.bottom - effectiveBottomMargin;
  const upperBound = containerRect.top + marginTop;

  if (coords.bottom > lowerBound) {
    container.scrollBy({
      top: coords.bottom - lowerBound,
      behavior: "auto"
    });
  } else if (coords.top < upperBound) {
    container.scrollBy({
      top: coords.top - upperBound,
      behavior: "auto"
    });
  }
}

const findScrollContainer = (element: HTMLElement): HTMLElement => {
  let parent = element.parentElement;
  while (parent && parent !== document.documentElement) {
    const overflowY = getComputedStyle(parent).overflowY;
    if (/^(auto|scroll)$/.test(overflowY)) {
      return parent;
    }
    parent = parent.parentElement;
  }

  return document.documentElement;
};
