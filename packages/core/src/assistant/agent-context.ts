import type { AssistantAction, PlanStep } from "./actions.js";
import {
  estimateJsonTokens,
  estimateTextTokens,
  type ContextBudget
} from "./model-budget.js";

export const MAX_AGENT_STEPS = 18;

export type AgentObservation = {
  action: AssistantAction;
  result: unknown;
};

export type AgentTraceEntry = {
  id: string;
  phase: "thinking" | "tool" | "compacting" | "chunking";
  label: string;
  detail?: string;
  status: "running" | "done";
  timestamp: number;
};

export type AgentProgress = {
  step: number;
  maxSteps: number;
  phase: "thinking" | "tool" | "compacting" | "chunking";
  detail: string;
  plan?: PlanStep[];
  trace?: AgentTraceEntry[];
  chunk?: { current: number; total: number };
};

export type HtmlChunk = {
  index: number;
  total: number;
  html: string;
  estimatedTokens: number;
};

export function describeActionProgress(action: AssistantAction): string {
  switch (action.name) {
    case "search_notes":
      return action.query.trim()
        ? `正在搜索笔记「${action.query.trim().slice(0, 24)}」…`
        : action.offset
        ? `正在翻页查看笔记列表（第 ${action.offset + 1} 篇起）…`
        : "正在检索笔记列表…";
    case "read_note":
      return action.offset && action.offset > 0
        ? `正在续读笔记内容（偏移 ${action.offset.toLocaleString()} 字）…`
        : "正在读取笔记内容…";
    case "list_notebooks":
      return "正在查看笔记本列表…";
    case "list_reminders":
      return "正在查看提醒事项…";
    case "read_settings":
      return "正在读取应用设置…";
    case "create_note":
      return `正在准备新建笔记「${action.title.slice(0, 24)}」…`;
    case "rename_note":
      return "正在准备重命名笔记…";
    case "update_note":
      return "正在准备笔记修改预览…";
    case "save_reminder":
    case "update_reminder":
    case "cancel_reminder":
      return "正在准备提醒变更…";
    case "set_setting":
      return "正在准备设置变更…";
  }
}

export type CompactedAgentInput = {
  inputText: string;
  estimatedTokens: number;
  compacted: boolean;
  needsModelSummary: boolean;
};

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(80, Math.floor((maxChars - 40) / 2));
  return `${text.slice(0, keep)}\n…[已省略 ${
    text.length - keep * 2
  } 字，可按 offset 重读]…\n${text.slice(-keep)}`;
}

function compactObservationResult(
  action: AssistantAction,
  result: unknown,
  maxTextChars: number
): unknown {
  if (!result || typeof result !== "object") return result;
  const record = result as Record<string, unknown>;
  if (action.name === "read_note" && typeof record.text === "string") {
    if (record.text.length <= maxTextChars) return result;
    return {
      ...record,
      text: truncateMiddle(record.text, maxTextChars),
      compacted: true
    };
  }
  if (action.name === "search_notes" && Array.isArray(record.items)) {
    return {
      total: record.total,
      nextOffset: record.nextOffset,
      items: record.items.slice(0, 8),
      ...(record.items.length > 8 ? { compacted: true } : {})
    };
  }
  const serialized = JSON.stringify(result);
  if (serialized && serialized.length > maxTextChars * 2) {
    return {
      summary: serialized.slice(0, maxTextChars),
      compacted: true
    };
  }
  return result;
}

/**
 * Prepare the serialized input payload for one agent step while staying inside
 * the active model's token budget.
 *
 * Strategy (inspired by staged context compaction):
 * 1. Keep up to 12 recent conversation turns and all observations verbatim
 *    when under `compactionTrigger`.
 * 2. When over `compactionTrigger`, compact older observations (keeping the
 *    most recent 2 observations intact) and gently bound older history turns.
 * 3. When still over `hardLimit`, compact earlier history turns and tighten
 *    observation excerpts, signaling `needsModelSummary` so the caller can run
 *    an automatic rolling summary if desired.
 */
