import { afterEach, expect, test, vi } from "vitest";
import { getUpcomingSidebarReminders } from "../src/collections/reminders.js";
import {
  isSyncServerTimeout,
  orderSidebarItems,
  moveSidebarItem
} from "../src/sidebar.js";
import { databaseTest } from "./utils/index.js";
import type { Reminder } from "../src/types.js";

afterEach(() => vi.useRealTimers());

test("only the SignalR heartbeat timeout is silent", () => {
  expect(
    isSyncServerTimeout(
      "Server timeout elapsed without receiving a message from the server."
    )
  ).toBe(true);
  expect(isSyncServerTimeout("Sync failed: database error")).toBe(false);
});

test("manual notebook order keeps other groups and appends new items", () => {
  const items = ["a", "b", "c"].map((id) => ({ id }));
  const order = ["nested", "b", "b", "deleted", "a"];
  expect(orderSidebarItems(items, order).map((item) => item.id)).toEqual([
    "b",
    "a",
    "c"
  ]);
  expect(moveSidebarItem(order, ["b", "a", "c"], "c", "b")).toEqual([
    "nested",
    "c",
    "deleted",
    "b",
    "a"
  ]);
  expect(moveSidebarItem(order, ["b", "a", "c"], "a", "outside")).toBe(order);
});

test("upcoming reminders sort by effective date and include the 30-day boundary", () => {
  vi.useFakeTimers();
  const now = new Date(2026, 10, 27, 10);
  vi.setSystemTime(now);
  const reminder = (id: string, date: Date, extra?: Partial<Reminder>) =>
    ({
      id,
      date: +date,
      title: id,
      mode: "once",
      ...extra
    } as Reminder);
  const result = getUpcomingSidebarReminders(
    [
      reminder("too-late", new Date(2026, 11, 27, 10, 1)),
      reminder("boundary", new Date(2026, 11, 27, 10)),
      reminder("disabled", new Date(2026, 10, 27, 11), { disabled: true }),
      reminder("snoozed", new Date(2026, 10, 26), {
        snoozeUntil: +new Date(2026, 10, 27, 11)
      }),
      reminder("every-morning", new Date(2026, 10, 1, 9), {
        mode: "repeat",
        recurringMode: "day"
      }),
      reminder("past", new Date(2026, 10, 27, 9)),
      reminder("ongoing", new Date(2026, 10, 27, 11), { mode: "permanent" })
    ],
    +now
  );
  expect(result.map(({ reminder }) => reminder.id)).toEqual([
    "snoozed",
    "every-morning",
    "boundary"
  ]);
});

test("notebook order is read back from the settings table after reload", async () => {
  const db = await databaseTest();
  expect(db.settings.getSideBarOrder("notebooks")).toEqual([]);
  await db.settings.setSideBarOrder("notebooks", ["second", "first"]);
  await db.settings.init();
  expect(db.settings.getSideBarOrder("notebooks")).toEqual(["second", "first"]);
  await db.settings.setSideBarOrder("notebooks", ["first", "second"]);
  await db.settings.init();
  expect(db.settings.getSideBarOrder("notebooks")).toEqual(["first", "second"]);
});
