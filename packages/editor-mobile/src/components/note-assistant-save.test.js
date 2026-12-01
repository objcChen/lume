import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { NoteAssistant, NoteAssistantButton } from "./note-assistant";
import { postAsyncWithTimeout } from "../utils";
import "../utils/commands";

jest.mock("../utils", () => ({ postAsyncWithTimeout: jest.fn() }));
jest.mock("@notesnook/editor", () => ({ createTiptapSchema: jest.fn() }));
jest.mock("../utils/shared-document", () => ({ projectSharedNote: jest.fn() }));
jest.mock("../hooks/useSettings", () => ({ useSettingsStore: jest.fn() }));
jest.mock("../hooks/useTabStore", () => {
  const state = { currentTab: "tab", getCurrentNoteId: () => "note" };
  return {
    useTabStore: Object.assign((select) => select(state), {
      getState: () => state
    })
  };
});

test("detaches the shared document before clearing a reused editor", () => {
  let shared = true;
  const eraseSharedBody = jest.fn();
  globalThis.editors = {
    tab: {
      commands: {
        blur: jest.fn(),
        clearContent: () => {
          if (shared) eraseSharedBody();
        }
      }
    }
  };
  globalThis.editorControllers = {
    tab: {
      detachSharedDocument: () => (shared = false),
      content: { current: "<p>Saved body</p>" },
      onUpdate: jest.fn(),
      setTitle: jest.fn()
    }
  };
  globalThis.editorTitles = {};
  globalThis.statusBars = {};
  try {
    globalThis.commands.clearContent("tab");
    expect(eraseSharedBody).not.toHaveBeenCalled();
    expect(globalThis.editorControllers.tab.content.current).toBe("");
  } finally {
    delete globalThis.editors;
    delete globalThis.editorControllers;
    delete globalThis.editorTitles;
    delete globalThis.statusBars;
  }
});
jest.mock("@notesnook/editor/prosemirror.js", () => ({
  DOMParser: {
    fromSchema: () => ({ parse: () => ({ content: "New body" }) })
  },
  DOMSerializer: {
    fromSchema: () => ({
      serializeFragment: () => globalThis.document.createTextNode("Original body")
    })
  }
}), { virtual: true });

test("keeps the AI result open until the note save is confirmed", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const doc = { content: { size: 1, descendants() {} }, eq: () => true };
  const transaction = { docChanged: true };
  transaction.replaceWith = () => transaction;
  transaction.setMeta = () => transaction;
  transaction.scrollIntoView = () => transaction;
  const editor = {
    isEditable: true,
    state: { selection: { empty: true }, doc, tr: transaction },
    view: { dispatch: jest.fn() }
  };
  let confirmSave;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.editorTitles = {};
  globalThis.editorControllers = {
    tab: {
      applyAssistantEdit: (_editor, apply) => {
        apply();
        return () => new Promise((resolve) => (confirmSave = resolve));
      }
    }
  };
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  HTMLElement.prototype.scrollTo = jest.fn();
  postAsyncWithTimeout.mockImplementation((_type, message) =>
    Promise.resolve(
      message.action === "assistant-scope"
        ? { scope: "scope", model: { provider: "test", model: "test" } }
        : { text: '{"reply":"Updated","html":"<p>New body</p>"}' }
    )
  );
  const click = (label) =>
    [...document.querySelectorAll("button")]
      .find((button) => (button.getAttribute("aria-label") || button.textContent) === label)
      .click();

  try {
    await act(async () => {
      root.render(
        <>
          <NoteAssistantButton tabId="tab" />
          <NoteAssistant editor={editor} tabId="tab" noteId="note" />
        </>
      );
    });
    await act(async () => click("笔记 AI"));
    await act(async () => click("润色表达"));
    await act(async () => click("应用到正文"));

    expect(editor.view.dispatch).toHaveBeenCalledTimes(1);
    expect(document.querySelector("dialog[open]")).toBeTruthy();
    expect(document.querySelector('button[aria-label="关闭"]').disabled).toBe(true);
    expect(
      window.dispatchEvent(new Event("handleBackPress", { cancelable: true }))
    ).toBe(false);

    await act(async () => confirmSave());
    expect(document.querySelector("dialog")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete globalThis.editorTitles;
    delete globalThis.editorControllers;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    delete HTMLDialogElement.prototype.showModal;
    delete HTMLDialogElement.prototype.close;
    delete HTMLElement.prototype.scrollTo;
    postAsyncWithTimeout.mockReset();
  }
});
