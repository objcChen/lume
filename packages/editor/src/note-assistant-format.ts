const tags = new Set([
  "P",
  "BR",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "B",
  "STRONG",
  "I",
  "EM",
  "U",
  "S",
  "DEL",
  "SUB",
  "SUP",
  "MARK",
  "SPAN",
  "BLOCKQUOTE",
  "UL",
  "OL",
  "LI",
  "PRE",
  "CODE",
  "HR",
  "TABLE",
  "TBODY",
  "THEAD",
  "TR",
  "TH",
  "TD"
]);

export function safeAssistantHtml(input: string) {
  const parsed = document.createElement("template");
  parsed.innerHTML = input;
  const result = document.createElement("div");
  function copy(source: Node, target: Node) {
    if (source.nodeType === Node.TEXT_NODE) {
      target.appendChild(document.createTextNode(source.textContent ?? ""));
      return;
    }
    if (!(source instanceof Element)) return;
    const tag = source.tagName;
    if (
      [
        "SCRIPT",
        "STYLE",
        "TEMPLATE",
        "SVG",
        "MATH",
        "IFRAME",
        "OBJECT"
      ].includes(tag)
    )
      return;
    if (!tags.has(tag)) {
      source.childNodes.forEach((node) => copy(node, target));
      return;
    }
    const element = document.createElement(tag);
    const styles = source.getAttribute("style")?.split(";") ?? [];
    for (const rule of styles) {
      const [name, value] = rule
        .toLowerCase()
        .split(":")
        .map((part) => part.trim());
      if (
        name === "text-align" &&
        /^(P|H[1-6])$/.test(tag) &&
        /^(left|center|right|justify)$/.test(value)
      )
        element.style.textAlign = value;
      if (
        (tag === "SPAN" || tag === "MARK") &&
        /^(color|background-color)$/.test(name) &&
        /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/.test(value)
      )
        element.style.setProperty(name, value);
    }
    source.childNodes.forEach((node) => copy(node, element));
    target.appendChild(element);
  }
  parsed.content.childNodes.forEach((node) => copy(node, result));
  return result.innerHTML;
}

export function parseNoteAssistantReply(text: string) {
  const value = JSON.parse(
    text.trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, "$1")
  );
  if (
    typeof value?.reply !== "string" ||
    (value.html != null && typeof value.html !== "string")
  )
    throw new Error("模型回复格式不正确。");
  const html = value.html == null ? undefined : safeAssistantHtml(value.html);
  if (value.html?.trim() && !html?.trim())
    throw new Error("模型没有返回可应用的编辑内容。");
  return { reply: value.reply, html };
}
