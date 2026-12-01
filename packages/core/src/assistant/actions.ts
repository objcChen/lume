const fields = {
  search_notes: { query: "string" },
  read_note: { id: "string" },
  list_notebooks: {},
  list_reminders: {},
  read_settings: {},
  create_note: { notebookId: "string", title: "string", text: "string" },
  rename_note: { id: "string", title: "string" },
  update_note: { id: "string", text: "string", mode: "string" },
  save_reminder: { title: "string", date: "string" },
  update_reminder: { id: "string", title: "string", date: "string" },
  cancel_reminder: { id: "string" },
  set_setting: { key: "string", value: "boolean" }
} as const;

export const writableSettings = [
  "keepScreenOn",
  "doubleSpacedLines",
  "markdownShortcuts"
] as const;
type FieldTypes = { string: string; boolean: boolean };
type Fields = typeof fields;
export type AssistantAction = {
  [N in keyof Fields]: { name: N } & {
    [K in keyof Fields[N]]: FieldTypes[Fields[N][K] & keyof FieldTypes];
  } & (N extends "search_notes" ? { offset?: number } : {});
}[keyof Fields];

export const assistantSchema = JSON.stringify({
  ...fields,
  search_notes: {
    ...fields.search_notes,
    offset: "optional nonnegative integer"
  }
});

export const noteSearchInstructions =
  "For questions about which notes exist or how many, call search_notes in this turn. " +
  "Use an empty query for all accessible notes. Report total as the count. " +
  "items is a page, and nextOffset is the next page to request. Never infer a total from page length.";

export function noteSearchPage<T>(notes: T[], offset = 0) {
  const items = notes.slice(offset, offset + 8);
  const end = offset + items.length;
  return {
    total: notes.length,
    items,
    nextOffset: end < notes.length ? end : null
  };
}

// Handle explicit inventory requests locally, including a follow-up to the list/search choice.
export function requestedNoteList(
  messages: ReadonlyArray<{ role: string; text: string }>
) {
  const last = messages[messages.length - 1];
  if (last?.role !== "user") return;
  const text = last.text.trim().replace(/[？?。！!]+$/, "");
  if (/^(?:我(?:一共|总共)?有多少(?:篇|条|个)?笔记|笔记总数)$/.test(text))
    return { offset: 0, countOnly: true };
  if (
    /^(?:我(?:都)?有哪些笔记|(?:列出|查看|显示|列一下)(?:我的)?(?:所有|全部)?笔记|(?:我的)?(?:全部|所有)笔记)$/.test(
      text
    )
  )
    return { offset: 0, countOnly: false };
  const previous = messages[messages.length - 2];
  if (previous?.role !== "assistant") return;
  if (
    /^(?:全部|所有|都列出来)$/.test(text) &&
    /(?:全部|所有)笔记/.test(previous.text)
  )
    return { offset: 0, countOnly: false };
  const page = /^当前列出第 (\d+)–(\d+) 篇。回复「下一页」继续。$/m.exec(
    previous.text
  );
  if (page && /^(?:下一页|继续列出)$/.test(text))
    return { offset: Number(page[2]), countOnly: false };
}

export function formatNoteList(
  notes: { title: string }[],
  request: { offset: number; countOnly: boolean }
) {
  const total = notes.length;
  const header = `当前可访问的笔记共 ${total} 篇（含归档）。`;
  if (!total || request.countOnly) return header;
  const start = Math.min(request.offset, total);
  const items = notes.slice(start, start + 40);
  const lines = items.map(
    ({ title }, index) =>
      `${start + index + 1}. ${
        title.replace(/\s+/g, " ").trim().slice(0, 140) || "无标题"
      }`
  );
  const end = start + items.length;
  if (end < total)
    lines.push(`当前列出第 ${start + 1}–${end} 篇。回复「下一页」继续。`);
  return [header, ...lines].join("\n");
}

export function parseReply(raw: string): {
  reply: string;
  action?: AssistantAction;
} {
  const value = JSON.parse(
    raw.trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, "$1")
  );
  if (typeof value?.reply !== "string") throw new Error("模型回复格式不正确。");
  const action = value.action;
  if (action == null) return { reply: value.reply };
  if (!Object.prototype.hasOwnProperty.call(fields, action.name))
    throw new Error("模型请求了不可用的操作。");
  const schema = fields[action.name as keyof Fields];
  const paged = action.name === "search_notes" && "offset" in action;
  if (paged && (!Number.isSafeInteger(action.offset) || action.offset < 0))
    throw new Error("无效的笔记分页位置。");
  if (
    Object.keys(action).length !==
      Object.keys(schema).length + (paged ? 2 : 1) ||
    Object.entries(schema).some(([key, type]) => typeof action[key] !== type)
  )
    throw new Error("模型操作参数不正确。");
  for (const [key, entry] of Object.entries(action)) {
    if (typeof entry !== "string" || key === "query" || key === "text")
      continue;
    if (!entry.trim() || entry.length > 300)
      throw new Error("模型操作参数无效。");
  }
  if (action.name === "set_setting" && !writableSettings.includes(action.key))
    throw new Error("该设置无法通过 AI 修改。");
  if (
    action.name === "update_note" &&
    !["append", "replace"].includes(action.mode)
  )
    throw new Error("模型未指定有效的正文编辑方式。");
  if (
    "date" in action &&
    (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)$/.test(
      action.date
    ) ||
      !Number.isFinite(Date.parse(action.date)))
  )
    throw new Error("提醒时间需要包含完整日期、时间和时区。");
  return { reply: value.reply, action };
}

export function matchTerms(text: string, query: string) {
  const searchable = text.toLowerCase();
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => searchable.includes(term));
}

export function plainTextHtml(text: string) {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return escaped
    .split(/\r?\n/)
    .map((line) => `<p>${line || "<br>"}</p>`)
    .join("");
}

export function isPlainNoteHtml(html: string) {
  // Reject unrecognized markup, including attributes on otherwise plain blocks.
  return !html.replace(/<\/?p>|<br\s*\/?>/gi, "").includes("<");
}
