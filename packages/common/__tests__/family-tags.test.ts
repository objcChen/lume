import { describe, expect, it, vi } from "vitest";
import { familyNoteAccess } from "../src/utils/family-tags";

function fixture() {
  let current: { userId: string; noteId: string } | undefined = { userId: "a", noteId: "note" };
  const db = {
    user: { getUser: vi.fn(async () => ({ id: "a" })) },
    notes: { note: vi.fn(async () => ({ id: "note", readonly: false, localOnly: false })) },
    vaults: { itemExists: vi.fn(async () => false) },
    tags: { find: vi.fn(async () => undefined), add: vi.fn(async () => "tag") },
    relations: { add: vi.fn() },
    transaction: async (fn: (tx: any) => Promise<boolean>) => fn(db)
  };
  const access = familyNoteAccess(() => current, db as any, async () => true);
  return { db, access, change: (c?: typeof current) => { current = c; } };
}
describe("current note scope", () => {
  it("denies a vault member even while unlocked, another account, and a missing note", async () => {
    const { db, access, change } = fixture();
    db.vaults.itemExists.mockResolvedValueOnce(true);
    expect(await access.inspect()).toBeUndefined();
    change({ userId: "b", noteId: "note" });
    expect(await access.inspect()).toBeUndefined();
    change();
    expect(await access.inspect()).toBeUndefined();
    change({ userId: "a", noteId: "note" });
    db.notes.note.mockResolvedValueOnce(undefined as any);
    expect(await access.inspect()).toBeUndefined();
  });
  it("creates a relation only on explicit apply and only for the original current note", async () => {
    const { access, db, change } = fixture();
    const key = (await access.inspect())!;
    expect(db.tags.add).not.toHaveBeenCalled();
    await access.attach(key, "家庭");
    expect(db.relations.add).toHaveBeenCalledWith({ type: "tag", id: "tag" }, { type: "note", id: "note" });
    change({ userId: "a", noteId: "different" });
    await expect(access.attach(key, "其他")).rejects.toThrow();
    expect(db.tags.add).toHaveBeenCalledTimes(1);
  });
  it("excludes local-only, readonly and newly vaulted notes", async () => {
    const { access, db } = fixture();
    const key = (await access.inspect())!;
    db.notes.note.mockResolvedValueOnce({ id: "note", localOnly: true, readonly: false });
    expect(await access.inspect()).toBeUndefined();
    db.notes.note.mockResolvedValueOnce({ id: "note", localOnly: false, readonly: true });
    expect(await access.inspect()).toBeUndefined();
    db.vaults.itemExists.mockResolvedValue(true);
    await expect(access.attach(key, "a")).rejects.toThrow();
    expect(db.tags.add).not.toHaveBeenCalled();
  });
});
