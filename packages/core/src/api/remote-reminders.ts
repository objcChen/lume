import type { Reminder } from "../types.js";
import type Database from "./index.js";
import Hosts from "../utils/constants.js";
import { projectReminder, remoteReminderBase } from "./remote-reminder-projection.js";

export class RemoteReminders {
  private timer?: ReturnType<typeof setTimeout>;
  private publishing = false;

  constructor(private readonly db: Database) {}

  async available() {
    const base = remoteReminderBase(Hosts.API_HOST);
    if (!base) return false;
    try {
      const response = await this.request(base + "/health", { method: "GET" });
      return response.ok && (await response.json()).status === "ok";
    } catch {
      return false;
    }
  }

  private async request(url: string, init: RequestInit) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      return await fetch(url, { ...init, signal: controller.signal, redirect: "error" });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async send(path: string, method: string, body?: object) {
    const base = remoteReminderBase(Hosts.API_HOST);
    if (!base) return false;
    const user = await this.db.user.getUser();
    if (!user) return false;
    const token = await this.db.tokenManager.getAccessToken();
    if (!token || (await this.db.user.getUser())?.id !== user.id) return false;
    const response = await this.request(base + "/v1/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify(body) : undefined
    });
    return response.status === 204;
  }

  async register(token: string) {
    const deviceId = await this.db.kv().read("deviceId");
    if (!deviceId) return false;
    const registered = await this.send("devices/" + encodeURIComponent(deviceId), "PUT", { token });
    if (registered) await this.db.kv().write("remoteReminderDevice", deviceId);
    return registered;
  }

  async unregister() {
    const deviceId = await this.db.kv().read("remoteReminderDevice");
    if (!deviceId) return;
    if (await this.send("devices/" + encodeURIComponent(deviceId), "DELETE")) {
      await this.db.kv().delete("remoteReminderDevice");
    }
  }

  queue() {
    if (!remoteReminderBase(Hosts.API_HOST)) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), 500);
  }

  async linkedNote(reminder: Reminder) {
    if (reminder.localOnly || reminder.mode !== "once") return;
    const notes = await this.db.relations.to(reminder, "note").resolve(2);
    const note = notes.length === 1 ? notes[0] : undefined;
    if (note && !note.localOnly && !(await this.db.vaults.itemExists(note))) {
      return note.id;
    }
  }

  private async flush() {
    if (this.publishing) {
      this.queue();
      return;
    }
    this.publishing = true;
    try {
      if (!(await this.available())) return;
      const user = await this.db.user.getUser();
      if (!user) return;
      const sent = (await this.db.kv().read("remoteReminderRevisions")) || {};
      const reminders = await this.db.sql().selectFrom("reminders").selectAll().execute();
      for (const row of reminders) {
        if (!row.dateModified || sent[row.id] >= row.dateModified) continue;
        const reminder = await this.db.reminders.reminder(row.id);
        const noteId = reminder && !reminder.disabled
          ? await this.linkedNote(reminder)
          : undefined;
        const payload = projectReminder(row, noteId);
        if (!payload || (payload.due !== null && payload.due * 1000 <= Date.now())) continue;
        if ((await this.db.user.getUser())?.id !== user.id) break;
        if (!(await this.send("reminders/" + encodeURIComponent(row.id), "PUT", payload))) break;
        sent[row.id] = payload.revision;
        await this.db.kv().write("remoteReminderRevisions", sent);
      }
    } catch {
      // The encrypted database remains the source of truth. Reconcile on the next sync.
    } finally {
      this.publishing = false;
    }
  }
}
