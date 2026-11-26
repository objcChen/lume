import type { Reminder } from "@notesnook/core";
import notifee, { AuthorizationStatus } from "@notifee/react-native";
import { NativeModules, Platform } from "react-native";
import { db } from "../common/database";
import { MMKV } from "../common/database/mmkv";
import { sleep } from "../utils/time";

const ownerKey = "family-remote-reminders-owner";
type Registration = { requestToken(): void; currentToken(): Promise<string | null> };

export async function usesRemoteReminder(reminder: Reminder) {
  if (Platform.OS !== "ios" || reminder.mode !== "once") return false;
  const owner = MMKV.getString(ownerKey);
  return !!owner && (await db.user.getUser())?.id === owner
    && !!(await db.remoteReminders.linkedNote(reminder));
}

let pending = false;

export async function registerRemoteReminders(
  clearLocal: (id: string) => Promise<void>,
  restoreLocal: () => Promise<void>
) {
  if (Platform.OS !== "ios" || pending) return;
  const native = NativeModules.FamilyPushRegistration as Registration | undefined;
  if (!native) return;
  pending = true;
  try {
    const user = await db.user.getUser();
    if (!user || !(await db.remoteReminders.available())) return;
    if ((await notifee.getNotificationSettings()).authorizationStatus !== AuthorizationStatus.AUTHORIZED) return;
    native.requestToken();
    let token: string | null = null;
    for (let attempt = 0; attempt < 12 && !token; attempt++) {
      token = await native.currentToken();
      if (!token) await sleep(500);
    }
    if (!token || (await db.user.getUser())?.id !== user.id) return;

    // Transfer delivery ownership before enrollment so existing local requests
    // cannot compete with the server for the same linked reminder.
    const previousOwner = MMKV.getString(ownerKey);
    MMKV.setString(ownerKey, user.id);
    for (const reminder of await db.reminders.all.items()) {
      if (await usesRemoteReminder(reminder)) await clearLocal(reminder.id);
    }
    if (!(await db.remoteReminders.register(token))) {
      if (previousOwner !== user.id) {
        MMKV.removeItem(ownerKey);
        await restoreLocal();
      }
      return;
    }
    db.remoteReminders.queue();
  } catch {
    // An interrupted registration may already have reached the server.
    // Retry on the next foreground or sync instead of scheduling a second alert.
  } finally {
    pending = false;
  }
}
