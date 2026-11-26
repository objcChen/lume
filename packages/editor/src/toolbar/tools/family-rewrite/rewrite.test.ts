import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  applyRewrite,
  captureSelection,
  requestRewrite,
  modelURL
} from "./rewrite.js";

const original = "Keep private. Rewrite these words. Also private.";
let editor: Editor;
function selection() {
  editor = new Editor({
    extensions: [StarterKit],
    content: "<p>" + original + "</p>"
  });
  const start = original.indexOf("Rewrite") + 1;
  editor.commands.setTextSelection({
    from: start,
    to: start + "Rewrite these words".length
  });
  return captureSelection(editor)!;
}
afterEach(() => {
  editor?.destroy();
  vi.unstubAllGlobals();
});

describe("family rewrite", () => {
  it("collects only selected plain text and waits for explicit application", async () => {
    const snapshot = selection();
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "<b>Rewritten</b>" } }]
          })
        )
    );
    vi.stubGlobal("fetch", fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    const text = await requestRewrite(
      modelURL("http://127.0.0.1:11434/v1"),
      "family-test",
      snapshot.text,
      new AbortController().signal
    );
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, options] = fetcher.mock.calls[0] as unknown as [
      URL,
      RequestInit
    ];
    expect(String(url)).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(options.credentials).toBe("omit");
    expect(options.redirect).toBe("error");
    const body = JSON.parse(options.body as string);
    expect(body.messages[1]).toEqual({
      role: "user",
      content: "Rewrite these words"
    });
    expect(JSON.stringify(body)).not.toContain("private");
    expect(editor.getText()).toBe(original);
    expect(applyRewrite(snapshot, text)).toBe(true);
    expect(editor.getText()).toBe(
      "Keep private. <b>Rewritten</b>. Also private."
    );
    expect(editor.getHTML()).toContain("&lt;b&gt;");
    editor.commands.undo();
    expect(editor.getText()).toBe(original);
  });
  it("leaves canceled and failed requests untouched", async () => {
    const s = selection();
    const url = modelURL("https://model.home.arpa/v1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 }))
    );
    await expect(
      requestRewrite(url, "local", s.text, new AbortController().signal)
    ).rejects.toThrow();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("Aborted", "AbortError");
      })
    );
    const abort = new AbortController();
    abort.abort();
    await expect(
      requestRewrite(url, "local", s.text, abort.signal)
    ).rejects.toThrow();
    expect(editor.getText()).toBe(original);
  });
  it("rejects a stale selection after another edit", () => {
    const s = selection();
    editor.commands.insertContentAt(1, "Changed: ");
    expect(applyRewrite(s, "Replacement")).toBe(false);
    expect(editor.getText()).toBe("Changed: " + original);
  });
  it("does not flatten nontext content or rewrite readonly notes", () => {
    selection();
    editor.commands.setContent("<p>one</p><p>two</p>");
    editor.commands.selectAll();
    expect(captureSelection(editor)).toBeUndefined();
    editor.commands.setTextSelection({ from: 1, to: 3 });
    editor.setEditable(false);
    expect(captureSelection(editor)).toBeUndefined();
  });
  it("requires an explicit model base URL without credentials or query tokens", () => {
    for (const value of [
      "",
      "http://example.org/v1",
      "https://u:p@host/v1",
      "https://host/v1?token=x",
      "ftp://host/v1"
    ]) {
      expect(() => modelURL(value)).toThrow();
    }
  });
});
