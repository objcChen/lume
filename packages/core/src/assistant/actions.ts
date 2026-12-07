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
  } & (N extends "search_notes"
      ? { offset?: number }
      : N extends "read_note"
      ? { offset?: number; limit?: number }
      : {});
}[keyof Fields];

export const assistantSchema = JSON.stringify({
  ...fields,
  search_notes: {
    ...fields.search_notes,
    offset: "optional nonnegative integer"
  },
  read_note: {
    ...fields.read_note,
    offset: "optional nonnegative integer character offset",
    limit: "optional positive integer character count"
  }
});

export type PlanStepStatus = "pending" | "in_progress" | "completed" | "skipped";
export type PlanStep = {
  title: string;
  status: PlanStepStatus;
};

const VALID_PLAN_STATUSES = new Set<PlanStepStatus>([
  "pending",
  "in_progress",
  "completed",
  "skipped"
]);

export const planInstructions =
  "For complex requests requiring 3+ steps (e.g. searching and reading multiple notes, reading a long note in chunks, or gathering details before creating/updating), include an optional \"plan\" array in your JSON reply: [{\"title\":\"concise step\",\"status\":\"pending|in_progress|completed|skipped\"}]. Update it as you progress so the user can see live status. Omit \"plan\" for simple 1-2 step requests.";

export const noteSearchInstructions =
  "For questions about which notes exist or how many, call search_notes in this turn. " +
  "Use an empty query for all accessible notes. Report total as the count. " +
  "items is a page, and nextOffset is the next page to request. Never infer a total from page length. " +
  "For long notes, read_note returns offset, totalLength, and nextOffset; pass offset to continue reading subsequent sections.";

export function readNoteChunk(
  text: string,
  offset = 0,
  limit?: number,
  defaultChunkChars = 12_000
) {
  const safeOffset = Math.min(Math.max(0, offset), text.length);
  const chunkSize = Math.min(
    Math.max(1_000, limit ?? defaultChunkChars),
    Math.max(defaultChunkChars, 24_000)
  );
  const slice = text.slice(safeOffset, safeOffset + chunkSize);
  const end = safeOffset + slice.length;
  return {
    text: slice,
    offset: safeOffset,
    length: slice.length,
    totalLength: text.length,
    nextOffset: end < text.length ? end : null,
    truncated: safeOffset > 0 || end < text.length
  };
}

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

function parsePlan(rawPlan: unknown): PlanStep[] | undefined {
  if (rawPlan == null) return undefined;
  if (!Array.isArray(rawPlan) || rawPlan.length === 0) return undefined;
  const steps: PlanStep[] = [];
  for (const item of rawPlan.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const title =
      typeof record.title === "string" ? record.title.trim().slice(0, 120) : "";
    const status = record.status as PlanStepStatus;
    if (!title || !VALID_PLAN_STATUSES.has(status)) continue;
    steps.push({ title, status });
  }
  return steps.length ? steps : undefined;
}

function extractJsonObject(raw: string): unknown {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]+?)\s*```/i);
  const candidates = [
    ...(fenced ? [fenced[1].trim()] : []),
    cleaned
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Try next strategy.
    }
  }
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  }
  throw new Error("模型回复格式不正确。");
}

export function parseReply(raw: string): {
  reply: string;
  action?: AssistantAction;
  plan?: PlanStep[];
} {
  let value: any;
  try {
    value = extractJsonObject(raw);
  } catch {
    throw new Error("模型回复格式不正确。");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("模型回复格式不正确。");
  const plan = parsePlan(value.plan);
  const rawAction = value.action;
  let reply: string;
  if (typeof value.reply === "string") {
    reply = value.reply;
  } else if (value.reply == null && rawAction != null) {
    // Models frequently omit `reply` (or send null) during intermediate tool-call turns.
    reply = "";
  } else if (typeof value.message === "string") {
    reply = value.message;
  } else if (typeof value.response === "string") {
    reply = value.response;
  } else {
    throw new Error("模型回复格式不正确。");
  }
  if (rawAction == null)
    return plan ? { reply, plan } : { reply };
  if (typeof rawAction !== "object" || Array.isArray(rawAction))
    throw new Error("模型操作参数不正确。");
  const action: Record<string, any> = { ...rawAction };
  if (
    (action.name === "search_notes" || action.name === "read_note") &&
    action.offset == null
  ) {
    delete action.offset;
  }
  if (action.name === "read_note" && action.limit == null) {
    delete action.limit;
  }
  if (!Object.prototype.hasOwnProperty.call(fields, action.name))
    throw new Error("模型请求了不可用的操作。");
  const schema = fields[action.name as keyof Fields];
  const hasOffset =
    (action.name === "search_notes" || action.name === "read_note") &&
    "offset" in action;
  const hasLimit = action.name === "read_note" && "limit" in action;
  if (hasOffset && (!Number.isSafeInteger(action.offset) || action.offset < 0))
    throw new Error("无效的分页位置。");
  if (
    hasLimit &&
    (!Number.isSafeInteger(action.limit) ||
      action.limit < 1 ||
      action.limit > 100_000)
  )
    throw new Error("无效的读取长度。");
  const optionalCount = (hasOffset ? 1 : 0) + (hasLimit ? 1 : 0);
  if (
    Object.keys(action).length !==
      Object.keys(schema).length + 1 + optionalCount ||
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
  const typedAction = action as AssistantAction;
  return plan
    ? { reply, action: typedAction, plan }
    : { reply, action: typedAction };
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