export function buildAgentStepInput(params: {
  instructions: string;
  history: ReadonlyArray<{ role: string; text: string }>;
  observations: ReadonlyArray<AgentObservation>;
  plan?: ReadonlyArray<PlanStep>;
  rollingSummary?: string;
  formatError?: string;
  now: string;
  timezone?: string;
  budget: ContextBudget;
}): CompactedAgentInput {
  const instructionTokens = estimateTextTokens(params.instructions);
  const recentHistory = params.history.slice(-12);

  const serialize = (
    history: ReadonlyArray<{ role: string; text: string }>,
    observations: ReadonlyArray<AgentObservation>,
    summary?: string
  ) => {
    const payload: Record<string, unknown> = {
      history,
      now: params.now,
      ...(params.timezone ? { timezone: params.timezone } : {}),
      ...(params.plan?.length ? { plan: params.plan } : {}),
      ...(summary ? { contextSummary: summary } : {}),
      ...(params.formatError ? { formatError: params.formatError } : {}),
      observations
    };
    const inputText = JSON.stringify(payload);
    const estimatedTokens = instructionTokens + estimateTextTokens(inputText);
    return { inputText, estimatedTokens };
  };

  const initial = serialize(
    recentHistory,
    params.observations,
    params.rollingSummary
  );
  if (initial.estimatedTokens <= params.budget.compactionTrigger) {
    return {
      ...initial,
      compacted: false,
      needsModelSummary: false
    };
  }

  // Stage 1: Compact older observations (keep latest 2 intact) & bound old history messages.
  const keepRecentObs = Math.min(2, params.observations.length);
  const splitObs = params.observations.length - keepRecentObs;
  const stage1History = recentHistory.map((message, index, all) =>
    index === all.length - 1 || message.text.length <= 1200
      ? message
      : { ...message, text: truncateMiddle(message.text, 1200) }
  );
  const stage1Obs = params.observations.map((obs, index) =>
    index < splitObs
      ? {
          action: obs.action,
          result: compactObservationResult(obs.action, obs.result, 600)
        }
      : obs
  );
  const stage1 = serialize(stage1History, stage1Obs, params.rollingSummary);
  if (stage1.estimatedTokens <= params.budget.hardLimit) {
    return {
      ...stage1,
      compacted: true,
      needsModelSummary: false
    };
  }

  // Stage 2: Keep only the last 4 turns (current turn intact) and tighten all observations.
  const tailHistory = stage1History.slice(-4).map((message, index, all) =>
    index === all.length - 1 || message.text.length <= 600
      ? message
      : { ...message, text: truncateMiddle(message.text, 600) }
  );
  const recentLimit = Math.max(
    1_500,
    Math.min(6_000, Math.floor(params.budget.hardLimit * 0.4))
  );
  const stage2Obs = params.observations.map((obs, index) =>
    index < params.observations.length - 1
      ? {
          action: obs.action,
          result: compactObservationResult(obs.action, obs.result, 240)
        }
      : {
          action: obs.action,
          result: compactObservationResult(obs.action, obs.result, recentLimit)
        }
  );
  const stage2 = serialize(tailHistory, stage2Obs, params.rollingSummary);
  if (stage2.estimatedTokens <= params.budget.hardLimit) {
    return {
      ...stage2,
      compacted: true,
      needsModelSummary: true
    };
  }

  // Stage 3: Emergency fit — keep only the current user message and compact the last 3 observations.
  const lastUserOnly = recentHistory.slice(-1);
  const lastObs = params.observations.slice(-3).map((obs) => ({
    action: obs.action,
    result: compactObservationResult(obs.action, obs.result, 1_000)
  }));
  const stage3 = serialize(
    lastUserOnly,
    lastObs,
    params.rollingSummary ? params.rollingSummary.slice(0, 2000) : undefined
  );
  return {
    ...stage3,
    compacted: true,
    needsModelSummary: true
  };
}

/**
 * Build a concise prompt to ask the model (preferably light model) to produce
 * a rolling summary of earlier observations when a complex multi-step task
 * grows past the active model's safe budget.
 */
export function buildRollingSummaryPrompt(
  observations: ReadonlyArray<AgentObservation>,
  previousSummary?: string,
  plan?: ReadonlyArray<PlanStep>
): { instructions: string; input: string } {
  const instructions =
    "Summarize the agent's prior tool observations concisely in the user's language. " +
    "Preserve exact note IDs, note titles, read offsets/nextOffsets, key facts, and remaining work aligned with the current plan. " +
    "Return plain text only (max 800 characters).";
  const compactItems = observations.map((obs) => ({
    action: obs.action,
    result: compactObservationResult(obs.action, obs.result, 800)
  }));
  return {
    instructions,
    input: JSON.stringify({
      ...(plan?.length ? { plan } : {}),
      ...(previousSummary ? { previousSummary } : {}),
      observations: compactItems
    })
  };
}

/**
 * Detect whether the model is repeating the exact same read-only action
 * consecutively, which indicates a loop.
 */
export function isRepeatedReadAction(
  observations: ReadonlyArray<AgentObservation>,
  action: AssistantAction
): boolean {
  const last = observations[observations.length - 1];
  if (!last) return false;
  return JSON.stringify(last.action) === JSON.stringify(action);
}

/**
 * Prepare input for the Note Editor AI (`generateNoteReply`), bounding
 * conversation history first so long notes fit inside the model's context
 * window instead of failing immediately.
 */
