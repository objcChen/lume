import {
  parseNoteAssistantReply,
  safeAssistantHtml
} from "./note-assistant-format";

test("preserves supported format and removes executable markup, links and media", () => {
  const html = safeAssistantHtml(
    '<h2 onclick="alert(1)" style="text-align:center;background:url(https://invalid.example)">计划</h2><ul><li><b>事项</b></li></ul><a href="javascript:alert(1)">文字</a><img src="https://invalid.example/pixel"><script>bad()</script>'
  );
  expect(html).toBe(
    '<h2 style="text-align: center;">计划</h2><ul><li><b>事项</b></li></ul>文字'
  );
});

test("does not mistake rejected markup for a request to clear the note", () => {
  expect(() =>
    parseNoteAssistantReply(
      '{"reply":"操作","html":"<img src="https://invalid.example/pixel">"}'
    )
  ).toThrow();
  expect(parseNoteAssistantReply('{"reply":"摘要"}').html).toBeUndefined();
});
