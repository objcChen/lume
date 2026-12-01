import assert from "node:assert/strict";
import { test } from "node:test";
import {
  endpoint,
  generation,
  parseGeneration,
  withKeys
} from "../../packages/core/src/assistant/model-protocol.ts";

test("accept HTTP and HTTPS model endpoints and reject invalid URLs", () => {
  assert.equal(endpoint("https://ai.example/v1/"), "https://ai.example/v1");
  assert.equal(
    endpoint("http://192.168.1.3:11434/v1"),
    "http://192.168.1.3:11434/v1"
  );
  assert.throws(() => endpoint("https://user:pw@ai.example/v1"));
  assert.equal(endpoint("http://ai.example:23002/v1/"), "http://ai.example:23002/v1");
  assert.throws(() => endpoint("ftp://ai.example/v1"));
  assert.throws(() => endpoint("http://ai.example/v1?key=secret"));
  assert.throws(() => endpoint("http://ai.example/v1#fragment"));
});

test("format requests for all four protocols and read provider token counts", () => {
  assert.deepEqual(
    generation("responses", "m", "rewrite", "hi", "high", 200).reasoning,
    { effort: "high" }
  );
  assert.deepEqual(
    generation("anthropic", "m", "rewrite", "hi", "default", 200).messages,
    [{ role: "user", content: "hi" }]
  );
  assert.equal(
    generation("chat", "m", "rewrite", "hi", "low", 200).reasoning_effort,
    "low"
  );
  assert.ok(
    generation("gemini", "m", "rewrite", "hi", "default", 200).contents
  );
  const result = parseGeneration("anthropic", {
    content: [{ type: "text", text: "ok" }],
    usage: {
      input_tokens: 3,
      output_tokens: 2,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 5
    }
  });
  assert.deepEqual(result, {
    text: "ok",
    tokens: { input: 18, output: 2, cache: 10 }
  });
  assert.equal(
    parseGeneration("chat", { choices: [{ message: { content: "ok" } }] })
      .tokens,
    undefined
  );
});

test("response extraction excludes thinking text and reads cache/reasoning totals", () => {
  assert.deepEqual(
    parseGeneration("gemini", {
      candidates: [
        {
          content: {
            parts: [
              { text: "private reasoning", thought: true },
              { text: "answer" }
            ]
          }
        }
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 8,
        thoughtsTokenCount: 4,
        cachedContentTokenCount: 6
      }
    }),
    { text: "answer", tokens: { input: 10, output: 12, cache: 6 } }
  );
  assert.deepEqual(
    parseGeneration("responses", {
      output: [
        {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "hidden" }]
        },
        { type: "message", content: [{ type: "output_text", text: "answer" }] }
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 12,
        input_tokens_details: { cached_tokens: 6 }
      }
    }),
    { text: "answer", tokens: { input: 10, output: 12, cache: 6 } }
  );
});

test("fail over only for rejected credentials and rate limits", async () => {
  const seen: string[] = [];
  const result = await withKeys(["first", "second"], async (key) => {
    seen.push(key);
    return new Response(null, { status: key === "first" ? 429 : 200 });
  });
  assert.equal(result.status, 200);
  assert.deepEqual(seen, ["first", "second"]);
  await withKeys(["first", "unused"], async (key) => {
    assert.equal(key, "first");
    return new Response(null, { status: 500 });
  });
  await withKeys([], async (key) => {
    assert.equal(key, "");
    return new Response(null, { status: 200 });
  });
});

test("encode the selected image using each provider's multimodal format", () => {
  const image = { mime: "image/png", base64: "AA==" };
  const build = (protocol: Parameters<typeof generation>[0]) =>
    JSON.stringify(generation(protocol, "vision", "describe", "image", "default", 512, image));
  assert.match(build("chat"), /"image_url":\{"url":"data:image\/png;base64,AA=="\}/);
  assert.match(build("responses"), /"type":"input_image","image_url":"data:image\/png;base64,AA=="/);
  assert.match(build("anthropic"), /"media_type":"image\/png","data":"AA=="/);
  assert.match(build("gemini"), /"inlineData":\{"mimeType":"image\/png","data":"AA=="\}/);
});
