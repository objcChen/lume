import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TagSuggestions, parseSuggestions } from "./tag-suggestions.js";

describe("label proposals", () => {
  let root: Root;
  let editor: Editor;
  let scope: string | undefined;
  let attach: ReturnType<typeof vi.fn>;
  const text = "Only the current note body.";
  const render = async () => {
    const div = document.createElement("div");
    document.body.append(div);
    root = createRoot(div);
    await act(async () => root.render(createElement(TagSuggestions, {
      editor, scope: "A:note", access: { inspect: async () => scope, attach: async (key, tag) => attach(key, tag) },
      base: "http://localhost:11434/v1", model: "household", close: () => {}
    })));
  };
  const click = async (label: string) => {
    const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent === label);
    expect(button).toBeTruthy();
    await act(async () => button!.click());
  };
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    editor = new Editor({extensions:[StarterKit],content:"<p>" + text + "</p>"});
    scope = "A:note";
    attach = vi.fn(async () => true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{message:{content: '["家庭","家庭","清单","<invalid>"]'}}]
    }))));
  });
  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    editor.destroy(); document.body.replaceChildren(); vi.unstubAllGlobals();
  });
  it("transmits the previewed excerpt on consent and applies only the explicitly chosen tag", async () => {
    await render();
    expect(fetch).not.toHaveBeenCalled();
    expect(document.querySelector("pre")?.textContent).toBe(text);
    await click("发送摘录并预览标签");
    const options = vi.mocked(fetch).mock.calls[0][1]!;
    const body = JSON.parse(options.body as string);
    expect(body.messages[1]).toEqual({role:"user", content:text});
    expect(JSON.stringify(body)).not.toContain("A:note");
    expect(attach).not.toHaveBeenCalled();
    await click("添加标签 · 清单");
    expect(attach).toHaveBeenCalledTimes(1); expect(attach).toHaveBeenCalledWith("A:note", "清单");
    expect(editor.getText()).toBe(text);
  });
  it("refuses to send on revoked access and refuses to apply across an account change", async () => {
    await render(); scope = undefined;
    await click("发送摘录并预览标签");
    expect(fetch).not.toHaveBeenCalled();
    scope = "A:note"; await click("发送摘录并预览标签");
    scope = "B:note"; await click("添加标签 · 家庭");
    expect(attach).not.toHaveBeenCalled();
  });
  it("rejects invalid model output and enforces label count", () => {
    expect(() => parseSuggestions('{"tag":"x"}')).toThrow();
    expect(() => parseSuggestions('["<img>", "\\u0000"]')).toThrow();
    expect(parseSuggestions('["a","b","c","d","e","f"]')).toEqual(["a","b","c","d","e"]);
  });
});
