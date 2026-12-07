import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clampOutputTokens,
  computeContextBudget,
  computeRequestTimeoutMs,
  estimateTextTokens,
  inferModelLimits,
  isContextOverflowError,
  parseOutputTokenCeiling,
  resolveRoleLimits
} from "../../packages/core/dist/esm/assistant/model-budget.js";
import {
  buildAgentStepInput,
  buildNoteAssistantInput,
  describeActionProgress,
  extractTopLevelHtmlBlocks,
  isRepeatedReadAction,
  planNoteHtmlChunks,
  splitHtmlIntoChunks
} from "../../packages/core/dist/esm/assistant/agent-context.js";
import {
  parseReply,
  readNoteChunk
} from "../../packages/core/dist/esm/assistant/actions.js";

test("infers model-specific context windows and upgrades legacy 8000-char settings", () => {
  assert.deepEqual(inferModelLimits("gemini-2.5-pro"), {
    context: 1_048_576,
    output: 65_536
  });
  assert.deepEqual(inferModelLimits("claude-sonnet-4-20250514"), {
    context: 200_000,
    output: 64_000
  });
  assert.deepEqual(inferModelLimits("codex/gpt-6.2-sol"), {
    context: 256_000,
    output: 32_768
  });
  assert.deepEqual(inferModelLimits("Workbuddy-deepseek-v4.1-flash"), {
    context: 1_000_000,
    output: 32_768
  });
  // Provider-reported metadata takes precedence over family defaults.
  assert.deepEqual(
    inferModelLimits("custom-model", { context: 64_000, maxOutput: 12_000 }),
    { context: 64_000, output: 12_000 }
  );
  // Legacy <= 8000 character settings automatically upgrade to the model's token window.
  assert.deepEqual(resolveRoleLimits(8000, 4096, "claude-sonnet-4"), {
    context: 200_000,
    output: 4_096
  });
  // Explicit modern token configurations are preserved.
  assert.deepEqual(resolveRoleLimits(64_000, 8_192, "claude-sonnet-4"), {
    context: 64_000,
    output: 8_192
  });
});

test("estimates CJK text accurately and clamps output tokens inside the window", () => {
  const ascii = "a".repeat(400);
  const cjk = "汉".repeat(400);
  assert.equal(estimateTextTokens(ascii), 100);
  assert.equal(estimateTextTokens(cjk), 400);

  // Near the end of a 16K context window, output is clamped instead of overflowing.
  const clamped = clampOutputTokens(16_000, 14_500, 8_192);
  assert.ok(clamped < 1_500 && clamped >= 256);
});

test("computes adaptive timeouts and parses provider output ceilings & overflow errors", () => {
  assert.equal(computeRequestTimeoutMs({ isTest: true }), 30_000);
  assert.equal(
    computeRequestTimeoutMs({ effort: "default", estimatedInputTokens: 2000, requestedOutputTokens: 4096 }),
    120_000
  );
  assert.equal(
    computeRequestTimeoutMs({ effort: "high", estimatedInputTokens: 2000 }),
    180_000
  );
  assert.equal(
    computeRequestTimeoutMs({ effort: "default", estimatedInputTokens: 24_000 }),
    180_000
  );

  assert.equal(
    parseOutputTokenCeiling(
      "max_tokens is too large: 32768. This model supports at most 8192 completion tokens"
    ),
    8192
  );
  assert.equal(
    parseOutputTokenCeiling(
      "max_tokens: 65537 > 64000, which is the maximum allowed number of output tokens"
    ),
    64000
  );
  assert.equal(
    isContextOverflowError(400, "This model's maximum context length is 128000 tokens."),
    true
  );
  assert.equal(isContextOverflowError(413, ""), true);
  assert.equal(isContextOverflowError(500, "maximum context length"), false);
});

test("supports chunked read_note pagination with offset and limit", () => {
  const parsed = parseReply(
    JSON.stringify({
      reply: "继续读取下一段",
      action: { name: "read_note", id: "n1", offset: 12000, limit: 8000 }
    })
  );
  assert.deepEqual(parsed.action, {
    name: "read_note",
    id: "n1",
    offset: 12000,
    limit: 8000
  });
  assert.throws(() =>
    parseReply(
      JSON.stringify({
        reply: "",
        action: { name: "read_note", id: "n1", offset: -1 }
      })
    )
  );
  assert.throws(() =>
    parseReply(
      JSON.stringify({
        reply: "",
        action: { name: "read_note", id: "n1", limit: 0 }
      })
    )
  );

  const text = "甲".repeat(25_000);
  const first = readNoteChunk(text, 0, undefined, 12_000);
  assert.equal(first.offset, 0);
  assert.equal(first.length, 12_000);
  assert.equal(first.totalLength, 25_000);
  assert.equal(first.nextOffset, 12_000);
  assert.equal(first.truncated, true);

  const last = readNoteChunk(text, 24_000, undefined, 12_000);
  assert.equal(last.offset, 24_000);
  assert.equal(last.length, 1_000);
  assert.equal(last.nextOffset, null);
  assert.equal(last.truncated, true);
});

