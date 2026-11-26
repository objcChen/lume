export type Protocol = "chat" | "responses" | "anthropic" | "gemini";
export type Effort = "default" | "low" | "medium" | "high";
export type VisionImage = { mime: string; base64: string };
export type Tokens = { input: number; output: number; cache: number };

export function endpoint(value: string, hasKey = false) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("请输入完整的模型接口地址。");
  }
  const host = url.hostname;
  const local =
    /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\])$/.test(
      host
    ) || host.endsWith(".local");
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && local && !hasKey))
  ) {
    throw new Error(
      "请使用 HTTPS 接口地址。无需密钥的局域网服务可以使用 HTTP。"
    );
  }
  return url.href.replace(/\/+$/, "");
}

export function generation(
  protocol: Protocol,
  model: string,
  instructions: string,
  input: string,
  effort: Effort,
  max: number,
  image?: VisionImage
): Record<string, unknown> {
  const imageUrl = image ? `data:${image.mime};base64,${image.base64}` : "";
  switch (protocol) {
    case "responses":
      return {
        model,
        instructions,
        input: image
          ? [
              {
                role: "user",
                content: [
                  { type: "input_text", text: input },
                  { type: "input_image", image_url: imageUrl }
                ]
              }
            ]
          : input,
        max_output_tokens: max,
        store: false,
        ...(effort === "default" ? {} : { reasoning: { effort } })
      };
    case "anthropic":
      return {
        model,
        system: instructions,
        max_tokens: max,
        messages: [
          {
            role: "user",
            content: image
              ? [
                  { type: "text", text: input },
                  {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: image.mime,
                      data: image.base64
                    }
                  }
                ]
              : input
          }
        ],
        ...(effort === "default"
          ? {}
          : {
              thinking: {
                type: "enabled",
                budget_tokens: Math.min(
                  max - 1,
                  { low: 1024, medium: 2048, high: 4096 }[effort]
                )
              }
            })
      };
    case "gemini":
      return {
        systemInstruction: { parts: [{ text: instructions }] },
        contents: [
          {
            role: "user",
            parts: [
              { text: input },
              ...(image
                ? [{ inlineData: { mimeType: image.mime, data: image.base64 } }]
                : [])
            ]
          }
        ],
        generationConfig: {
          maxOutputTokens: max,
          ...(effort === "default"
            ? {}
            : {
                thinkingConfig: model.includes("gemini-3")
                  ? { thinkingLevel: effort.toUpperCase() }
                  : {
                      thinkingBudget: { low: 1024, medium: 2048, high: 4096 }[
                        effort
                      ]
                    }
              })
        }
      };
    case "chat":
      return {
        model,
        messages: [
          { role: "system", content: instructions },
          {
            role: "user",
            content: image
              ? [
                  { type: "text", text: input },
                  { type: "image_url", image_url: { url: imageUrl } }
                ]
              : input
          }
        ],
        ...(effort === "default"
          ? { max_tokens: max }
          : { reasoning_effort: effort, max_completion_tokens: max })
      };
  }
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

export function parseGeneration(
  protocol: Protocol,
  data: any
): { text: string; tokens?: Tokens } {
  const usage = protocol === "gemini" ? data?.usageMetadata : data?.usage;
  const parts = (value: unknown, type: string) =>
    Array.isArray(value)
      ? value
          .filter(
            (part) => part?.type === type && typeof part.text === "string"
          )
          .map((part) => part.text)
          .join("\n")
      : "";
  let text: string;
  let tokens: Tokens | undefined;
  switch (protocol) {
    case "responses":
      text =
        typeof data?.output_text === "string"
          ? data.output_text
          : Array.isArray(data?.output)
          ? data.output
              .filter((item: any) => item?.type === "message")
              .map((item: any) => parts(item.content, "output_text"))
              .join("\n")
          : "";
      if (usage)
        tokens = {
          input: count(usage.input_tokens),
          output: count(usage.output_tokens),
          cache: count(usage.input_tokens_details?.cached_tokens)
        };
      break;
    case "anthropic":
      text = parts(data?.content, "text");
      if (usage)
        tokens = {
          input:
            count(usage.input_tokens) +
            count(usage.cache_creation_input_tokens) +
            count(usage.cache_read_input_tokens),
          output: count(usage.output_tokens),
          cache: count(usage.cache_read_input_tokens)
        };
      break;
    case "gemini": {
      const content = data?.candidates?.[0]?.content?.parts;
      text = Array.isArray(content)
        ? content
            .filter((part) => !part?.thought && typeof part?.text === "string")
            .map((part) => part.text)
            .join("\n")
        : "";
      if (usage)
        tokens = {
          input: count(usage.promptTokenCount),
          output:
            count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount),
          cache: count(usage.cachedContentTokenCount)
        };
      break;
    }
    default: {
      const content = data?.choices?.[0]?.message?.content;
      text = typeof content === "string" ? content : parts(content, "text");
      if (usage)
        tokens = {
          input: count(usage.prompt_tokens),
          output: count(usage.completion_tokens),
          cache: count(
            usage.prompt_tokens_details?.cached_tokens ??
              usage.prompt_cache_hit_tokens
          )
        };
    }
  }
  return { text: text.trim(), tokens };
}

export async function withKeys<T extends { status: number }>(
  keys: string[],
  request: (key: string) => Promise<T>
) {
  const pool = keys.length ? keys : [""];
  for (const [index, key] of pool.entries()) {
    const response = await request(key);
    if (![401, 403, 429].includes(response.status) || index === pool.length - 1)
      return response;
  }
  throw new Error("请求未完成。");
}
