import { getFormattedReminderTime, usePromise } from "@notesnook/common";
import { getUpcomingSidebarReminders } from "@notesnook/core";
import { useThemeColors } from "@notesnook/theme";
import React, { useEffect, useState } from "react";
import { View } from "react-native";
import { db } from "../../common/database";
import AddReminder from "../../screens/add-reminder";
import Navigation from "../../services/navigation";
import { useReminderStore } from "../../stores/use-reminder-store";
import { useUserStore } from "../../stores/use-user-store";
import { AppFontSize } from "../../utils/size";
import { DefaultAppStyles } from "../../utils/styles";
import { Pressable } from "../ui/pressable";
import Paragraph from "../ui/typography/paragraph";

export function UpcomingReminders() {
  const { colors } = useThemeColors();
  const account = useUserStore((state) => state.user?.id);
  const revision = useReminderStore((state) => state.items);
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
    <View
      style={{
        marginTop: DefaultAppStyles.GAP,
        gap: DefaultAppStyles.GAP_SMALL
      }}
    >
      <Paragraph size={AppFontSize.sm}>近 30 天的提醒</Paragraph>
      {reminders.map(({ reminder }) => (
        <Pressable
          key={reminder.id}
          onPress={() => {
            Navigation.closeDrawer();
            AddReminder.present(reminder, undefined);
          }}
          style={{
            alignItems: "flex-start",
            paddingVertical: DefaultAppStyles.GAP_SMALL
          }}
        >
          <Paragraph numberOfLines={1}>{reminder.title}</Paragraph>
          <Paragraph color={colors.secondary.paragraph} size={AppFontSize.xs}>
            {getFormattedReminderTime(reminder, true)}
          </Paragraph>
        </Pressable>
      ))}
      {result.status === "fulfilled" && reminders.length === 0 ? (
        <Paragraph color={colors.secondary.paragraph} size={AppFontSize.xs}>
          暂无提醒
        </Paragraph>
      ) : null}
    </View>
  );
}
