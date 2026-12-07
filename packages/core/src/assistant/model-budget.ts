import type { Effort } from "./model-protocol.js";

export const DEFAULT_MODEL_CONTEXT = 128_000;
export const DEFAULT_MODEL_OUTPUT = 8_192;
export const MIN_MODEL_CONTEXT = 4_096;
export const MAX_MODEL_CONTEXT = 2_000_000;
export const MIN_MODEL_OUTPUT = 256;
export const MAX_MODEL_OUTPUT = 128_000;
/**
 * Legacy versions stored an 8,000-character input cap in `RoleSettings.context`.
 * Any persisted value at or below this threshold is upgraded to the model's
 * real token window on load.
 */
export const LEGACY_CHAR_CONTEXT_THRESHOLD = 8_000;

export type ModelMetadata = {
  context?: number;
  maxOutput?: number;
};

export type ModelLimits = {
  context: number;
  output: number;
};

export type ContextBudget = {
  contextWindow: number;
  maxOutput: number;
  requestHeadroom: number;
  hardLimit: number;
  compactionTrigger: number;
  noteChunkChars: number;
};

const MODEL_FAMILY_LIMITS: ReadonlyArray<[RegExp, ModelLimits]> = [
  // Google Gemini
  [/gemini[-_/\s]?3/i, { context: 1_048_576, output: 65_536 }],
  [/gemini[-_/\s]?2\.5/i, { context: 1_048_576, output: 65_536 }],
  [/gemini[-_/\s]?(?:2\.0|1\.5)/i, { context: 1_048_576, output: 8_192 }],
  [/gemini/i, { context: 128_000, output: 8_192 }],
  // Anthropic Claude
  [/claude[-_/\s]?(?:sonnet|haiku)[-_/\s]?4/i, { context: 200_000, output: 64_000 }],
  [/claude[-_/\s]?opus[-_/\s]?4/i, { context: 200_000, output: 32_000 }],
  [/claude[-_/\s]?4/i, { context: 200_000, output: 32_000 }],
  [/claude[-_/\s]?3[.-]7/i, { context: 200_000, output: 64_000 }],
  [/claude[-_/\s]?3/i, { context: 200_000, output: 8_192 }],
  // OpenAI GPT & reasoning models
  [/gpt[-_/\s]?6|codex\/gpt/i, { context: 256_000, output: 32_768 }],
  [/gpt[-_/\s]?5/i, { context: 256_000, output: 32_768 }],
  [/gpt[-_/\s]?4\.1/i, { context: 1_047_576, output: 32_768 }],
  [/gpt[-_/\s]?4o/i, { context: 128_000, output: 16_384 }],
  [/\bo[134](?:[-_/\s]|$)/i, { context: 200_000, output: 32_768 }],
  [/gpt[-_/\s]?4[-_/\s]?turbo/i, { context: 128_000, output: 4_096 }],
  [/gpt[-_/\s]?4/i, { context: 128_000, output: 8_192 }],
  // DeepSeek
  [/deepseek[-_/\s]?v4/i, { context: 1_000_000, output: 32_768 }],
  [/deepseek[-_/\s]?(?:r1|reasoner)/i, { context: 128_000, output: 16_384 }],
  [/deepseek/i, { context: 128_000, output: 8_192 }],
  // Qwen / Alibaba
  [/qwen[-_/\s]?3|qwq/i, { context: 131_072, output: 16_384 }],
  [/qwen/i, { context: 131_072, output: 8_192 }],
  // Moonshot / Kimi, Zhipu GLM, MiniMax, Doubao
  [/kimi|moonshot/i, { context: 128_000, output: 8_192 }],
  [/glm[-_/\s]?[45]/i, { context: 128_000, output: 8_192 }],
  [/minimax/i, { context: 200_000, output: 16_384 }],
  [/doubao/i, { context: 128_000, output: 8_192 }],
  // Meta Llama / Mistral / Grok
  [/grok[-_/\s]?[34]/i, { context: 131_072, output: 16_384 }],
  [/llama[-_/\s]?(?:4|3\.[123])/i, { context: 131_072, output: 8_192 }],
  [/mistral|mixtral/i, { context: 128_000, output: 8_192 }]
];

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Infer context window and recommended output cap (in tokens) from provider
 * metadata first, falling back to model family defaults.
 */
