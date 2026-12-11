import { initTRPC } from "@trpc/server";
import path from "node:path";
import { z } from "zod";

const event = z.object({
  id: z.string().min(1), title: z.string(), notes: z.string(),
  start: z.number().finite(), end: z.number().finite(), alarm: z.number().int().min(-1),
  frequency: z.enum(["", "day", "week", "month", "year"]),
  days: z.array(z.number().int().min(0).max(31)).max(31)
}).refine((e) => e.end > e.start &&
  (e.frequency !== "week" || (e.days.length > 0 && e.days.every(d => d <= 6))) &&
  (e.frequency !== "month" || (e.days.length > 0 && e.days.every(d => d >= 1))));

const t = initTRPC.create();
let pending: Promise<unknown> = Promise.resolve();
export const calendarRouter = t.router({
  reconcile: t.procedure.input(z.object({
    owner: z.string().min(1), events: z.array(event)
  })).mutation(({ input }) => {
    if (process.platform !== "darwin") return false;
    const task = pending.then(() => {
      const native = require(path.join(process.resourcesPath, "lume-calendar.node")) as {
        reconcile(json: string, prompt: boolean): Promise<boolean>
      };
      return native.reconcile(JSON.stringify(input), input.events.length > 0);
    });
    pending = task.catch(() => {});
    return task;
  })
});
