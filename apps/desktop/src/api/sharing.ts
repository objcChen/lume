import { initTRPC } from "@trpc/server";
import { z } from "zod";
import { isSharingRequest } from "./sharing-path";

const t = initTRPC.create();
const token = z
  .string()
  .max(8192)
  .regex(/^[a-zA-Z0-9_.~-]+$/);

async function request(input: {
  method: "GET" | "PUT";
  path: string;
  token: string;
  body?: string;
}) {
  const response = await fetch(
    `https://lume.objchen.cn/family-api/v2/shares${input.path}`,
    {
      method: input.method,
      headers: {
        Authorization: `Bearer ${input.token}`,
        ...(input.body ? { "Content-Type": "application/json" } : {})
      },
      body: input.body,
      redirect: "error",
      signal: AbortSignal.timeout(12_000)
    }
  );
  return {
    status: response.status,
    data:
      response.ok && response.status !== 204
        ? ((await response.json()) as unknown)
        : null
  };
}

export const sharingRouter = t.router({
  read: t.procedure
    .input(
      z.object({
        path: z
          .string()
          .max(380)
          .refine((path) => isSharingRequest("GET", path)),
        token
      })
    )
    .query(({ input }) => request({ ...input, method: "GET" })),
  write: t.procedure
    .input(
      z.object({
        path: z
          .string()
          .max(380)
          .refine((path) => isSharingRequest("PUT", path)),
        token,
        body: z.string().max(2_100_000).optional()
      })
    )
    .mutation(({ input }) => request({ ...input, method: "PUT" }))
});
