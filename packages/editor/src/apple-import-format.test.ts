import { DOMParser, DOMSerializer } from "@tiptap/pm/model";
import { expect, test } from "vitest";
import { createTiptapSchema } from "./index.js";

test("round-trips imported line breaks, blank lines, and inline formatting", () => {
  const schema = createTiptapSchema({});
  const source = document.createElement("div");
  source.innerHTML = "<div>第一行<br><strong>第二行</strong><br><br>第四行</div>";
  const output = document.createElement("div");
  const note = DOMParser.fromSchema(schema).parse(source);
  output.append(DOMSerializer.fromSchema(schema).serializeFragment(note.content));
  expect(output.innerHTML).toContain("第一行<br><strong>第二行</strong><br><br>第四行");
});