export function buildNoteAssistantInput(params: {
  instructions: string;
  content: string;
  messages: ReadonlyArray<{ role: string; text: string }>;
  budget: ContextBudget;
}): {
  inputText: string;
  estimatedTokens: number;
  contentTruncated: boolean;
} {
  const instructionTokens = estimateTextTokens(params.instructions);
  const make = (
    content: string,
    messages: ReadonlyArray<{ role: string; text: string }>
  ) => {
    const inputText = JSON.stringify({ content, messages });
    return {
      inputText,
      estimatedTokens: instructionTokens + estimateTextTokens(inputText)
    };
  };

  const full = make(params.content, params.messages);
  if (full.estimatedTokens <= params.budget.hardLimit) {
    return { ...full, contentTruncated: false };
  }

  // First trim older conversation messages while keeping the latest user request intact.
  const trimmedMessages = params.messages.slice(-4).map((msg, idx, all) =>
    idx === all.length - 1 || msg.text.length <= 800
      ? msg
      : { ...msg, text: truncateMiddle(msg.text, 800) }
  );
  const withTrimmedHistory = make(params.content, trimmedMessages);
  if (withTrimmedHistory.estimatedTokens <= params.budget.hardLimit) {
    return { ...withTrimmedHistory, contentTruncated: false };
  }

  // Keep only the latest user request.
  const latestOnly = params.messages.slice(-1);
  const withLatestOnly = make(params.content, latestOnly);
  if (withLatestOnly.estimatedTokens <= params.budget.hardLimit) {
    return { ...withLatestOnly, contentTruncated: false };
  }

  // Even the single note + latest instruction exceeds the model's safe budget.
  const overheadTokens =
    instructionTokens + estimateJsonTokens({ content: "", messages: latestOnly });
  const remainingTokens = Math.max(512, params.budget.hardLimit - overheadTokens);
  // Conservative char budget for CJK-heavy HTML.
  const maxContentChars = Math.max(1_000, Math.floor(remainingTokens * 1.1));
  const truncatedContent = truncateMiddle(params.content, maxContentChars);
  const final = make(truncatedContent, latestOnly);
  return { ...final, contentTruncated: true };
}

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr"
]);

/**
 * Extract top-level HTML nodes/blocks without breaking nested tags (lists,
 * tables, blockquotes, code blocks, etc.).
 */
export function extractTopLevelHtmlBlocks(html: string): string[] {
  const blocks: string[] = [];
  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*?)?\/?>/g;
  let depth = 0;
  let blockStart = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(html)) !== null) {
    const raw = match[0];
    const tag = match[1].toLowerCase();
    const isClosing = raw.startsWith("</");
    const isSelfClosing = raw.endsWith("/>") || VOID_HTML_TAGS.has(tag);

    if (depth === 0 && match.index > blockStart) {
      const leading = html.slice(blockStart, match.index);
      if (leading.trim()) blocks.push(leading);
      blockStart = match.index;
    }

    if (isClosing) {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        const end = match.index + raw.length;
        const segment = html.slice(blockStart, end);
        if (segment.trim()) blocks.push(segment);
        blockStart = end;
      }
    } else if (isSelfClosing) {
      if (depth === 0) {
        const end = match.index + raw.length;
        const segment = html.slice(blockStart, end);
        if (segment.trim()) blocks.push(segment);
        blockStart = end;
      }
    } else {
      depth += 1;
    }
  }

  if (blockStart < html.length) {
    const trailing = html.slice(blockStart);
    if (trailing.trim()) blocks.push(trailing);
  }

  return blocks.length ? blocks : html ? [html] : [];
}

/**
 * Split a long HTML note into semantically intact chunks (preferring heading
 * boundaries) so each chunk fits comfortably within the model's output budget.
 */
export function splitHtmlIntoChunks(
  html: string,
  maxChunkTokens: number
): HtmlChunk[] {
  const limit = Math.max(800, Math.floor(maxChunkTokens));
  const blocks = extractTopLevelHtmlBlocks(html);
  const rawChunks: { html: string; estimatedTokens: number }[] = [];
  let currentBlocks: string[] = [];
  let currentTokens = 0;

  for (const block of blocks) {
    const blockTokens = Math.max(1, estimateTextTokens(block));
    const isHeading = /^<h[1-3]\b/i.test(block.trim());
    const shouldBreakAtHeading =
      isHeading && currentBlocks.length > 0 && currentTokens >= limit * 0.5;
    const wouldExceed =
      currentBlocks.length > 0 && currentTokens + blockTokens > limit;

    if (shouldBreakAtHeading || wouldExceed) {
      rawChunks.push({
        html: currentBlocks.join(""),
        estimatedTokens: currentTokens
      });
      currentBlocks = [];
      currentTokens = 0;
    }
    currentBlocks.push(block);
    currentTokens += blockTokens;
  }

  if (currentBlocks.length > 0) {
    rawChunks.push({
      html: currentBlocks.join(""),
      estimatedTokens: currentTokens
    });
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, index) => ({
    index,
    total,
    html: chunk.html,
    estimatedTokens: chunk.estimatedTokens
  }));
}

/**
 * Compute whether a note HTML is large enough to benefit from chunked
 * plan-and-execute processing (preventing output truncation & slow single calls).
 */
export function planNoteHtmlChunks(
  html: string,
  budget: ContextBudget
): HtmlChunk[] {
  const safeChunkTokens = Math.max(
    1_200,
    Math.min(4_500, Math.floor(budget.maxOutput * 0.5), Math.floor(budget.hardLimit * 0.45))
  );
  const totalTokens = estimateTextTokens(html);
  if (totalTokens <= safeChunkTokens) {
    return [{ index: 0, total: 1, html, estimatedTokens: totalTokens }];
  }
  return splitHtmlIntoChunks(html, safeChunkTokens);
}

