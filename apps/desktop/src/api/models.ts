import { initTRPC } from "@trpc/server";
import { z } from "zod";

const t = initTRPC.create();

export const modelsRouter = t.router({
  request: t.procedure
    .input(
      z.object({
        base: z.string().max(2048),
        path: z
          .string()
          .regex(
            /^\/(?:models(?:\/[\w.%~-]+:generateContent)?|chat\/completions|responses|messages)$/
          ),
        protocol: z.enum(["chat", "responses", "anthropic", "gemini"]),
        key: z.string().max(4096),
        body: z.string().max(250_000).optional()
      })
    )
    .mutation(async ({ input }) => {
      const url = new URL(input.base);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error("Invalid model endpoint.");
      const headers = new Headers({ "Content-Type": "application/json" });
      if (input.protocol === "anthropic") {
        headers.set("anthropic-version", "2023-06-01");
        if (input.key) headers.set("x-api-key", input.key);
      } else if (input.protocol === "gemini") {
        if (input.key) headers.set("x-goog-api-key", input.key);
      } else if (input.key) headers.set("Authorization", `Bearer ${input.key}`);
      try {
        const response = await fetch(
          `${url.href.replace(/\/+$/, "")}${input.path}`,
          {
            method: input.body === undefined ? "GET" : "POST",
            headers,
            body: input.body,
            redirect: "error",
            signal: AbortSignal.timeout(38_000)
          }
        );
        if (!response.ok) return { status: response.status, data: null };
        return {
          status: response.status,
          data: (await response.json()) as unknown
        };
      } catch {
        throw new Error("无法读取模型服务响应，请检查地址和网络。");
      }
    })
});
