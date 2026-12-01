import { useThemeColors } from "@notesnook/theme";
import { useFocusEffect } from "@react-navigation/native";
import {
  errorCodes,
  isErrorWithCode,
  keepLocalCopy,
  pick
} from "@react-native-documents/picker";
import React, { useCallback, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View
} from "react-native";
import BlobUtil from "react-native-blob-util";
import { openPicker } from "react-native-image-crop-picker";
import Icon from "react-native-vector-icons/MaterialCommunityIcons";
import { Button } from "../../components/ui/button";
import { ToastManager } from "../../services/event-manager";
import {
  clipboardResource,
  clipboardUrl,
  configureClipboard,
  getClipboardSession,
  hasClipboardCredentials,
  openClipboardShortcut,
  transferClipboard
} from "../../services/lume-clipboard";
import {
  checkClipboardFileSize,
  getClipboardItem,
  localFileName,
  saveClipboardFile,
  uploadClipboardFile,
  withSystemPicker,
  type ClipboardFileSource,
  type ClipboardItem
} from "../../services/lume-clipboard-files";
import { useUserStore } from "../../stores/use-user-store";
import { DefaultAppStyles } from "../../utils/styles";

function filePath(uri: string) {
  return uri.startsWith("file://") ? decodeURIComponent(uri.slice(7)) : uri;
}

