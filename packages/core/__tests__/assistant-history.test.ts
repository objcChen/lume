import { expect, test, vi } from "vitest";
import { KEY_VERSION, type SyncTransferItem } from "../src/api/sync/types.js";
import { databaseTest } from "./utils/index.js";

const a = { role: "user", text: "手机创建的会话" } as const;
const b = { role: "user", text: "电脑离线创建的会话" } as const;

test("syncs encrypted history across separate databases, retaining offline changes and rejecting a different account's key", async () => {
  const [phone, computer, other] = await Promise.all([
    databaseTest(),
    databaseTest(),
    databaseTest()
  ]);
  const keys = [
    { key: await phone.crypto().generateRandomKey(), version: KEY_VERSION.DEK }
  ];
  const otherKeys = [
    { key: await other.crypto().generateRandomKey(), version: KEY_VERSION.DEK }
  ];
  for (const db of [phone, computer])
    vi.spyOn(db.user, "getDataEncryptionKeys").mockResolvedValue(keys);
  await phone.settings.addAssistantMessage("phone", a);
  await computer.settings.addAssistantMessage("computer", b);
  const collect = async (db: typeof phone) => {
    const chunks: SyncTransferItem[] = [];
    for await (const chunk of db.syncer.sync.collector.collect(50))
      chunks.push(chunk);
    return chunks;
  };
  const fromPhone = await collect(phone);
  const fromComputer = await collect(computer);
  expect(fromPhone.map((chunk) => chunk.type)).toEqual(["settingitem"]);
  expect(fromComputer.map((chunk) => chunk.type)).toEqual(["settingitem"]);
  expect(JSON.stringify(fromPhone)).not.toContain(a.text);
  const merge = async (
    db: typeof phone,
    chunks: SyncTransferItem[],
    credentials = keys
  ) => {
    for (const chunk of chunks)
      await db.syncer.sync.processChunk(chunk, credentials, { type: "full" });
  };
  await merge(computer, fromPhone);
  await merge(phone, fromComputer);
  await merge(computer, fromPhone);
  const afterSync = phone.settings.getAssistantHistory();
  expect(afterSync).toHaveLength(2);
  expect(computer.settings.getAssistantHistory()).toEqual(afterSync);
  await other.settings.addAssistantMessage("other", {
    role: "user",
    text: "另一账号"
  });
  await merge(other, fromPhone, otherKeys).catch(() => {});
  expect(other.settings.getAssistantHistory().map((entry) => entry.id)).toEqual(
    ["other"]
  );
});
