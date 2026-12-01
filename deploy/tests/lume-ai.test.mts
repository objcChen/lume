import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  parseReply,
  matchTerms,
  isPlainNoteHtml
} from "../../packages/core/src/assistant/actions.ts";

test("accepts one explicit action with a reply", () => {
  assert.deepEqual(
    parseReply(
      '```json\n{"reply":"已准备","action":{"name":"rename_note","id":"n1","title":"新标题"}}\n```'
    ),
    {
      reply: "已准备",
      action: { name: "rename_note", id: "n1", title: "新标题" }
    }
  );
});

test("rejects unsupported actions, invalid types and extra fields", () => {
  for (const action of [
    { name: "delete_account" },
    { name: "read_note", id: [] },
    { name: "rename_note", id: "n1", title: "new", account: "x" },
    { name: "set_setting", key: "appLockEnabled", value: false },
    { name: "save_reminder", title: "午饭", date: "明天" }
  ])
    assert.throws(() => parseReply(JSON.stringify({ reply: "", action })));
});

test("matches Chinese and separated keywords in longer searchable text", () => {
  assert.equal(matchTerms("买菜\n家庭购买记录 11月", "买菜 记录"), true);
  assert.equal(matchTerms("家庭购买记录", "旅行"), false);
});

test("only permits global replacement of plain paragraph markup", () => {
  for (const html of ["", "<p>Tom &amp; Jerry</p><p><br></p>"])
    assert.equal(isPlainNoteHtml(html), true);
  for (const html of [
    "<p><strong>Bold</strong></p>",
    '<p style="text-align:center">Centered</p>',
    '<p><a href="https://example.test">Link</a></p>',
    '<p><img src="attachment"></p>',
    "<p>Text</p><ul><li>Item</li></ul>"
  ])
    assert.equal(isPlainNoteHtml(html), false);
});

test("reports the complete visible inventory and continues beyond the first eight notes", async () => {
  const { formatNoteList, requestedNoteList, noteSearchPage } = await import(
    "../../packages/core/src/assistant/actions.ts"
  );
  const notes = Array.from({ length: 47 }, (_, i) => ({
    title: `笔记 ${i + 1}`
  }));
  const query = [{ role: "user", text: "我有哪些笔记？" }];
  const choice = [
    ...query,
    { role: "assistant", text: "你想查看全部笔记，还是搜索某篇笔记？" },
    { role: "user", text: "全部" }
  ];
  const first = formatNoteList(notes, requestedNoteList(choice)!);
  assert.match(first, /共 47 篇/);
  assert.match(first, /40\. 笔记 40/);
  const next = requestedNoteList([
    ...choice,
    { role: "assistant", text: first },
    { role: "user", text: "下一页" }
  ]);
  assert.match(formatNoteList(notes, next!), /47\. 笔记 47/);
  assert.equal(requestedNoteList([{ role: "user", text: "全部" }]), undefined);
  assert.deepEqual(noteSearchPage(notes, 40), {
    total: 47,
    items: notes.slice(40),
    nextOffset: null
  });
  assert.equal(noteSearchPage(notes).nextOffset, 8);
  for (const offset of [-1, 0.5, "8"]) {
    assert.throws(() =>
      parseReply(
        JSON.stringify({
          reply: "",
          action: { name: "search_notes", query: "", offset }
        })
      )
    );
  }
});
