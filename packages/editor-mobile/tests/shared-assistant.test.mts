import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { Schema } from "@notesnook/editor/prosemirror.js";
import { projectSharedNote } from "../src/utils/shared-document.ts";

const dom = new JSDOM();
const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: {
      content: "text*",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0]
    },
    text: {}
  },
  marks: {
    strong: { parseDOM: [{ tag: "strong" }], toDOM: () => ["strong", 0] }
  }
});

test("an assistant update replays in another replica and preserves the source", () => {
  globalThis.document = dom.window.document;
  try {
    const state = {
      key: "shared/key",
      seed: { title: "Shopping", html: "<p>Coffee</p>" },
      updates: []
    };
    const result = projectSharedNote(schema, state, {
      kind: "append",
      content: "<p>Filters</p>"
    });
    assert.ok(result.update);
    assert.deepEqual(projectSharedNote(schema, state), {
      title: "Shopping",
      text: "Coffee",
      canReplace: true
    });
    const replica = { ...state, updates: [result.update] };
    assert.deepEqual(projectSharedNote(schema, replica), {
      title: "Shopping",
      text: "Coffee\nFilters",
      canReplace: true
    });
    const renamed = projectSharedNote(schema, replica, {
      kind: "rename",
      content: "Groceries"
    });
    assert.ok(renamed.update);
    assert.deepEqual(
      projectSharedNote(schema, {
        ...replica,
        updates: [...replica.updates, renamed.update]
      }),
      { title: "Groceries", text: "Coffee\nFilters", canReplace: true }
    );
  } finally {
    Reflect.deleteProperty(globalThis, "document");
  }
});

test("global replacement rejects formatting present in merged shared content", () => {
  globalThis.document = dom.window.document;
  try {
    const state = {
      key: "shared/key",
      seed: { title: "Shopping", html: "<p>Coffee</p>" },
      updates: []
    };
    const formatted = projectSharedNote(schema, state, {
      kind: "append",
      content: "<p><strong>Filters</strong></p>"
    });
    assert.ok(formatted.update);
    const replica = { ...state, updates: [formatted.update] };
    assert.equal(projectSharedNote(schema, replica).canReplace, false);
    assert.throws(
      () =>
        projectSharedNote(schema, replica, {
          kind: "replace",
          content: "<p>New</p>"
        }),
      /笔记 AI/
    );
  } finally {
    Reflect.deleteProperty(globalThis, "document");
    dom.window.close();
  }
});