function formatFileSize(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatTime(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function selectFile(
  source: "gallery" | "files"
): Promise<ClipboardFileSource & { temporary?: boolean }> {
  if (source === "gallery") {
    const media = await withSystemPicker(() =>
      openPicker({
        mediaType: "any",
        multiple: false,
        cropping: false,
        compressImageQuality: 1,
        compressVideoPreset: "Passthrough"
      })
    );
    checkClipboardFileSize(media.size);
    const path = filePath(media.path);
    const name = localFileName(
      media.filename || path.split("/").pop() || "media"
    );
    return { name, path, mimeType: media.mime || "application/octet-stream" };
  }
  const [doc] = await withSystemPicker(() =>
    pick({ mode: "import", allowMultiSelection: false })
  );
  if (doc.size != null) checkClipboardFileSize(doc.size);
  const name = localFileName(doc.name || "clipboard-file");
  const [copy] = await keepLocalCopy({
    files: [{ uri: doc.uri, fileName: name }],
    destination: "cachesDirectory"
  });
  if (copy.status !== "success") throw new Error("无法读取选中的文件");
  return {
    name,
    mimeType: doc.type || "application/octet-stream",
    path: filePath(copy.localUri),
    temporary: true
  };
}

function isCancelled(error: unknown) {
  return (
    isErrorWithCode(error) &&
    (error.code === errorCodes.OPERATION_CANCELED ||
      error.code === "E_PICKER_CANCELLED")
  );
}

export default function ClipboardSettings() {
  const owner = useUserStore((s) =>
    s.appLocked || s.isLoggingOut ? undefined : s.user?.id
  );
  return <ClipboardPage key={owner || "signed-out"} owner={owner} />;
}

function ClipboardPage({ owner }: { owner?: string }) {
  const { colors } = useThemeColors();
  const [enabled, setEnabled] = useState(false);
  const [item, setItem] = useState<ClipboardItem | null>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [progress, setProgress] = useState<number>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const current = useRef<AbortController | null>(null);

  const reload = useCallback(
    async (signal: AbortSignal) => {
      const configured = !!owner && (await hasClipboardCredentials());
      if (signal.aborted) return;
      setEnabled(configured);
      const latest = configured
        ? await getClipboardItem(await getClipboardSession())
        : null;
      if (!signal.aborted) setItem(latest);
    },
    [owner]
  );

  const run = useCallback(
    async (
      label: string,
      work?: (signal: AbortSignal) => Promise<void>,
      success?: string
    ) => {
      if (current.current) return;
      const operation = new AbortController();
      current.current = operation;
      setBusy(label);
      setError("");
      setProgress(undefined);
      try {
        if (work) await work(operation.signal);
        if (operation.signal.aborted) return;
        if (success) ToastManager.show({ type: "success", message: success });
        await reload(operation.signal);
      } catch (cause) {
        if (!isCancelled(cause) && !operation.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "剪贴板操作失败");
        }
      } finally {
        if (current.current === operation) {
          current.current = null;
          setBusy("");
          setProgress(undefined);
        }
      }
    },
    [reload]
  );

  useFocusEffect(
    useCallback(() => {
      void run("刷新");
      return () => {
        current.current?.abort();
        current.current = null;
      };
    }, [run])
  );

  const configure = (
    action: Parameters<typeof configureClipboard>[0],
    label: string
  ) => void run(label, () => configureClipboard(action), label);

  const confirm = (action: "reset" | "revoke") => {
    const label = action === "reset" ? "重置凭据" : "吊销凭据";
    Alert.alert(label, "所有已配置的设备和快捷指令都会失去原凭据的访问权限。", [
      { text: "取消", style: "cancel" },
      {
        text: label,
        style: "destructive",
        onPress: () =>
          configure(
            action,
            action === "reset" ? "已重置，请将新凭据导入其他设备" : "凭据已吊销"
          )
      }
    ]);
  };

  const confirmClear = () => {
    Alert.alert("清空云端剪贴板", "所有设备上的云端内容都会被清空。", [
      { text: "取消", style: "cancel" },
      {
        text: "清空",
        style: "destructive",
        onPress: () =>
          void run(
            "清空",
            async () => {
              await clipboardResource(await getClipboardSession(), "DELETE");
            },
            "云端剪贴板已清空"
          )
      }
    ]);
  };

  const upload = (source: "gallery" | "files") =>
    void run(
      "上传",
      async (signal) => {
        const session = await getClipboardSession();
        const file = await selectFile(source);
        try {
          await uploadClipboardFile(session, file, {
            signal,
            progress: setProgress
          });
        } finally {
          if (file.temporary)
            await BlobUtil.fs.unlink(file.path).catch(() => {});
        }
      },
      "已上传到跨端剪贴板"
    );

  const disabled = !!busy || !owner;

  return (
    <ScrollView
      contentContainerStyle={styles.container}
      showsVerticalScrollIndicator={false}
    >
      {!owner && (
        <View
          style={[
            styles.card,
            styles.rowCenter,
            {
              backgroundColor: colors.secondary.background,
              borderColor: colors.primary.border
            }
          ]}
        >
          <Icon
            name="lock-outline"
            size={18}
            color={colors.secondary.paragraph}
          />
          <Text
            style={[styles.bodyText, { color: colors.secondary.paragraph }]}
          >
            请先解锁并登录 Lume 账号
          </Text>
        </View>
      )}

      {error ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.errorBanner,
            {
              backgroundColor: colors.error.shade,
              borderColor: colors.error.accent
            }
          ]}
        >
          <Icon
            name="alert-circle-outline"
            size={16}
            color={colors.error.paragraph}
          />
          <Text
            style={[styles.errorText, { color: colors.error.paragraph }]}
          >
            {error}
          </Text>
        </View>
      ) : null}

      {enabled && (
        <>
          {/* Cloud preview hero card */}
          <View
            style={[
              styles.card,
              {
                backgroundColor: colors.secondary.background,
                borderColor: colors.primary.border
              }
            ]}
          >
            <View style={styles.cardHeader}>
              <View style={styles.rowCenter}>
                <View
                  style={[
                    styles.badgeIcon,
                    { backgroundColor: colors.primary.shade }
                  ]}
                >
                  <Icon
                    name={
                      item?.kind === "file"
                        ? "file-document-outline"
                        : "clipboard-text-outline"
                    }
                    size={16}
                    color={colors.primary.accent}
                  />
                </View>
                <Text
                  style={[styles.cardTitle, { color: colors.primary.heading }]}
                >
                  {item?.kind === "file" ? "云端文件" : "云端最新内容"}
                </Text>
              </View>
              <View style={styles.iconActions}>
                <TouchableOpacity
                  accessibilityLabel="刷新"
                  disabled={disabled}
                  onPress={() => void run("刷新")}
                  style={[
                    styles.iconBtn,
                    { backgroundColor: colors.primary.background }
                  ]}
                >
                  <Icon
                    name="refresh"
                    size={17}
                    color={colors.primary.icon}
                  />
                </TouchableOpacity>
                {item && (
                  <TouchableOpacity
                    accessibilityLabel="清空云端剪贴板"
                    disabled={disabled}
                    onPress={confirmClear}
                    style={[
                      styles.iconBtn,
                      { backgroundColor: colors.primary.background }
                    ]}
                  >
                    <Icon
                      name="trash-can-outline"
                      size={17}
                      color={colors.error.icon}
                    />
                  </TouchableOpacity>
                )}
              </View>
            </View>

            <View
              style={[
                styles.previewBox,
                {
                  backgroundColor: colors.primary.background,
                  borderColor: colors.primary.border
                }
              ]}
            >
              {item === undefined ? (
                <View style={styles.rowCenter}>
                  <ActivityIndicator
                    size="small"
                    color={colors.primary.accent}
                  />
                  <Text
                    style={[
                      styles.mutedText,
                      { color: colors.secondary.paragraph }
                    ]}
                  >
                    正在读取云端剪贴板…
                  </Text>
                </View>
              ) : item === null ? (
                <Text
                  style={[
                    styles.mutedText,
                    { color: colors.secondary.paragraph }
                  ]}
                >
                  云端剪贴板为空，点击下方「推送本机文本」即可同步
                </Text>
              ) : item.kind === "text" ? (
                <Text
                  selectable
                  numberOfLines={6}
                  style={[
                    styles.previewText,
                    { color: colors.primary.paragraph }
                  ]}
                >
                  {item.content}
                </Text>
              ) : (
                <View style={styles.fileRow}>
                  <Icon
                    name="file-outline"
                    size={22}
                    color={colors.primary.accent}
                  />
                  <View style={styles.fileMeta}>
                    <Text
                      numberOfLines={2}
                      style={[
                        styles.fileName,
                        { color: colors.primary.heading }
                      ]}
                    >
                      {item.name}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.metaText,
                        { color: colors.secondary.paragraph }
                      ]}
                    >
                      {`${item.mimeType} · ${formatFileSize(item.size)}`}
                    </Text>
                  </View>
                </View>
              )}
            </View>

            {item && (
              <View style={styles.metaRow}>
                <Icon
                  name="devices"
                  size={13}
                  color={colors.secondary.paragraph}
                />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.metaText,
                    { color: colors.secondary.paragraph }
                  ]}
                >
                  {[item.deviceName || "未知设备", formatTime(item.updatedAt)]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
            )}

            {busy ? (
              <View style={styles.progressWrap} accessibilityLiveRegion="polite">
                <View style={styles.rowBetween}>
                  <Text
                    style={[
                      styles.metaText,
                      { color: colors.primary.accent, fontWeight: "600" }
                    ]}
                  >
                    {busy}中{progress === undefined ? "…" : ` ${progress}%`}
                  </Text>
                </View>
                {progress !== undefined && (
                  <View
                    style={[
                      styles.progressTrack,
                      { backgroundColor: colors.primary.border }
                    ]}
                  >
                    <View
                      style={[
                        styles.progressFill,
                        {
                          backgroundColor: colors.primary.accent,
                          width: `${Math.min(100, Math.max(4, progress))}%`
                        }
                      ]}
                    />
                  </View>
                )}
              </View>
            ) : null}
          </View>

          {/* Primary transfer actions */}
          <View style={styles.actionsGroup}>
            {item?.kind === "file" && (
              <Button
                title="保存文件到…"
                icon="download"
                type="accent"
                height={46}
                width="100%"
                disabled={disabled}
                style={styles.roundedBtn}
                onPress={() =>
                  void run(
                    "下载",
                    async (signal) =>
                      saveClipboardFile(await getClipboardSession(), item, {
                        signal,
                        progress: setProgress
                      }),
                    "文件已保存"
                  )
                }
              />
            )}
            {item?.kind === "text" && (
              <Button
                title="复制云端文本"
                icon="content-copy"
                type="accent"
                height={46}
                width="100%"
                disabled={disabled}
                style={styles.roundedBtn}
                onPress={() =>
                  void run(
                    "复制",
                    () => transferClipboard("pull"),
                    "已复制到本机剪贴板"
                  )
                }
              />
            )}

            <View style={styles.twoColRow}>
              <View style={styles.col}>
                <Button
                  title="推送剪贴板"
                  icon="cloud-upload-outline"
                  type="secondary"
                  height={44}
                  width="100%"
                  disabled={disabled}
                  style={styles.roundedBtn}
                  onPress={() =>
                    void run(
                      "推送",
                      () => transferClipboard("push"),
                      "已推送到云端"
                    )
                  }
                />
              </View>
              <View style={styles.col}>
                <Button
                  title="相册图/视频"
                  icon="image-outline"
                  type="secondary"
                  height={44}
                  width="100%"
                  disabled={disabled}
                  style={styles.roundedBtn}
                  onPress={() => upload("gallery")}
                />
              </View>
            </View>

            <Button
              title="选择文件上传"
              icon="file-upload-outline"
              type="secondary"
              height={42}
              width="100%"
              disabled={disabled}
              style={styles.roundedBtn}
              onPress={() => upload("files")}
            />
          </View>
        </>
      )}

      {/* Credentials & shortcuts section */}
      <View
        style={[
          styles.sectionCard,
          {
            backgroundColor: colors.secondary.background,
            borderColor: colors.primary.border
          }
        ]}
      >
        {enabled && (
          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => setSettingsOpen(!settingsOpen)}
            style={styles.sectionHeader}
          >
            <View style={styles.rowCenter}>
              <Icon
                name="key-variant"
                size={16}
                color={colors.secondary.paragraph}
              />
              <Text
                style={[styles.sectionTitle, { color: colors.primary.heading }]}
              >
                设备凭据与快捷入口
              </Text>
            </View>
            <Icon
              name={settingsOpen ? "chevron-up" : "chevron-down"}
              size={20}
              color={colors.secondary.paragraph}
            />
          </TouchableOpacity>
        )}

        {(!enabled || settingsOpen) && (
          <View
            style={[
              styles.sectionBody,
              enabled && {
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: colors.primary.border
              }
            ]}
          >
            <Text
              style={[styles.hintText, { color: colors.secondary.paragraph }]}
            >
              单槽覆盖模式，默认 24 小时自动过期，单个文件上限 100 MiB。
            </Text>

            <View style={styles.twoColRow}>
              <View style={styles.col}>
                {!enabled ? (
                  <Button
                    title="首次启用"
                    icon="check-circle-outline"
                    type="accent"
                    height={42}
                    width="100%"
                    disabled={disabled}
                    style={styles.roundedBtn}
                    onPress={() => configure("create", "已启用跨端剪贴板")}
                  />
                ) : (
                  <Button
                    title="复制凭据"
                    icon="content-copy"
                    type="accent"
                    height={42}
                    width="100%"
                    disabled={disabled}
                    style={styles.roundedBtn}
                    onPress={() => configure("copy", "凭据已复制")}
                  />
                )}
              </View>
              <View style={styles.col}>
                <Button
                  title="导入凭据"
                  icon="import"
                  type="secondary"
                  height={42}
                  width="100%"
                  disabled={disabled}
                  style={styles.roundedBtn}
                  onPress={() => configure("import", "本机已连接")}
                />
              </View>
            </View>

            <View style={styles.twoColRow}>
              <View style={styles.col}>
                <Button
                  title="重置凭据"
                  type="errorShade"
                  height={40}
                  width="100%"
                  disabled={disabled}
                  style={styles.roundedBtn}
                  onPress={() => confirm("reset")}
                />
              </View>
              <View style={styles.col}>
                <Button
                  title="吊销凭据"
                  type="errorShade"
                  height={40}
                  width="100%"
                  disabled={disabled}
                  style={styles.roundedBtn}
                  onPress={() => confirm("revoke")}
                />
              </View>
            </View>

            {Platform.OS === "ios" && (
              <View
                style={[
                  styles.iosBox,
                  {
                    backgroundColor: colors.primary.background,
                    borderColor: colors.primary.border
                  }
                ]}
              >
                <Text
                  style={[styles.iosTitle, { color: colors.primary.heading }]}
                >
                  iOS 快捷指令
                </Text>
                <Text
                  selectable
                  style={[
                    styles.urlText,
                    {
                      color: colors.secondary.paragraph,
                      backgroundColor: colors.secondary.background
                    }
                  ]}
                >
                  {clipboardUrl}
                </Text>
                <Text
                  style={[
                    styles.hintText,
                    { color: colors.secondary.paragraph }
                  ]}
                >
                  在分享菜单选择「快捷指令」导入，并填入上方地址与本账号凭据。
                </Text>
                <View style={styles.twoColRow}>
                  <View style={styles.col}>
                    <Button
                      title="发送指令"
                      icon="arrow-up"
                      type="secondary"
                      height={40}
                      width="100%"
                      disabled={!!busy}
                      style={styles.roundedBtn}
                      onPress={() =>
                        void run("导入", () => openClipboardShortcut("push"))
                      }
                    />
                  </View>
                  <View style={styles.col}>
                    <Button
                      title="粘贴指令"
                      icon="content-paste"
                      type="secondary"
                      height={40}
                      width="100%"
                      disabled={!!busy}
                      style={styles.roundedBtn}
                      onPress={() =>
                        void run("导入", () => openClipboardShortcut("pull"))
                      }
                    />
                  </View>
                </View>
              </View>
            )}
          </View>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: DefaultAppStyles.GAP,
    gap: 14,
    paddingBottom: 36
  },
  card: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 14,
    gap: 12
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  rowCenter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between"
  },
  badgeIcon: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center"
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: "600"
  },
  iconActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  iconBtn: {
    width: 32,
    height: 32,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center"
  },
  previewBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    minHeight: 64,
    justifyContent: "center"
  },
  previewText: {
    fontSize: 14,
    lineHeight: 21
  },
  mutedText: {
    fontSize: 13,
    lineHeight: 19
  },
  fileRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10
  },
  fileMeta: {
    flex: 1,
    gap: 2
  },
  fileName: {
    fontSize: 14,
    fontWeight: "600"
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6
  },
  metaText: {
    fontSize: 12
  },
  progressWrap: {
    gap: 6
  },
  progressTrack: {
    height: 4,
    borderRadius: 99,
    overflow: "hidden"
  },
  progressFill: {
    height: "100%",
    borderRadius: 99
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10
  },
  errorText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18
  },
  bodyText: {
    fontSize: 14
  },
  actionsGroup: {
    gap: 10
  },
  twoColRow: {
    flexDirection: "row",
    gap: 10
  },
  col: {
    flex: 1
  },
  roundedBtn: {
    borderRadius: 12
  },
  sectionCard: {
    borderRadius: 16,
    borderWidth: 1,
    overflow: "hidden"
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 13
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "600"
  },
  sectionBody: {
    padding: 14,
    gap: 10
  },
  hintText: {
    fontSize: 12,
    lineHeight: 18
  },
  iosBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 8,
    marginTop: 4
  },
  iosTitle: {
    fontSize: 13,
    fontWeight: "600"
  },
  urlText: {
    fontSize: 12,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    overflow: "hidden"
  }
});
