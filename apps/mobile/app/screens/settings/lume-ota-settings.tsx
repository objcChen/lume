import { useThemeColors } from "@notesnook/theme";
import React, { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { getBuildNumber, getVersion } from "react-native-device-info";
import { presentDialog } from "../../components/dialog/functions";
import { Button } from "../../components/ui/button";
import { Notice } from "../../components/ui/notice";
import Heading from "../../components/ui/typography/heading";
import Paragraph from "../../components/ui/typography/paragraph";
import { ToastManager } from "../../services/event-manager";
import {
  applyStagedRnOta,
  checkLumeUpdate,
  clearOtaFailedIds,
  refreshLumeOtaStatus,
  rollbackAllOtaToBuiltin,
  useLumeOta
} from "../../services/lume-update";
import { useEditorSourceStore } from "../editor/source";
import { AppFontSize, defaultBorderRadius } from "../../utils/size";
import { DefaultAppStyles } from "../../utils/styles";

function statusLabel(status?: string) {
  if (status === "verified") return "已验证";
  if (status === "pending") return "待验证";
  return "内置版本";
}

function InfoRow({ label, value }: { label: string; value: string }) {
  const { colors } = useThemeColors();
  return (
    <View
      style={{
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "flex-start",
        gap: 12,
        paddingVertical: 6
      }}
    >
      <Paragraph size={AppFontSize.sm} color={colors.secondary.paragraph}>
        {label}
      </Paragraph>
      <Paragraph
        size={AppFontSize.sm}
        color={colors.primary.heading}
        style={{ flexShrink: 1, textAlign: "right" }}
      >
        {value}
      </Paragraph>
    </View>
  );
}

export function LumeOtaSettings() {
  const { colors } = useThemeColors();
  const { supported, status, checking, lastCheckedAt, lastError } =
    useLumeOta();
  const editorSource = useEditorSourceStore((s) => s.source);
  const [rollingBack, setRollingBack] = useState(false);

  useEffect(() => {
    void refreshLumeOtaStatus();
  }, []);

  const hasAnyOta = Boolean(
    status?.rn.activeBundleId ||
      status?.rn.stagedBundleId ||
      status?.editor.activeBundleId ||
      editorSource.isOta
  );
  const hasFailedIds = Boolean(
    (status?.rn.failedBundleIds.length ?? 0) > 0 ||
      (status?.editor.failedBundleIds.length ?? 0) > 0
  );
  const hasStagedRn = Boolean(status?.rn.stagedBundleId);

  const lastCheckedText = lastCheckedAt
    ? new Date(lastCheckedAt).toLocaleString()
    : "尚未检查";

  return (
    <ScrollView
      contentContainerStyle={{
        paddingHorizontal: DefaultAppStyles.GAP,
        paddingVertical: DefaultAppStyles.GAP_VERTICAL,
        gap: 14
      }}
    >
      {!supported ? (
        <Notice
          type="information"
          text="当前原生安装包版本暂不支持热更新，请先通过「检查更新」升级至最新原生版本。"
        />
      ) : null}

      <View
        style={{
          padding: 14,
          borderRadius: defaultBorderRadius,
          backgroundColor: colors.secondary.background,
          gap: 4
        }}
      >
        <Heading size={AppFontSize.sm} style={{ marginBottom: 4 }}>
          版本与运行时信息
        </Heading>
        <InfoRow
          label="原生版本"
          value={`${status?.appVersion || getVersion()} (${status?.versionCode || getBuildNumber()})`}
        />
        <InfoRow
          label="运行时指纹"
          value={status?.runtimeFingerprint || "未启用"}
        />
        <InfoRow
          label="Hermes 字节码"
          value={
            status?.hermesBytecodeVersion
              ? `v${status.hermesBytecodeVersion}`
              : "-"
          }
        />
        <InfoRow
          label="清单修订号"
          value={status ? `#${status.lastSeenRevision}` : "-"}
        />
        <InfoRow label="上次检查" value={lastCheckedText} />
      </View>

      <View
        style={{
          padding: 14,
          borderRadius: defaultBorderRadius,
          backgroundColor: colors.secondary.background,
          gap: 4
        }}
      >
        <Heading size={AppFontSize.sm} style={{ marginBottom: 4 }}>
          当前热更新状态
        </Heading>
        <InfoRow
          label="应用热更新"
          value={
            status?.rn.activeVersion
              ? `${status.rn.activeVersion} (${statusLabel(status.rn.status)})`
              : "内置版本"
          }
        />
        {status?.rn.stagedVersion ? (
          <InfoRow
            label="待生效热更新"
            value={`${status.rn.stagedVersion} (重启生效)`}
          />
        ) : null}
        <InfoRow
          label="编辑器热更新"
          value={
            status?.editor.activeVersion
              ? `${status.editor.activeVersion} (${statusLabel(status.editor.status)})`
              : "内置版本"
          }
        />
        <InfoRow
          label="编辑器加载源"
          value={
            editorSource.isOta
              ? `热更新 (${editorSource.otaId ?? "active"})`
              : editorSource.pendingSwap
                ? "内置（退出编辑后切换热更）"
                : "内置资源"
          }
        />
        {status?.rn.lastRollbackReason ? (
          <InfoRow label="最近回退原因" value={status.rn.lastRollbackReason} />
        ) : null}
        {lastError ? (
          <InfoRow label="最近错误" value={lastError} />
        ) : null}
      </View>

      <View style={{ gap: 10 }}>
        <Button
          type="accent"
          width="100%"
          loading={checking}
          title="检查更新"
          onPress={() => void checkLumeUpdate(true)}
        />

        {hasStagedRn ? (
          <Button
            type="secondary"
            width="100%"
            title={`立即重启应用（生效 ${status?.rn.stagedVersion}）`}
            onPress={() => void applyStagedRnOta()}
          />
        ) : null}

        {hasFailedIds ? (
          <Button
            type="secondary"
            width="100%"
            title="重置已拦截的失败热更记录"
            onPress={async () => {
              await clearOtaFailedIds();
              ToastManager.show({
                type: "success",
                message: "已清除失败记录，可重新检查更新"
              });
            }}
          />
        ) : null}

        <Button
          type="error"
          width="100%"
          disabled={!supported || !hasAnyOta || rollingBack}
          loading={rollingBack}
          title="回退内置版本"
          onPress={() => {
            presentDialog({
              title: "回退到内置版本",
              paragraph:
                "将清除已下载的应用与编辑器热更新包并重启 Lume，不会影响本地笔记与同步数据。",
              positiveType: "errorShade",
              positiveText: "确认回退并重启",
              negativeText: "取消",
              positivePress: async () => {
                setRollingBack(true);
                try {
                  await rollbackAllOtaToBuiltin();
                } catch (e) {
                  setRollingBack(false);
                  ToastManager.error(e as Error, "回退失败");
                }
                return true;
              }
            });
          }}
        />
      </View>
    </ScrollView>
  );
}

export default LumeOtaSettings;
