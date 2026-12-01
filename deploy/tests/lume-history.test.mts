import assert from "node:assert/strict";
import { test } from "node:test";
import { groupAssistantMessages } from "../../packages/core/src/assistant-history.ts";

test("messages from separate devices merge without dropping sessions or replaying actions", () => {
  const records = [
    {
      id: "3",
      value: JSON.stringify({
        session: "first",
        role: "assistant",
        text: "答复",
        at: 3,
        action: { name: "delete" }
      })
    },
    {
      id: "2",
      value: JSON.stringify({
        session: "second",
        role: "user",
        text: "另一台设备",
        at: 2
      })
    },
    {
      id: "1",
      value: JSON.stringify({
        session: "first",
        role: "user",
        text: "第一条问题",
        at: 1
      })
    },
    { id: "bad", value: "invalid" }
  ];
  assert.deepEqual(groupAssistantMessages(records), [
    {
      id: "first",
      title: "第一条问题",
      updatedAt: 3,
      messages: [
        { role: "user", text: "第一条问题" },
        { role: "assistant", text: "答复" }
      ]
    },
    {
      id: "second",
      title: "另一台设备",
      updatedAt: 2,
      messages: [{ role: "user", text: "另一台设备" }]
    }
  ]);
});
