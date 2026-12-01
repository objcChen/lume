/*
This file is part of the Notesnook project (https://notesnook.com/)

Copyright (C) 2023 Streetwriters (Private) Limited

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

import { expect, test, vi } from "vitest";
import { FS } from "../__mocks__/fs.mock.js";
import { databaseTest, loginFakeUser } from "./utils";

test("remove orphaned attachments should remove only orphaned attachments", () =>
  databaseTest().then(async (db) => {
    await loginFakeUser(db);

    const hash1 = await db.attachments.save(
      "iVBORw0KGgoAAAANSUhEUgAAAAEEAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "image/png",
      "test.png"
    );
    if (!hash1) throw new Error("Failed to create attachment");
    const noteId = await db.notes.add({
      title: "Test Note"
    });
    const attachments = await db.attachments.all
      .fields(["attachments.id"])
      .where((eb) => eb("hash", "in", [hash1]))
      .items();
    await db.relations.add(
      {
        id: noteId,
        type: "note"
      },
      { id: attachments[0].id, type: "attachment" }
    );

    const hash = await db.attachments.save(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "image/png",
      "test.png"
    );
    if (!hash) throw new Error("Failed to create attachment");

    await db.attachments.removeOrphaned();

    expect(await db.attachments.exists(hash)).toBe(false);
    expect(await db.attachments.exists(hash1)).toBe(true);
    expect(await db.attachments.orphaned.count()).toBe(0);
  }));

test("remove should throw if attachment is inside a locked note", () =>
  databaseTest().then(async (db) => {
    await loginFakeUser(db);

    const hash = await db.attachments.save(
      "iVBORw0KGgoAAAANSUhEUgAAAAEEAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "image/png",
      "test.png"
    );
    if (!hash) throw new Error("Failed to create attachment");
    const attachment = await db.attachments.attachment(hash);
    if (!attachment) throw new Error("Failed to find attachment");

    const noteId = await db.notes.add({ title: "Test Note" });
    await db.relations.add(
      { id: noteId, type: "note" },
      { id: attachment.id, type: "attachment" }
    );
    await db.vault.create("password");
    await db.vault.add(noteId);

    await expect(db.attachments.remove(hash, false)).rejects.toThrow(
      "locked note"
    );
  }));

test("profile pictures use the encrypted attachment store and survive orphan cleanup", async () => {
  const db = await databaseTest();
  await loginFakeUser(db);
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const uri = "data:image/png;base64," + data;

  await db.settings.setProfile({ fullName: "Alice", profilePicture: uri });
  const hash = db.settings.getProfile()?.profilePictureHash;
  if (!hash) throw new Error("Missing profile picture attachment");
  expect(db.settings.getProfile()?.profilePicture).toBeUndefined();
  expect(await db.attachments.linked.count()).toBe(1);
  expect(await db.attachments.pending.count()).toBe(1);
  await db.attachments.removeOrphaned();
  await db.settings.setProfile({ fullName: "Alice B" });
  expect(await db.settings.readProfilePicture(hash)).toBe(uri);
  expect(db.settings.getProfile()?.profilePictureHash).toBe(hash);

  await db.settings.setProfile({ profilePicture: undefined });
  expect(db.settings.getProfile()?.profilePictureHash).toBeUndefined();
  expect(db.settings.getProfile()?.fullName).toBe("Alice B");
  expect(await db.attachments.orphaned.count()).toBe(1);

  await db.settings.setProfile({ profilePicture: uri });
  const attachment = await db.attachments.attachment(hash);
  if (!attachment) throw new Error("Missing attachment metadata");
  const noteId = await db.notes.add({ title: "Shared picture" });
  await db.relations.add(
    { id: noteId, type: "note" },
    { id: attachment.id, type: "attachment" }
  );
  await db.settings.setProfile({ profilePicture: undefined });
  await db.attachments.removeOrphaned();
  expect(await db.attachments.exists(hash)).toBe(true);
});

test("a legacy inline picture survives a rename or failed edit and can be replaced", async () => {
  const db = await databaseTest();
  await loginFakeUser(db);
  const uri = "data:image/jpeg;base64,YXZhdGFy";
  await db.settings.setProfile({ fullName: "Old" });
  const record = db.settings.collection
    .items()
    .find((item) => item.key === "profile")!;
  await db.settings.collection.upsert({
    ...record,
    value: { fullName: "Old", profilePicture: uri }
  });
  await db.settings.setProfile({ fullName: "New" });
  expect(db.settings.getProfile()).toEqual({
    fullName: "New",
    profilePicture: uri
  });
  await expect(
    db.settings.setProfile({ profilePicture: "bad file" })
  ).rejects.toThrow();
  expect(db.settings.getProfile()?.profilePicture).toBe(uri);
  await Promise.all([
    db.settings.setProfile({ profilePicture: uri }),
    db.settings.setProfile({ fullName: "Latest" })
  ]);
  expect(db.settings.getProfile()?.fullName).toBe("Latest");
  expect(db.settings.getProfile()?.profilePicture).toBeUndefined();
  expect(db.settings.getProfile()?.profilePictureHash).toBeTruthy();
});

test("a second device resolves a synced picture from the attachment service and then offline", async () => {
  const first = await databaseTest();
  await loginFakeUser(first);
  const uri = "data:image/jpeg;base64,c2Vjb25kLWRldmljZQ==";
  await first.settings.setProfile({ profilePicture: uri });
  const profile = first.settings.collection
    .items()
    .find((item) => item.key === "profile")!;
  const attachment = (await first.attachments.all.items())[0];

  const second = await databaseTest();
  const user = (await first.user.getUser())!;
  await second
    .storage()
    .deriveCryptoKey({ password: "password", salt: user.salt! });
  await second.user.setUser(user);
  await second.settings.collection.put([profile]);
  const hash = second.settings.getProfile()!.profilePictureHash!;
  expect(await second.settings.readProfilePicture(hash)).toBeUndefined();
  await second.attachments.collection.put([attachment]);

  const token = vi
    .spyOn(second.tokenManager, "getAccessToken")
    .mockResolvedValue("test-token");
  const exists = vi.spyOn(FS, "exists").mockResolvedValueOnce(false);
  const download = vi.spyOn(FS, "downloadFile");
  try {
    expect(await second.settings.readProfilePicture(hash)).toBe(uri);
    expect(download).toHaveBeenCalledWith(
      hash,
      expect.objectContaining({
        chunkSize: attachment.chunkSize,
        url: expect.stringContaining("/s3?name=" + hash),
        headers: { Authorization: "Bearer test-token" }
      })
    );
    token.mockRejectedValue(new Error("offline"));
    expect(await second.settings.readProfilePicture(hash)).toBe(uri);
    expect(download).toHaveBeenCalledTimes(1);
  } finally {
    download.mockRestore();
    exists.mockRestore();
    token.mockRestore();
  }
});
