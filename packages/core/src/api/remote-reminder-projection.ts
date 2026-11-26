const FAMILY_API = "https://chenmacbookpro.local:17842";

export function remoteReminderBase(api: string, enabled = false) {
  return enabled && api === FAMILY_API ? api + "/family-reminders" : undefined;
}

type ReminderRow = {
  dateModified?: number | null;
  date?: number | null;
  mode?: string | null;
  deleted?: boolean | number | null;
  disabled?: boolean | number | null;
  localOnly?: boolean | number | null;
};

export function projectReminder(reminder: ReminderRow, noteId?: string) {
  const revision = reminder.dateModified;
  if (!revision || reminder.localOnly) return;
  if (reminder.deleted || reminder.disabled) return { revision, due: null };
  if (!noteId || reminder.mode !== "once" || !reminder.date) return;
  return { revision, due: Math.floor(reminder.date / 1000), noteId };
}
