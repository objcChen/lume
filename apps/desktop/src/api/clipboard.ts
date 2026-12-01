import { initTRPC } from "@trpc/server";
import { z } from "zod";
import {
  clipboardEnabled,
  accountClipboardPreview,
  runAccountClipboardAction,
  copyClipboardCredential,
  manageClipboard,
  setClipboardAccount
} from "../utils/clipboard-sync";

const t = initTRPC.create();
const account = z.string().min(1).max(255);

export const clipboardRouter = t.router({
  setAccount: t.procedure
    .input(account.nullable())
    .mutation(({ input }) => setClipboardAccount(input)),
  preview: t.procedure
    .input(account)
    .query(({ input }) => accountClipboardPreview(input)),
  transfer: t.procedure
    .input(
      z.object({ account, action: z.enum(["push", "pull", "clear", "upload"]) })
    )
    .mutation(({ input }) =>
      runAccountClipboardAction(input.account, input.action)
    ),
  enabled: t.procedure.query(clipboardEnabled),
  manage: t.procedure
    .input(
      z.object({
        account,
        accessToken: z
          .string()
          .min(1)
          .max(16384)
          .regex(/^[^\s]+$/),
        action: z.enum(["create", "import", "reset", "revoke"])
      })
    )
    .mutation(({ input }) =>
      manageClipboard(input.account, input.accessToken, input.action)
    ),
  copyCredential: t.procedure
    .input(account)
    .mutation(({ input }) => copyClipboardCredential(input))
});
