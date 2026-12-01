import { Box, Button, Flex, Text } from "@theme-ui/components";
import { useEffect, useState } from "react";
import { db } from "../../../common/db";
import { desktop } from "../../../common/desktop-bridge";
import {
  ChevronDown,
  ChevronUp,
  ClipboardOutline,
  Copy,
  FileDocument,
  Refresh,
  ShieldLock,
  Trash,
  Uploading
} from "../../../components/icons";
import {
  isClipboardAccount,
  useStore as useUserStore
} from "../../../stores/user-store";
import { showToast } from "../../../utils/toast";
import { ConfirmDialog } from "../../confirm";

type Action = "create" | "import" | "copy" | "reset" | "revoke";
const labels = {
  create: "启用跨端剪贴板",
  import: "导入凭证",
  copy: "复制凭证",
  reset: "重置凭证",
  revoke: "吊销凭证"
} as const;

const transferLabels = {
  push: "推送剪贴板",
  upload: "上传文件",
  pull: "复制 / 保存",
  clear: "清空云端"
} as const;

const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
const shortcutHint = isMac ? "⌘⇧⌥C 推送 · ⌘⇧⌥V 拉取" : "Ctrl+Shift+Alt+C / V";

export function CloudClipboardSettings({
  withTransfers = false
}: { withTransfers?: boolean } = {}) {
  const account = useUserStore((state) => state.user?.id);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState("");
  const [reload, setReload] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [manageOpen, setManageOpen] = useState(false);

  useEffect(() => {
    let active = true;
    setPreview("");
    if (withTransfers && enabled && account) {
      desktop?.cloudClipboard.preview
        .query(account)
        .then((text) => {
          if (active) setPreview(text);
        })
        .catch(() => {
          if (active) setPreview("读取云端剪贴板失败");
        });
    }
    return () => {
      active = false;
    };
  }, [account, enabled, withTransfers, reload]);

  useEffect(() => {
    let active = true;
    setEnabled(false);
    setFeedback("");
    desktop?.cloudClipboard.enabled
      .query()
      .then((value) => {
        if (active) setEnabled(value);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [account]);

  async function act(action: Action) {
    if (busy || !account || !desktop) return;
    setBusy(true);
    try {
      if (action === "reset" || action === "revoke") {
        const confirmed = await ConfirmDialog.show({
          title: labels[action],
          message: "当前账号所有设备和快捷指令上的旧凭证都会立即失效。",
          positiveButtonText: labels[action],
          negativeButtonText: "取消"
        });
        if (!confirmed) return;
      }
      if (action === "copy") {
        await desktop.cloudClipboard.copyCredential.mutate(account);
        showToast("success", "凭证已复制，可在另一台设备上导入。");
      } else {
        const accessToken = await db.tokenManager.getAccessToken([
          "notesnook.sync"
        ]);
        if (!accessToken) throw new Error("请重新登录 Lume。");
        await desktop.cloudClipboard.manage.mutate({
          account,
          action,
          accessToken
        });
        if (useUserStore.getState().user?.id !== account) return;
        setEnabled(action !== "revoke");
        showToast(
          "success",
          action === "revoke" ? "剪贴板凭证已吊销。" : "本机跨端剪贴板已启用。"
        );
      }
    } catch (error) {
      showToast(
        "error",
        error instanceof Error ? error.message : "操作失败，请重试。"
      );
    } finally {
      setBusy(false);
    }
  }

  async function transfer(action: keyof typeof transferLabels) {
    if (!desktop || !account || busy) return;
    setBusy(true);
    setFeedback("处理中…");
    try {
      const result = await desktop.cloudClipboard.transfer.mutate({
        account,
        action
      });
      if (useUserStore.getState().user?.id === account) {
        setFeedback(result || "");
        setReload((value) => value + 1);
      }
    } catch (error) {
      if (useUserStore.getState().user?.id === account)
        setFeedback(
          error instanceof Error ? error.message : "传输失败，请重试。"
        );
    } finally {
      setBusy(false);
    }
  }

  if (!account || !isClipboardAccount())
    return (
      <Flex
        sx={{
          p: 3,
          borderRadius: "10px",
          bg: "background-secondary",
          border: "1px solid var(--border)",
          alignItems: "center",
          gap: 2
        }}
      >
        <ClipboardOutline size={18} color="paragraph-secondary" />
        <Text variant="body" sx={{ color: "paragraph-secondary" }}>
          请先登录 Lume 账号。
        </Text>
      </Flex>
    );

  const showCredentialBody = !withTransfers || !enabled || manageOpen;

  return (
    <Flex sx={{ flexDirection: "column", gap: "12px" }}>
      {/* Status & shortcut bar */}
      <Flex
        sx={{
          alignItems: "center",
          justifyContent: "space-between",
          gap: 2,
          flexWrap: "wrap"
        }}
      >
        <Flex sx={{ alignItems: "center", gap: "8px" }}>
          <Box
            sx={{
              width: "8px",
              height: "8px",
              borderRadius: "999px",
              bg: enabled ? "accent" : "paragraph-secondary",
              opacity: enabled ? 1 : 0.45,
              flexShrink: 0
            }}
          />
          <Text variant="subBody" sx={{ fontWeight: "bold", color: "paragraph" }}>
            {enabled ? "已连接 · 托盘常驻" : "尚未启用"}
          </Text>
        </Flex>
        <Text
          variant="subBody"
          sx={{
            px: "8px",
            py: "3px",
            borderRadius: "6px",
            bg: "background-secondary",
            border: "1px solid var(--border)",
            color: "paragraph-secondary",
            fontSize: "11px"
          }}
        >
          {shortcutHint}
        </Text>
      </Flex>

      {/* Cloud content preview card & quick actions */}
      {withTransfers && enabled && (
        <>
          <Flex
            sx={{
              flexDirection: "column",
              gap: "10px",
              p: "14px",
              borderRadius: "10px",
              bg: "background-secondary",
              border: "1px solid var(--border)"
            }}
          >
            <Flex
              sx={{
                alignItems: "center",
                justifyContent: "space-between",
                gap: 2
              }}
            >
              <Flex sx={{ alignItems: "center", gap: "6px" }}>
                <ClipboardOutline size={15} color="accent" />
                <Text
                  variant="subBody"
                  sx={{ fontWeight: "bold", color: "paragraph-secondary" }}
                >
                  云端最新内容
                </Text>
              </Flex>
              <Flex sx={{ alignItems: "center", gap: "4px" }}>
                <Button
                  variant="icon"
                  title="刷新"
                  aria-label="刷新"
                  disabled={busy}
                  sx={{ p: "4px", borderRadius: "6px" }}
                  onClick={() => setReload((value) => value + 1)}
                >
                  <Refresh size={15} color="icon" />
                </Button>
                <Button
                  variant="icon"
                  title={transferLabels.clear}
                  aria-label={transferLabels.clear}
                  disabled={busy}
                  sx={{ p: "4px", borderRadius: "6px" }}
                  onClick={() => void transfer("clear")}
                >
                  <Trash size={15} color="icon" />
                </Button>
              </Flex>
            </Flex>

            <Box
              sx={{
                p: "10px 12px",
                borderRadius: "8px",
                bg: "background",
                border: "1px solid var(--border)",
                maxHeight: "136px",
                overflowY: "auto"
              }}
            >
              <Text
                variant="body"
                sx={{
                  display: "block",
                  overflowWrap: "anywhere",
                  whiteSpace: "pre-wrap",
                  lineHeight: 1.55,
                  color: preview ? "paragraph" : "paragraph-secondary"
                }}
              >
                {preview || "正在读取…"}
              </Text>
            </Box>

            {feedback && (
              <Text
                role="status"
                variant="subBody"
                sx={{
                  px: "10px",
                  py: "6px",
                  borderRadius: "6px",
                  bg: "background",
                  color: "paragraph-secondary"
                }}
              >
                {feedback}
              </Text>
            )}
          </Flex>

          {/* Primary transfer buttons */}
          <Flex sx={{ gap: "8px", flexWrap: "wrap" }}>
            <Button
              variant="accent"
              disabled={busy}
              onClick={() => void transfer("pull")}
              sx={{
                flex: "1.2 1 130px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px",
                py: "8px",
                borderRadius: "8px"
              }}
            >
              <Copy size={15} color="accentForeground" />
              <span>{transferLabels.pull}</span>
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void transfer("push")}
              sx={{
                flex: "1 1 110px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px",
                py: "8px",
                borderRadius: "8px"
              }}
            >
              <Uploading size={15} color="icon" />
              <span>{transferLabels.push}</span>
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void transfer("upload")}
              sx={{
                flex: "1 1 110px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px",
                py: "8px",
                borderRadius: "8px"
              }}
            >
              <FileDocument size={15} color="icon" />
              <span>{transferLabels.upload}</span>
            </Button>
          </Flex>
        </>
      )}

      {/* Device credential & management section */}
      <Flex
        sx={{
          flexDirection: "column",
          borderRadius: "10px",
          border: "1px solid var(--border)",
          bg: "background-secondary",
          overflow: "hidden"
        }}
      >
        {withTransfers && enabled && (
          <Button
            variant="secondary"
            onClick={() => setManageOpen((v) => !v)}
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              width: "100%",
              px: "12px",
              py: "9px",
              bg: "transparent",
              borderRadius: 0
            }}
          >
            <Flex sx={{ alignItems: "center", gap: "6px" }}>
              <ShieldLock size={14} color="paragraph-secondary" />
              <Text variant="subBody" sx={{ color: "paragraph-secondary" }}>
                设备凭证管理
              </Text>
            </Flex>
            {manageOpen ? (
              <ChevronUp size={15} color="paragraph-secondary" />
            ) : (
              <ChevronDown size={15} color="paragraph-secondary" />
            )}
          </Button>
        )}

        {showCredentialBody && (
          <Flex
            sx={{
              flexDirection: "column",
              gap: "10px",
              p: "12px",
              borderTop:
                withTransfers && enabled ? "1px solid var(--border)" : "none"
            }}
          >
            <Text
              variant="subBody"
              sx={{ color: "paragraph-secondary", lineHeight: 1.5 }}
            >
              {enabled
                ? "关闭主窗口后仍可通过系统托盘和全局快捷键推送/拉取；在其他设备登录时可复制凭证直接导入。"
                : "首次使用请直接启用；若已在其他设备启用，请先复制该设备的凭证再在此导入。"}
            </Text>

            <Flex sx={{ flexWrap: "wrap", gap: "8px" }}>
              {enabled ? (
                <Button
                  variant="accent"
                  disabled={busy}
                  onClick={() => void act("copy")}
                  sx={{ flex: "1 1 110px", py: "7px", borderRadius: "8px" }}
                >
                  {labels.copy}
                </Button>
              ) : (
                <Button
                  variant="accent"
                  disabled={busy}
                  onClick={() => void act("create")}
                  sx={{ flex: "1 1 130px", py: "7px", borderRadius: "8px" }}
                >
                  {labels.create}
                </Button>
              )}
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => void act("import")}
                sx={{ flex: "1 1 110px", py: "7px", borderRadius: "8px" }}
              >
                {labels.import}
              </Button>
            </Flex>

            <Flex sx={{ gap: "8px", flexWrap: "wrap" }}>
              <Button
                variant="errorSecondary"
                disabled={busy}
                onClick={() => void act("reset")}
                sx={{ flex: "1 1 100px", py: "6px", borderRadius: "8px" }}
              >
                {labels.reset}
              </Button>
              <Button
                variant="errorSecondary"
                disabled={busy}
                onClick={() => void act("revoke")}
                sx={{ flex: "1 1 100px", py: "6px", borderRadius: "8px" }}
              >
                {labels.revoke}
              </Button>
            </Flex>
          </Flex>
        )}
      </Flex>
    </Flex>
  );
}
