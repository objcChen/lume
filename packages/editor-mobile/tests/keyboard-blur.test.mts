import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { blurCollapsedCaret } from "../src/utils/keyboard-blur.ts";

test("blurs focused ProseMirror editor and clears collapsed DOM selection", () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div class='ProseMirror' tabindex='0' contenteditable='true'>Hello world</div></body></html>"
  );
  const { window } = dom;
  const { document } = window;
  const el = document.querySelector(".ProseMirror") as HTMLElement;
  el.focus();
  assert.equal(document.activeElement, el);

  const range = document.createRange();
  range.setStart(el.firstChild!, 2);
  range.collapse(true);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  assert.equal(sel.rangeCount, 1);

  let editorDomBlurCount = 0;
  const result = blurCollapsedCaret({
    doc: document,
    win: window as unknown as Window,
    editor: {
      isDestroyed: false,
      isFocused: true,
      state: { selection: { empty: true } },
      view: {
        dom: {
          blur: () => {
            editorDomBlurCount += 1;
            el.blur();
          }
        }
      }
    }
  });

  assert.equal(result, true);
  assert.equal(editorDomBlurCount, 1);
  assert.notEqual(document.activeElement, el);
  assert.equal(sel.rangeCount, 0);
});

test("preserves focused ProseMirror editor when ProseMirror selection is non-empty", () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div class='ProseMirror' tabindex='0' contenteditable='true'>Hello world</div></body></html>"
  );
  const { window } = dom;
  const { document } = window;
  const el = document.querySelector(".ProseMirror") as HTMLElement;
  el.focus();

  const range = document.createRange();
  range.setStart(el.firstChild!, 2);
  range.collapse(true);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);

  let editorDomBlurCount = 0;
  const result = blurCollapsedCaret({
    doc: document,
    win: window as unknown as Window,
    editor: {
      isDestroyed: false,
      isFocused: true,
      state: { selection: { empty: false } },
      view: {
        dom: {
          blur: () => {
            editorDomBlurCount += 1;
            el.blur();
          }
        }
      }
    }
  });

  assert.equal(result, false);
  assert.equal(editorDomBlurCount, 0);
  assert.equal(document.activeElement, el);
  assert.equal(sel.rangeCount, 1);
});

test("preserves DOM contenteditable when DOM text selection is non-empty", () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div class='ProseMirror' tabindex='0' contenteditable='true'>Hello world</div></body></html>"
  );
  const { window } = dom;
  const { document } = window;
  const el = document.querySelector(".ProseMirror") as HTMLElement;
  el.focus();

  const range = document.createRange();
  range.setStart(el.firstChild!, 0);
  range.setEnd(el.firstChild!, 5);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  assert.equal(sel.toString(), "Hello");

  const result = blurCollapsedCaret({
    doc: document,
    win: window as unknown as Window
  });

  assert.equal(result, false);
  assert.equal(document.activeElement, el);
  assert.equal(sel.rangeCount, 1);
  assert.equal(sel.toString(), "Hello");
});

test("blurs focused title textarea when caret is collapsed", () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><textarea id='editor-title'>Note title</textarea></body></html>"
  );
  const { window } = dom;
  const { document } = window;
  const textarea = document.getElementById("editor-title") as HTMLTextAreaElement;
  textarea.focus();
  textarea.setSelectionRange(4, 4);
  assert.equal(document.activeElement, textarea);

  const result = blurCollapsedCaret({
    doc: document,
    win: window as unknown as Window
  });

  assert.equal(result, true);
  assert.equal(document.activeElement, document.body);
});

test("preserves focused title textarea when text selection is non-empty", () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><textarea id='editor-title'>Note title</textarea></body></html>"
  );
  const { window } = dom;
  const { document } = window;
  const textarea = document.getElementById("editor-title") as HTMLTextAreaElement;
  textarea.focus();
  textarea.setSelectionRange(0, 4);
  assert.equal(document.activeElement, textarea);

  const result = blurCollapsedCaret({
    doc: document,
    win: window as unknown as Window
  });

  assert.equal(result, false);
  assert.equal(document.activeElement, textarea);
});
