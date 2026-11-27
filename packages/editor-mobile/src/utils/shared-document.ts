import type { Editor } from "@notesnook/editor";
import { DOMParser } from "@tiptap/pm/model";
import { Buffer } from "buffer";
import {
  prosemirrorToYXmlFragment,
  ySyncPlugin,
  ySyncPluginKey
} from "y-prosemirror";
import * as Y from "yjs";

export type SharedDocumentState = {
  key: string;
  seed: { title: string; html: string };
  updates: string[];
};

const received = Symbol("remote-shared-update");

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
    const initial = new Y.Doc();
    initial.clientID = 0;
    const element = document.createElement("div");
    element.innerHTML = seed.html;
    prosemirrorToYXmlFragment(
      DOMParser.fromSchema(editor.schema).parse(element, {
        preserveWhitespace: true
      }),
      initial.getXmlFragment("body")
    );
    initial.getMap<string>("title").set("value", seed.title);
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(initial), received);
    initial.destroy();
    this.apply(updates);
    this.title.observe(() => onTitleChange(this.title.get("value") || ""));
    onTitleChange(this.title.get("value") || "");
    this.bind(editor);
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== received) onUpdate(Buffer.from(update).toString("base64"));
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
      Y.applyUpdate(
        this.doc,
        Uint8Array.from(Buffer.from(update, "base64")),
        received
      );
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
