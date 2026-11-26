import type { Editor } from "@tiptap/core";
import { Mark } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";

export function captureSelection(editor: Editor) {
  if (editor.isDestroyed || !editor.isEditable) return;
  const { doc, selection } = editor.state;
  const { from, to, $from, $to } = selection;
  if (
    !(selection instanceof TextSelection) ||
    selection.empty ||
    !$from.sameParent($to) ||
    !$from.parent.isTextblock ||
    to - from > 8000
  )
    return;

  const content = doc.slice(from, to).content;
  const first = content.firstChild;
  if (!first?.isText) return;
  let plain = true;
  content.forEach((node) => {
    if (!node.isText || !Mark.sameSet(first.marks, node.marks)) plain = false;
  });
  const text = doc.textBetween(from, to);
  if (plain && text.trim())
    return { editor, doc, from, to, text, marks: first.marks };
}

export type RewriteSelection = NonNullable<ReturnType<typeof captureSelection>>;

export function isCurrent({ editor, doc }: RewriteSelection) {
  return !editor.isDestroyed && editor.isEditable && editor.state.doc === doc;
}

export function applyRewrite(selection: RewriteSelection, text: string) {
  if (!isCurrent(selection) || !text.trim()) return false;
  const { editor, from, to, marks } = selection;
  const { state, view } = editor;
  const lines = text.split(/\r\n|\r|\n/);
  const hardBreak = state.schema.nodes.hardBreak;
  if (
    lines.length > 1 &&
    (!hardBreak ||
      !state.doc.resolve(from).parent.type.contentMatch.matchType(hardBreak))
  )
    return false;
  const nodes = lines.flatMap((line, index) => [
    ...(index ? [hardBreak.create()] : []),
    ...(line ? [state.schema.text(line, marks)] : [])
  ]);
  view.dispatch(state.tr.replaceWith(from, to, nodes));
  return true;
}

export function modelURL(base: string) {
  const url = new URL(base.trim());
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.replace(/\/$/, "").endsWith("/v1")
  ) {
    throw new Error(
      "请输入以 /v1 结尾的家庭模型 HTTPS 地址。本机测试可使用 HTTP 回环地址。"
    );
  }
  url.pathname = url.pathname.replace(/\/$/, "") + "/chat/completions";
  return url;
}

export async function requestRewrite(
  url: URL,
  model: string,
  text: string,
  signal: AbortSignal
) {
  return requestModelText(url, model, text, signal,
    "Rewrite the user's selected passage clearly and concisely. Preserve its language, facts and meaning. Return only the rewritten passage as plain text.", 2048);
}

export async function requestModelText(url: URL, model: string, text: string, signal: AbortSignal,
  instruction: string, maxTokens: number) {
  if (!model.trim()) throw new Error("请输入自托管模型的名称。");
  const response = await fetch(url.toString(), {
    method: "POST",
    signal,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: model.trim(),
      stream: false,
      max_tokens: maxTokens,
      messages: [
        {
          role: "system",
          content: instruction
        },
        { role: "user", content: text }
      ]
    })
  });
  if (!response.ok)
    throw new Error("模型请求失败（HTTP " + response.status + "）。");
  const result = (await response.json())?.choices?.[0]?.message?.content;
  if (typeof result !== "string" || !result.trim() || result.length > 16000)
    throw new Error("模型没有返回可用的文本。");
  return result.trim();
}
