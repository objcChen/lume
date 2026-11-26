export function isReminderTrigger(
  triggerId: string | undefined,
  reminderId: string
): boolean {
  return triggerId === reminderId || triggerId?.startsWith(reminderId + "_") === true;
}

export function singleLinkedNote<T>(notes: readonly T[]): T | undefined {
  return notes.length === 1 ? notes[0] : undefined;
}
