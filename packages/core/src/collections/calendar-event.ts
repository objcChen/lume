import type { Reminder } from "../types.js";

type CalendarEvent = {
  id: string;
  title: string;
  notes: string;
  start: number;
  end: number;
  alarm: number;
  frequency: NonNullable<Reminder["recurringMode"]> | "";
  days: number[];
};

export function toCalendarEvent(reminder: Reminder): CalendarEvent {
  const frequency = reminder.mode === "repeat" ? reminder.recurringMode ?? "day" : "";
  const days = [...new Set(reminder.selectedDays ?? [])].filter((day) =>
    Number.isInteger(day) && (frequency === "week" ? day >= 0 && day <= 6 : day >= 1 && day <= 31)
  ).sort((a, b) => a - b);
  const start = new Date(frequency ? reminder.date : Math.max(reminder.date, reminder.snoozeUntil || 0));
  if (frequency === "week" || frequency === "month") {
    if (!days.length) days.push(frequency === "week" ? start.getDay() : start.getDate());
    const matches = () => {
      if (frequency === "week") return days.includes(start.getDay());
      const last = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
      return days.some((day) => Math.min(day, last) === start.getDate());
    };
    while (Number.isFinite(start.getTime()) && !matches()) {
      start.setDate(start.getDate() + 1);
    }
  }
  return {
    id: reminder.id, title: reminder.title, notes: reminder.description || "",
    start: start.valueOf(), end: start.valueOf() + (reminder.durationMinutes || 30) * 60000,
    alarm: reminder.disabled ? -1 : reminder.alarmMinutes ?? 0, frequency, days
  };
}

export function calendarEvents(reminders: Reminder[], now = Date.now()) {
  return reminders.filter((r) => Number.isFinite(new Date(r.date).getTime()) && r.date > 0)
    .flatMap((reminder) => {
      const event = toCalendarEvent(reminder);
      if (!reminder.disabled && reminder.mode === "repeat" && (reminder.snoozeUntil ?? 0) > now) {
        return [event, toCalendarEvent({ ...reminder, id: reminder.id + "/snooze", mode: "once", alarmMinutes: 0 })];
      }
      return [event];
    });
}
