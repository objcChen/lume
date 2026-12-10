import type { Note, Reminder } from "@notesnook/core";

export function isReminderTrigger(
  triggerId: string | undefined,
  reminderId: string
): boolean {
  return triggerId === reminderId || triggerId?.startsWith(reminderId + "_") === true;
}

export function singleLinkedNote<T>(notes: readonly T[]): T | undefined {
  return notes.length === 1 ? notes[0] : undefined;
}

export function reminderFormDefaults(
  reminder?: Pick<Reminder, "title" | "description" | "date">,
  note?: Pick<Note, "title">,
  now = Date.now()
) {
  return {
    title: reminder?.title ?? note?.title ?? "",
    description: reminder?.description ?? "",
    date: reminder?.date ?? Math.floor(now / 60000) * 60000 + 3600000
  };
}
