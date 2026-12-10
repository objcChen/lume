const { reminderFormDefaults } = require("../app/services/note-reminders");

test("a note supplies the event title without copying its body to the calendar", () => {
  const now = new Date(2026, 11, 10, 10, 12, 42).valueOf();
  expect(reminderFormDefaults(undefined, { title: "Review", headline: "Private" }, now))
    .toEqual({ title: "Review", description: "", date: new Date(2026, 11, 10, 11, 12).valueOf() });
});

test("editing a synced event preserves its own title, time and optional notes", () => {
  const reminder = { title: "Dentist", date: 12345, description: "Room 2" };
  expect(reminderFormDefaults(reminder, { title: "Family" }, 0)).toEqual(reminder);
});

test("a standalone reminder also opens with a future start time", () => {
  expect(reminderFormDefaults(undefined, undefined, 0)).toEqual({
    title: "", description: "", date: 3600000
  });
});
