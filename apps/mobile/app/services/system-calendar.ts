import { AppState, NativeModules, PermissionsAndroid, Platform } from "react-native";
import notifee from "@notifee/react-native";
import { db } from "../common/database";
import { MMKV } from "../common/database/mmkv";
import { toCalendarEvent } from "./calendar-event";

const calendar = NativeModules.LumeCalendar as {
  requestAccess(prompt: boolean): Promise<boolean>;
  reconcile(owner: string, events: ReturnType<typeof toCalendarEvent>[]): Promise<void>;
} | undefined;

async function hasAccess(prompt: boolean) {
  if (Platform.OS === "ios") return calendar!.requestAccess(prompt);
  const { READ_CALENDAR, WRITE_CALENDAR } = PermissionsAndroid.PERMISSIONS;
  const permissions = [READ_CALENDAR, WRITE_CALENDAR];
  if ((await Promise.all(permissions.map((p) => PermissionsAndroid.check(p)))).every(Boolean)) return true;
  if (!prompt) return false;
  const result = await PermissionsAndroid.requestMultiple(permissions);
  return permissions.every((p) => result[p] === PermissionsAndroid.RESULTS.GRANTED);
}

let mirrored = new Set<string>();
export function hasCalendarAlarm(id: string) {
  return mirrored.has(id);
}

let tail: Promise<unknown> = Promise.resolve();
export function syncSystemCalendar(explicit = false) {
  const work = tail.then(async () => {
    if (!calendar || !db.isInitialized || AppState.currentState !== "active") return false;
    const account = async () => (await db.user.getUser())?.id ?? "local";
    const owner = await account();
    const reminders = await db.reminders.all.items();
    const events = reminders.filter((r) => Number.isFinite(new Date(r.date).getTime()) && r.date > 0)
      .flatMap((reminder) => {
        const event = toCalendarEvent(reminder);
        if (!reminder.disabled && reminder.mode === "repeat" && (reminder.snoozeUntil ?? 0) > Date.now()) {
          return [event, toCalendarEvent({ ...reminder, id: reminder.id + "/snooze", mode: "once", alarmMinutes: 0 })];
        }
        return [event];
      });
    const prompt = events.length > 0 && (explicit || !MMKV.getBool("calendar-permission-requested"));
    if (prompt) MMKV.setBool("calendar-permission-requested", true);
    if (!(await hasAccess(prompt)) || (await account()) !== owner) {
      mirrored.clear();
      return false;
    }
    await calendar.reconcile(owner, events);
    mirrored = new Set(reminders.filter((r) => !r.disabled && r.mode !== "permanent").map((r) => r.id));
    for (const id of await notifee.getTriggerNotificationIds()) {
      if (mirrored.has(id) || mirrored.has(id.split("_")[0])) await notifee.cancelTriggerNotification(id);
    }
    return true;
  });
  tail = work.catch(() => {});
  return work;
}
