import { expect, test } from "vitest";
import { noteTest, TEST_NOTE } from "./utils/index.js";
import { familyNoteAccess } from "../../common/src/utils/family-tags.js";

test("labels use the active account and idempotent native relations in SQLite", async () => {
  const {db, id} = await noteTest();
  const other = (await db.notes.add(TEST_NOTE))!;
  await db.kv().write("user", {id:"synthetic-family-member"} as any);
  const access = familyNoteAccess(() => ({userId:"synthetic-family-member",noteId:id}), db, async () => true);
  const scope = (await access.inspect())!;
  expect(scope).toBeTruthy();
  expect(await db.notes.tags(id)).toHaveLength(0);
  await access.attach(scope,"家务");
  await access.attach(scope,"家务");
  expect((await db.notes.tags(id)).map(t=>t.title)).toEqual(["家务"]);
  expect(await db.notes.tags(other)).toHaveLength(0);
  const vault = await db.vaults.add({title:"Private vault"});
  await db.relations.add({id:vault,type:"vault"},{id,type:"note"});
  expect(await access.inspect()).toBeUndefined();
  await expect(access.attach(scope,"不应创建")).rejects.toThrow();
  expect(await db.tags.find("不应创建")).toBeFalsy();
});
