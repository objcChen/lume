import { getFormattedReminderTime, usePromise } from "@notesnook/common";
import { getUpcomingSidebarReminders } from "@notesnook/core";
import { Button, Flex, Text } from "@theme-ui/components";
import { useEffect, useState } from "react";
import { db } from "../../common/db";
import { ReminderPreviewDialog } from "../../dialogs/reminder-preview-dialog";
import { useStore as useReminderStore } from "../../stores/reminder-store";
import { useStore as useUserStore } from "../../stores/user-store";

export function UpcomingReminders() {
  const account = useUserStore((state) => state.user?.id);
  const revision = useReminderStore((state) => state.reminders);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const result = usePromise(
    async () => ({
      account,
      reminders: await db.reminders.active.items()
    }),
    [account, revision]
  );
  const reminders =
    result.status === "fulfilled" && result.value.account === account
      ? getUpcomingSidebarReminders(result.value.reminders, now)
      : [];

  return (
    <Flex sx={{ flexDirection: "column", gap: 1, mt: 2, px: 1 }}>
      <Text variant="body" sx={{ fontWeight: "medium" }}>
        近 30 天的提醒
      </Text>
      {reminders.map(({ reminder }) => (
        <Button
          key={reminder.id}
          variant="secondary"
          onClick={() => void ReminderPreviewDialog.show({ reminder })}
          sx={{
            display: "flex",
            flexDirection: "column",
            alignItems: "start",
            textAlign: "left",
            minWidth: 0
          }}
        >
          <Text
            variant="body"
            sx={{
              maxWidth: "100%",
              overflow: "hidden",
              whiteSpace: "nowrap",
              textOverflow: "ellipsis"
            }}
          >
            {reminder.title}
          </Text>
          <Text variant="subBody">
            {getFormattedReminderTime(reminder, true)}
          </Text>
        </Button>
      ))}
      {result.status === "fulfilled" && reminders.length === 0 ? (
        <Text variant="subBody">暂无提醒</Text>
      ) : null}
    </Flex>
  );
}