export function inferModelLimits(
  modelId: string,
  metadata?: ModelMetadata
): ModelLimits {
  const matched = MODEL_FAMILY_LIMITS.find(([pattern]) =>
    pattern.test(modelId)
  )?.[1];
  const rawContext =
    positiveInt(metadata?.context) ?? matched?.context ?? DEFAULT_MODEL_CONTEXT;
  const context = clamp(rawContext, MIN_MODEL_CONTEXT, MAX_MODEL_CONTEXT);
  const rawOutput =
    positiveInt(metadata?.maxOutput) ?? matched?.output ?? DEFAULT_MODEL_OUTPUT;
  const maxAllowedOutput = Math.min(
    MAX_MODEL_OUTPUT,
    Math.max(MIN_MODEL_OUTPUT, Math.floor(context * 0.5))
  );
  const output = clamp(rawOutput, MIN_MODEL_OUTPUT, maxAllowedOutput);
  return { context, output };
}

/**
 * Resolve effective token limits for a configured role, transparently upgrading
 * legacy character-based values (<= 8,000) to the selected model's token window.
 */
export function resolveRoleLimits(
  savedContext: number | undefined,
  savedOutput: number | undefined,
  modelId: string,
  metadata?: ModelMetadata
): ModelLimits {
  const inferred = inferModelLimits(modelId, metadata);
  const hasValidModernContext =
    typeof savedContext === "number" &&
    Number.isFinite(savedContext) &&
    savedContext > LEGACY_CHAR_CONTEXT_THRESHOLD;
  const context = hasValidModernContext
    ? clamp(savedContext, MIN_MODEL_CONTEXT, MAX_MODEL_CONTEXT)
    : inferred.context;
  const maxAllowedOutput = Math.min(
    MAX_MODEL_OUTPUT,
    Math.max(MIN_MODEL_OUTPUT, Math.floor(context * 0.5))
  );
  const output =
    typeof savedOutput === "number" &&
    Number.isFinite(savedOutput) &&
    savedOutput >= MIN_MODEL_OUTPUT
      ? clamp(savedOutput, MIN_MODEL_OUTPUT, maxAllowedOutput)
      : inferred.output;
  return { context, output };
}

/**
 * Count CJK ideographs, kana, hangul, and full-width punctuation, which
 * typically tokenize at ~1 token per character rather than 0.25.
 */
export function countCjkChars(text: string): number {
  let count = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x3130 && code <= 0x318f) ||
      (code >= 0x31f0 && code <= 0x31ff) ||
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x20000 && code <= 0x2ebef)
    ) {
      count += 1;
    }
  }
  return count;
}

/** CJK-aware token estimator for prompts, notes, and serialized tool payloads. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const baseline = Math.ceil(text.length / 4);
  const cjk = countCjkChars(text);
  return baseline + Math.ceil(cjk * 0.75);
}

export function estimateJsonTokens(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized ? estimateTextTokens(serialized) : 0;
  } catch {
    return 0;
  }
}

/**
 * Derive safe input/compaction/chunking thresholds from the active model's
 * token context window and output budget.
 */
export function computeContextBudget(
  contextWindow: number,
  maxOutput: number
): ContextBudget {
  const safeWindow = clamp(
    contextWindow || DEFAULT_MODEL_CONTEXT,
    MIN_MODEL_CONTEXT,
    MAX_MODEL_CONTEXT
  );
  const safeOutput = clamp(
    maxOutput || DEFAULT_MODEL_OUTPUT,
    MIN_MODEL_OUTPUT,
    Math.min(MAX_MODEL_OUTPUT, Math.floor(safeWindow * 0.5))
  );
  const modelOutputBudget = Math.min(
    safeOutput,
    Math.max(MIN_MODEL_OUTPUT, Math.floor(safeWindow * 0.25))
  );
  const reserveFloor = Math.min(
    8_192,
    Math.max(512, Math.floor(safeWindow * 0.2))
  );
  const requestHeadroom = Math.min(
    safeWindow - 512,
    Math.max(reserveFloor, modelOutputBudget, Math.ceil(safeWindow * 0.05))
  );
  const hardLimit = Math.max(512, safeWindow - requestHeadroom);
  const compactionTrigger = Math.max(256, Math.floor(hardLimit * 0.85));
  const noteChunkChars = clamp(Math.floor(hardLimit * 0.22), 4_000, 24_000);
  return {
    contextWindow: safeWindow,
    maxOutput: safeOutput,
    requestHeadroom,
    hardLimit,
    compactionTrigger,
    noteChunkChars
  };
}

