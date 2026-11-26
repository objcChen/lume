import type { Database } from "@notesnook/core";

export type FamilyNoteContext = { userId: string; noteId: string };
export type NoteModel = { provider: string; model: string; base: string };
export type NoteModelAction = "rewrite" | "tags";
export type NoteModelReply = { text: string } | { error: string };
export type FamilyNoteAccess = {
  inspect(): Promise<string | undefined>;
  attach(expected: string, tag: string): Promise<boolean>;
  models?(): Promise<{ main?: NoteModel; light?: NoteModel }>;
  generate?(scope: string, action: NoteModelAction, input: string, expected: NoteModel): Promise<NoteModelReply>;
};

export function isFamilyTag(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 40 &&
    value.trim() === value && /^[\p{L}\p{M}\p{N} _-]+$/u.test(value);
}

export function familyNoteAccess(
  current: () => FamilyNoteContext | undefined,
  db: Database,
  canCreate: () => Promise<boolean>
): FamilyNoteAccess {
  const key = (c?: FamilyNoteContext) => c && JSON.stringify([c.userId, c.noteId]);
  async function inspect(store: Database = db) {
    const c = current();
    if (!c || (await store.user.getUser())?.id !== c.userId) return;
    const note = await store.notes.note(c.noteId);
    if (!note || note.id !== c.noteId || note.readonly || note.localOnly ||
        note.locked || note.conflicted || await store.vaults.itemExists(note)) return;
    const result = key(c);
    return result === key(current()) ? result : undefined;
  }
  return {
    inspect: () => inspect(),
    async attach(expected, tag) {
      if (!expected || !isFamilyTag(tag) || expected !== await inspect()) throw new Error("笔记不可用。");
      const mayCreate = await canCreate();
      return db.transaction(async tx => {
        if (expected !== await inspect(tx)) throw new Error("笔记已变化。");
        const existing = await tx.tags.find(tag);
        if (!existing && !mayCreate) throw new Error("当前账号无法新建标签。");
        const id = existing?.id || await tx.tags.add({ title: tag });
        const c = current();
        if (!id || !c || key(c) !== expected) throw new Error("笔记已变化。");
        await tx.relations.add({ type: "tag", id }, { type: "note", id: c.noteId });
        if (key(current()) !== expected) throw new Error("笔记已变化。");
        return true;
      });
    }
  };
}
