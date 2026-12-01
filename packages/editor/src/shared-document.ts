import type { Editor } from "./index.js";
import { DOMParser, type Schema } from "./prosemirror.js";
import {
  prosemirrorToYXmlFragment,
  ySyncPlugin,
  yXmlFragmentToProsemirrorJSON,
  ySyncPluginKey
} from "y-prosemirror";
import * as Y from "yjs";

export type SharedDocumentState = {
  key: string;
  seed: { title: string; html: string };
  updates: string[];
};

const received = Symbol("remote-shared-update");

function decodeUpdate(encoded: string) {
  return Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));
}

function encodeUpdate(update: Uint8Array) {
  return btoa(Array.from(update, (byte) => String.fromCharCode(byte)).join(""));
}

function seedSharedNote(
  target: Y.Doc,
  schema: Schema,
  seed: SharedDocumentState["seed"]
) {
  const initial = new Y.Doc();
  initial.clientID = 0;
  const element = document.createElement("div");
  element.innerHTML = seed.html;
  prosemirrorToYXmlFragment(
    DOMParser.fromSchema(schema).parse(element, { preserveWhitespace: true }),
    initial.getXmlFragment("body")
  );
  initial.getMap<string>("title").set("value", seed.title);
  Y.applyUpdate(target, Y.encodeStateAsUpdate(initial), received);
  initial.destroy();
}

export type SharedNoteChange = {
  kind: "rename" | "append" | "replace";
  content: string;
};

export function projectSharedNote(
  schema: Schema,
  state: SharedDocumentState,
  change?: SharedNoteChange
) {
  const doc = new Y.Doc();
  try {
    seedSharedNote(doc, schema, state.seed);
    for (const update of state.updates)
      Y.applyUpdate(doc, decodeUpdate(update), received);
    const title = doc.getMap<string>("title");
    const fragment = doc.getXmlFragment("body");
    const body = schema.nodeFromJSON(yXmlFragmentToProsemirrorJSON(fragment));
    const paragraph = schema.nodes.paragraph.create();
    let canReplace = true;
    body.descendants((node) => {
      if (
        node.marks.length ||
        (!node.isText &&
          node.type.name !== "hardBreak" &&
          !node.sameMarkup(paragraph))
      )
        canReplace = false;
      return canReplace;
    });
    if (!change)
      return {
        title: title.get("value") || "",
        text: body.textBetween(0, body.content.size, "\n"),
        canReplace
      };
    if (change.kind === "replace" && !canReplace)
      throw new Error("这篇笔记包含格式或附件，请使用笔记 AI 改写。");
    const before = Y.encodeStateVector(doc);
    if (change.kind === "rename") title.set("value", change.content);
    else {
      const wrapper = document.createElement("div");
      // Native builds this HTML from escaped model text.
      wrapper.innerHTML = change.content;
      const replacement = DOMParser.fromSchema(schema).parse(wrapper);
      prosemirrorToYXmlFragment(
        change.kind === "append"
          ? body.copy(body.content.append(replacement.content))
          : replacement,
        fragment
      );
    }
    return {
      update: encodeUpdate(Y.encodeStateAsUpdate(doc, before))
    };
  } finally {
    doc.destroy();
  }
}

export class SharedDocument {
  readonly doc = new Y.Doc();
  readonly title = this.doc.getMap<string>("title");
  private editor?: Editor;
  private readonly applied = new Set<string>();
  private readonly fragment = this.doc.getXmlFragment("body");

  constructor(
    editor: Editor,
    readonly key: string,
    seed: SharedDocumentState["seed"],
    updates: string[],
    onUpdate: (update: string) => void,
    onTitleChange: (title: string) => void
  ) {
    // Every replica starts from exactly the same immutable snapshot, with an
    // ID reserved for the seed. Edits use Yjs's independently generated IDs.
    seedSharedNote(this.doc, editor.schema, seed);
    this.apply(updates);
    this.title.observe(() => onTitleChange(this.title.get("value") || ""));
    onTitleChange(this.title.get("value") || "");
    this.bind(editor);
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== received) onUpdate(encodeUpdate(update));
    });
  }

  bind(editor: Editor) {
    if (editor === this.editor) return;
    this.unbind();
    this.editor = editor;
    editor.registerPlugin(ySyncPlugin(this.fragment));
  }

  private unbind() {
    if (this.editor && !this.editor.isDestroyed)
      this.editor.unregisterPlugin(ySyncPluginKey);
    this.editor = undefined;
  }

  apply(updates: string[]) {
    for (const update of updates) {
      if (this.applied.has(update)) continue;
      Y.applyUpdate(this.doc, decodeUpdate(update), received);
      this.applied.add(update);
    }
  }

  setTitle(title: string) {
    this.title.set("value", title);
  }

  destroy() {
    this.unbind();
    this.doc.destroy();
  }
}
