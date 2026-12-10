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

export interface BlurEditorLike {
  isDestroyed?: boolean;
  isFocused?: boolean;
  state?: {
    selection?: {
      empty?: boolean;
    };
  };
  view?: {
    dom?: {
      blur?: () => void;
    };
  };
}

/**
 * Synchronously blurs the focused editor/title input and clears a collapsed
 * caret when the soft keyboard hides, while preserving active non-empty text
 * selection ranges.
 */
export function blurCollapsedCaret({
  doc = document,
  win = window,
  editor
}: {
  doc?: Document;
  win?: Window;
  editor?: BlurEditorLike | null;
} = {}): boolean {
  const activeEl = doc.activeElement;
  const tagName = activeEl?.tagName?.toUpperCase();

  if (tagName === "INPUT" || tagName === "TEXTAREA") {
    const input = activeEl as HTMLInputElement | HTMLTextAreaElement;
    if (
      typeof input.selectionStart === "number" &&
      typeof input.selectionEnd === "number" &&
      input.selectionStart !== input.selectionEnd
    ) {
      return false;
    }
    input.blur();
    return true;
  }

  const domSel = win.getSelection?.();
  if (domSel && !domSel.isCollapsed && domSel.toString().length > 0) {
    return false;
  }

  const editorFocused = Boolean(editor && !editor.isDestroyed && editor.isFocused);
  if (
    editorFocused &&
    editor?.state?.selection &&
    editor.state.selection.empty === false
  ) {
    return false;
  }

  let didClear = false;

  // Blur synchronously instead of using TipTap's rAF-deferred blur() so a fast
  // re-tap on the editor cannot race and immediately lose focus.
  if (editorFocused && typeof editor?.view?.dom?.blur === "function") {
    editor.view.dom.blur();
    didClear = true;
  }

  if (
    activeEl &&
    activeEl !== doc.body &&
    activeEl !== doc.documentElement &&
    typeof (activeEl as HTMLElement).blur === "function"
  ) {
    (activeEl as HTMLElement).blur();
    didClear = true;
  }

  if (domSel && domSel.rangeCount > 0 && domSel.isCollapsed) {
    domSel.removeAllRanges();
    didClear = true;
  }

  return didClear;
}