test("compacts oversized agent observations and note-assistant payloads instead of failing", () => {
  const smallBudget = computeContextBudget(8_192, 2_048);
  const bigNote = "这是一篇很长的中文笔记内容。".repeat(400);
  const observations = [
    {
      action: { name: "read_note" as const, id: "n1" },
      result: { title: "笔记一", text: bigNote, truncated: false }
    },
    {
      action: { name: "read_note" as const, id: "n2" },
      result: { title: "笔记二", text: bigNote, truncated: false }
    },
    {
      action: { name: "read_note" as const, id: "n3" },
      result: { title: "笔记三", text: bigNote, truncated: false }
    }
  ];
  const prepared = buildAgentStepInput({
    instructions: "You are Lume AI.",
    history: [{ role: "user", text: "帮我总结这三篇笔记" }],
    observations,
    now: "2026-12-02T02:00:00Z",
    budget: smallBudget
  });
  assert.equal(prepared.compacted, true);
  assert.ok(prepared.estimatedTokens <= smallBudget.hardLimit);

  assert.equal(
    isRepeatedReadAction(observations, { name: "read_note", id: "n3" }),
    true
  );
  assert.equal(
    isRepeatedReadAction(observations, {
      name: "read_note",
      id: "n3",
      offset: 12_000
    }),
    false
  );

  const noteInput = buildNoteAssistantInput({
    instructions: "You are Lume's note assistant.",
    content: `<p>${"很长的笔记正文".repeat(2000)}</p>`,
    messages: [
      { role: "user", text: "之前的对话".repeat(200) },
      { role: "assistant", text: "之前的回复".repeat(200) },
      { role: "user", text: "帮我提炼摘要" }
    ],
    budget: smallBudget
  });
  assert.equal(noteInput.contentTruncated, true);
  assert.ok(noteInput.inputText.includes("帮我提炼摘要"));
});

test("parses optional plan checklists and anchors them across compaction", () => {
  const parsed = parseReply(
    JSON.stringify({
      reply: "先搜索相关笔记",
      plan: [
        { title: "搜索最近会议记录", status: "in_progress" },
        { title: "提取未完成待办", status: "pending" },
        { title: "忽略非法状态", status: "invalid_status" }
      ],
      action: { name: "search_notes", query: "会议" }
    })
  );
  assert.deepEqual(parsed.plan, [
    { title: "搜索最近会议记录", status: "in_progress" },
    { title: "提取未完成待办", status: "pending" }
  ]);
  assert.equal(
    describeActionProgress({ name: "read_note", id: "n1", offset: 12000 }),
    "正在续读笔记内容（偏移 12,000 字）…"
  );

  // Even under heavy compaction, the plan remains anchored in the payload.
  const tinyBudget = computeContextBudget(8_192, 2_048);
  const bigNote = "超长会议纪要内容。".repeat(500);
  const prepared = buildAgentStepInput({
    instructions: "You are Lume AI.",
    history: [{ role: "user", text: "汇总会议待办" }],
    plan: parsed.plan,
    observations: [
      { action: { name: "read_note", id: "n1" }, result: { title: "A", text: bigNote } },
      { action: { name: "read_note", id: "n2" }, result: { title: "B", text: bigNote } }
    ],
    now: "2026-12-02T02:00:00Z",
    budget: tinyBudget
  });
  assert.equal(prepared.compacted, true);
  assert.ok(prepared.inputText.includes("搜索最近会议记录"));
  assert.ok(prepared.inputText.includes("提取未完成待办"));
});

test("splits long note HTML cleanly at block and heading boundaries", () => {
  const html = [
    "<h1>第一章</h1>",
    `<p>${"这是第一章的详细内容。".repeat(120)}</p>`,
    "<ul><li>第一项</li><li>第二项</li></ul>",
    "<h2>第二章</h2>",
    `<p>${"这是第二章的详细内容。".repeat(120)}</p>`,
    "<table><tbody><tr><td>A</td><td>B</td></tr></tbody></table>"
  ].join("");

  const blocks = extractTopLevelHtmlBlocks(html);
  assert.equal(blocks.length, 6);
  assert.equal(blocks.join(""), html);

  const chunks = splitHtmlIntoChunks(html, 1_400);
  assert.ok(chunks.length >= 2);
  assert.equal(
    chunks.map((chunk) => chunk.html).join(""),
    html
  );
  // Second chunk should start cleanly on the heading boundary.
  assert.ok(chunks[1].html.startsWith("<h2>第二章</h2>"));

  // Short notes stay in a single chunk without overhead.
  const budget = computeContextBudget(128_000, 8_192);
  const shortChunks = planNoteHtmlChunks("<p>简短笔记</p>", budget);
  assert.equal(shortChunks.length, 1);
});

test("parseReply tolerates real LLM JSON quirks while keeping action security strict", () => {
  // 1. Omitted or null `reply` during an intermediate tool call
  assert.deepEqual(
    parseReply(
      JSON.stringify({
        plan: [{ title: "搜索最近笔记", status: "in_progress" }],
        action: { name: "search_notes", query: "", offset: null }
      })
    ),
    {
      reply: "",
      plan: [{ title: "搜索最近笔记", status: "in_progress" }],
      action: { name: "search_notes", query: "" }
    }
  );
  // 2. <think> block + prose around fenced JSON + null optional limit
  assert.deepEqual(
    parseReply(
      '<think>先读取第一篇</think>\n好的，我来读取：\n```json\n{"reply":null,"action":{"name":"read_note","id":"n1","offset":0,"limit":null}}\n```\n请稍候。'
    ),
    {
      reply: "",
      action: { name: "read_note", id: "n1", offset: 0 }
    }
  );
  // 3. Still rejects invalid/unauthorized actions
  assert.throws(() =>
    parseReply(JSON.stringify({ action: { name: "delete_account" } }))
  );
});


