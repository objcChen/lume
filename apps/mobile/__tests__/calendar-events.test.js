const { toCalendarEvent } = require("../app/services/calendar-event");
const base = { id: "r1", title: "Appointment", mode: "once", date: new Date(2026, 11, 1, 9).valueOf() };
test("backfills past reminders with a timed event and an alarm at start", () => {
  expect(toCalendarEvent(base)).toMatchObject({ id: "r1", start: base.date, end: base.date + 1800000, alarm: 0 });
});
test("uses the snoozed start and preserves edited duration and calendar alert", () => {
  expect(toCalendarEvent({ ...base, snoozeUntil: base.date + 600000, durationMinutes: 45, alarmMinutes: 10 })).toMatchObject({
    start: base.date + 600000, end: base.date + 3300000, alarm: 10
  });
});
test("aligns recurring events to selected weekdays", () => {
  const event = toCalendarEvent({ ...base, mode: "repeat", recurringMode: "week", selectedDays: [5, 3] });
  expect(event.frequency).toBe("week");
  expect(new Date(event.start).getDay()).toBe(3);
  expect(event.days).toEqual([3, 5]);
});
test("disabled reminders stay on the calendar with alerts off", () => {
  expect(toCalendarEvent({ ...base, disabled: true }).alarm).toBe(-1);
});
