import { useThemeColors } from "@notesnook/theme";
import React from "react";
import { TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  applyStagedRnOta,
  dismissOtaBanner,
  useLumeOta,
  useLumeUpdate
} from "../services/lume-update";
import { useUserStore } from "../stores/use-user-store";
import { AppFontSize, defaultBorderRadius } from "../utils/size";
import AppIcon from "./ui/AppIcon";
import { Button } from "./ui/button";
import Paragraph from "./ui/typography/paragraph";

export function LumeOtaBanner() {
  const stagedNotice = useLumeOta((state) => state.stagedNotice);
  const pendingModal = useLumeUpdate((state) => state.pending);
  const appLocked = useUserStore((state) => state.appLocked);
  const { colors } = useThemeColors();
  const insets = useSafeAreaInsets();

  if (
    !stagedNotice ||
    stagedNotice.dismissed ||
    stagedNotice.mandatory ||
    pendingModal ||
    appLocked
  ) {
    return null;
  }

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 12,
        right: 12,
        bottom: Math.max(insets.bottom, 12) + 12,
        zIndex: 900
      }}
    >
      <View
        testID="lume-ota-banner"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderRadius: defaultBorderRadius * 1.5,
          backgroundColor: colors.primary.background,
          borderWidth: 1,
          borderColor: colors.primary.border,
          shadowColor: "#000",
          shadowOffset: { width: 0, height: 4 },
          shadowOpacity: 0.16,
          shadowRadius: 8,
          elevation: 6,
          gap: 10
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Paragraph
            size={AppFontSize.sm}
            color={colors.primary.heading}
            style={{ fontWeight: "600" }}
            numberOfLines={1}
          >
            {`Lume 热更新 ${stagedNotice.version} 已就绪`}
          </Paragraph>
          <Paragraph
            size={AppFontSize.xs}
            color={colors.secondary.paragraph}
            numberOfLines={1}
          >
            {stagedNotice.notes || "重启应用后即可生效"}
          </Paragraph>
        </View>

        <Button
          title="立即重启"
          type="accent"
          height={32}
          fontSize={AppFontSize.xs}
          style={{ paddingHorizontal: 12 }}
          onPress={() => void applyStagedRnOta()}
        />

        <TouchableOpacity
          accessibilityLabel="稍后重启"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          onPress={dismissOtaBanner}
        >
          <AppIcon name="close" size={18} color={colors.secondary.icon} />
        </TouchableOpacity>
      </View>
    </View>
  );
}
