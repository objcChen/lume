import { useThemeColors } from "@notesnook/theme";
import React from "react";
import { Alert, Linking, Modal, Platform, View } from "react-native";
import {
  dismissLumeUpdate,
  startLumeUpdate,
  useLumeUpdate
} from "../services/lume-update";
import { useUserStore } from "../stores/use-user-store";
import { LUME_RELEASE_ORIGIN } from "../utils/lume-release";
import { NotesnookModule } from "../utils/notesnook-module";
import { Button } from "./ui/button";
import Heading from "./ui/typography/heading";
import Paragraph from "./ui/typography/paragraph";

const android = Platform.OS === "android";

export function LumeUpdateDialog() {
  const pending = useLumeUpdate((state) => state.pending);
  const appLocked = useUserStore((state) => state.appLocked);
  const { colors } = useThemeColors();
  if (!pending || appLocked) return null;

  const megabytes = (bytes: number) => (bytes / 1024 ** 2).toFixed(1);

  if (pending.kind === "ota") {
    const { phase, version, notes, mandatory, size } = pending;
    const received = phase === "downloading" ? pending.received : 0;
    const percent =
      size > 0 ? Math.min(100, Math.floor((received / size) * 100)) : 0;
    const busy = phase === "downloading" || phase === "verifying";
    const canDismiss = !busy && !(mandatory && phase === "ready");

    const description =
      phase === "downloading"
        ? `正在下载热更新 ${percent}% · ${megabytes(received)} / ${megabytes(size)} MB`
        : phase === "verifying"
          ? "正在校验并应用热更新…"
          : phase === "ready"
            ? notes
              ? `${notes}\n重启 Lume 后生效。`
              : "热更新已就绪，重启 Lume 后即可生效。"
            : pending.error
              ? `热更新未完成：${pending.error}`
              : "热更新下载或校验失败，请重试。";

    return (
      <Modal
        transparent
        onRequestClose={() => {
          if (canDismiss) dismissLumeUpdate();
        }}
      >
        <View
          accessibilityViewIsModal
          style={{
            flex: 1,
            justifyContent: "center",
            alignItems: "center",
            backgroundColor: "rgba(0, 0, 0, 0.45)",
            padding: 20
          }}
        >
          <View
            style={{
              width: "100%",
              maxWidth: 420,
              padding: 20,
              borderRadius: 16,
              gap: 12,
              backgroundColor: colors.primary.background
            }}
          >
            <Heading testID="lume-update-title">
              {`Lume 热更新 ${version}`}
            </Heading>
            <Paragraph
              accessibilityLiveRegion="polite"
              testID="lume-update-status"
            >
              {description}
            </Paragraph>
            {phase === "downloading" && (
              <View
                accessibilityRole="progressbar"
                accessibilityValue={{ min: 0, max: 100, now: percent }}
                style={{
                  height: 6,
                  borderRadius: 6,
                  overflow: "hidden",
                  backgroundColor: colors.secondary.background
                }}
              >
                <View
                  style={{
                    height: "100%",
                    width: `${percent}%`,
                    backgroundColor: colors.primary.accent
                  }}
                />
              </View>
            )}
            {!busy && (
              <>
                <Button
                  title={phase === "failed" ? "重试" : "立即重启生效"}
                  type="accent"
                  onPress={() => void startLumeUpdate()}
                />
                {canDismiss && (
                  <Button
                    title="稍后"
                    type="plain"
                    onPress={dismissLumeUpdate}
                  />
                )}
              </>
            )}
          </View>
        </View>
      </Modal>
    );
  }

  const { release, phase } = pending;
  const received = phase === "downloading" ? pending.received : 0;
  const percent = Math.min(100, Math.floor((received / release.size) * 100));
  const busy =
    phase === "downloading" || phase === "verifying" || phase === "opening";

  const description = {
    available: android
      ? `构建 ${release.build}。下载完成后，请在系统安装界面确认更新。`
      : `构建 ${release.build}。在 Safari 下载 IPA 到「文件」，使用原签名配置自签后安装。`,
    downloading: `正在下载 ${percent}% · ${megabytes(received)} / ${megabytes(release.size)} MB`,
    verifying: "正在校验安装包…",
    opening: "正在打开下载…",
    permission: "安装包已下载。请允许 Lume 安装未知应用，返回后点「继续安装」。",
    failed: android
      ? "下载或安装未完成。请重试，或到官网下载。"
      : "无法打开下载链接。请重试，或在 Safari 打开 Lume 官网。"
  }[phase];

  return (
    <Modal transparent onRequestClose={dismissLumeUpdate}>
      <View
        accessibilityViewIsModal
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          backgroundColor: "rgba(0, 0, 0, 0.45)",
          padding: 20
        }}
      >
        <View
          style={{
            width: "100%",
            maxWidth: 420,
            padding: 20,
            borderRadius: 16,
            gap: 12,
            backgroundColor: colors.primary.background
          }}
        >
          <Heading testID="lume-update-title">
            {`Lume ${release.version} 有更新`}
          </Heading>
          <Paragraph accessibilityLiveRegion="polite" testID="lume-update-status">
            {description}
          </Paragraph>
          {phase === "downloading" && (
            <View
              accessibilityRole="progressbar"
              accessibilityValue={{ min: 0, max: 100, now: percent }}
              style={{
                height: 6,
                borderRadius: 6,
                overflow: "hidden",
                backgroundColor: colors.secondary.background
              }}
            >
              <View
                style={{
                  height: "100%",
                  width: `${percent}%`,
                  backgroundColor: colors.primary.accent
                }}
              />
            </View>
          )}
          {phase === "permission" && (
            <Button
              title="开启安装权限"
              type="secondary"
              onPress={() =>
                void NotesnookModule.openPackageInstallSettings().catch(() => {
                  Alert.alert(
                    "无法打开安装权限设置",
                    "请在系统设置中允许 Lume 安装未知应用。"
                  );
                })
              }
            />
          )}
          {phase === "failed" && (
            <Button
              title="打开官网"
              type="secondary"
              onPress={() =>
                void Linking.openURL(LUME_RELEASE_ORIGIN).catch(() => {})
              }
            />
          )}
          {!busy && (
            <>
              <Button
                title={
                  phase === "permission"
                    ? "继续安装"
                    : phase === "failed"
                      ? "重试"
                      : android
                        ? "下载并安装"
                        : "下载 IPA"
                }
                type="accent"
                onPress={() => void startLumeUpdate()}
              />
              <Button title="稍后" type="plain" onPress={dismissLumeUpdate} />
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}