/**
 * Cap the requested output tokens so `estimatedInput + output + safetyMargin`
 * stays inside the model's context window.
 */
export function clampOutputTokens(
  contextWindow: number,
  estimatedInputTokens: number,
  requestedOutputTokens: number
): number {
  const safeWindow = clamp(
    contextWindow || DEFAULT_MODEL_CONTEXT,
    MIN_MODEL_CONTEXT,
    MAX_MODEL_CONTEXT
  );
  const desired = clamp(
    requestedOutputTokens || DEFAULT_MODEL_OUTPUT,
    MIN_MODEL_OUTPUT,
    MAX_MODEL_OUTPUT
  );
  const safetyMargin = Math.max(
    512,
    Math.min(4_096, Math.ceil(safeWindow * 0.02))
  );
  const available = Math.max(
    MIN_MODEL_OUTPUT,
    safeWindow - Math.max(0, Math.ceil(estimatedInputTokens)) - safetyMargin
  );
  return Math.min(desired, available);
}

/**
 * Compute an adaptive request timeout based on task complexity, reasoning
 * effort, and payload size.
 */
export function computeRequestTimeoutMs(options?: {
  effort?: Effort;
  estimatedInputTokens?: number;
  requestedOutputTokens?: number;
  isTest?: boolean;
}): number {
  if (options?.isTest) return 30_000;
  const heavyReasoning =
    options?.effort === "medium" || options?.effort === "high";
  const largeContext = (options?.estimatedInputTokens ?? 0) >= 16_000;
  const largeOutput = (options?.requestedOutputTokens ?? 0) >= 8_192;
  if (heavyReasoning || largeContext || largeOutput) return 180_000;
  return 120_000;
}

const OUTPUT_CEILING_PATTERNS = [
  /max_(?:completion_|output_)?tokens is too large:[\s\S]{0,240}?at most (\d[\d,]*) completion tokens/i,
  /max_tokens:\s*\d[\d,]*\s*>\s*(\d[\d,]*)\s*,\s*which is the maximum allowed number of\s+output tokens/i,
  /max_(?:completion_|output_)?tokens[\s\S]{0,180}?expected a value <=\s*(\d[\d,]*)/i,
  /max_(?:completion_|output_)?tokens[\s\S]{0,180}?(?:must be|cannot exceed|maximum(?: is)?|<=)\s*(\d[\d,]*)/i
];

export function parseOutputTokenCeiling(errorText: string): number | undefined {
  if (!errorText) return undefined;
  for (const pattern of OUTPUT_CEILING_PATTERNS) {
    const match = errorText.match(pattern);
    const raw = match?.[1];
    if (!raw) continue;
    const value = Number(raw.replace(/,/g, ""));
    if (Number.isSafeInteger(value) && value >= MIN_MODEL_OUTPUT) return value;
  }
  return undefined;
}

export function isContextOverflowError(
  status: number,
  errorText: string
): boolean {
  if (status === 413) return true;
  if (status !== 400 && status !== 422) return false;
  return /context[_\s-]?length|maximum context|prompt is too long|too many tokens|exceeds? (?:the )?(?:max(?:imum)? )?(?:context|input|token)|input is too long/i.test(
    errorText
  );
}

export function isTransientHttpStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

export function retryDelayMs(
  attempt: number,
  retryAfterHeader?: string | null,
  maxDelayMs = 15_000
): number {
  if (retryAfterHeader && retryAfterHeader.trim()) {
    const seconds = Number.parseFloat(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxDelayMs, Math.ceil(seconds * 1_000));
    }
    const targetMs = Date.parse(retryAfterHeader) - Date.now();
    if (Number.isFinite(targetMs) && targetMs >= 0) {
      return Math.min(maxDelayMs, Math.ceil(targetMs));
    }
  }
  const safeAttempt = Math.max(1, Math.floor(attempt));
  return Math.min(maxDelayMs, 1_500 * 2 ** (safeAttempt - 1));
}

export function extractErrorMessage(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 500);
  if (!body || typeof body !== "object") return "";
  const record = body as Record<string, unknown>;
  const nested = record.error;
  if (typeof nested === "string") return nested.slice(0, 500);
  if (nested && typeof nested === "object") {
    const message = (nested as Record<string, unknown>).message;
    if (typeof message === "string") return message.slice(0, 500);
  }
  if (typeof record.message === "string") return record.message.slice(0, 500);
  return "";
}
