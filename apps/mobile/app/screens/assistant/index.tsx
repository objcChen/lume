import {
  EVENTS,
  getId,
  type AgentProgress,
  type AssistantSession
} from "@notesnook/core";
import { db } from "../../common/database";
import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Icon from "react-native-vector-icons/MaterialCommunityIcons";
import { useThemeColors } from "@notesnook/theme";
import { create } from "zustand";
import {
  assistantAccount,
  converse,
  type ConversationMessage,
  type Proposal
} from "../../services/models/assistant";
import { syncModelsFromAccount } from "../../services/models";
import { AIIcon } from "../../components/ai-icon";
import { useUserStore } from "../../stores/use-user-store";

const useAssistant = create<{ open: boolean }>(() => ({ open: false }));
export function openAssistant() {
  useAssistant.setState({ open: true });
}

const suggestions = ["帮我找一篇笔记", "我有哪些提醒？", "新建一篇购物清单"];

export function GlobalAssistant() {
  const open = useAssistant((state) => state.open);
  const account = useUserStore((state) =>
    state.appLocked || state.isLoggingOut ? undefined : state.user?.id
  );
  const { colors } = useThemeColors();
  const close = React.useCallback(() => {
    Keyboard.dismiss();
    useAssistant.setState({ open: false });
  }, []);
  useEffect(() => {
    if (!open || Platform.OS !== "android") return;
    const subscription = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        close();
        return true;
      }
    );
    return () => subscription.remove();
  }, [close, open]);
  if (!open) return null;
  const page = (
    <Conversation
      key={account || "signed-out"}
      account={account}
      close={close}
      isOpen={isGlobalAssistantOpen}
    />
  );
  if (Platform.OS === "android") {
    // The activity reports keyboard insets. Keep the conversation in its
    // window so the composer can follow the IME on edge-to-edge Android.
    return (
      <SafeAreaView
        accessibilityViewIsModal
        style={[
          StyleSheet.absoluteFill,
          { zIndex: 1000, backgroundColor: colors.primary.background }
        ]}
      >
        {page}
      </SafeAreaView>
    );
  }
  return (
    <Modal visible={open} animationType="slide" onRequestClose={close}>
      <SafeAreaView
        style={{ flex: 1, backgroundColor: colors.primary.background }}
      >
        {page}
      </SafeAreaView>
    </Modal>
  );
}

const isGlobalAssistantOpen = () => useAssistant.getState().open;

export function NotebookAssistant({
  active,
  close
}: {
  active: boolean;
  close: () => void;
}) {
  const account = useUserStore((state) =>
    state.appLocked || state.isLoggingOut ? undefined : state.user?.id
  );
  const { colors } = useThemeColors();
  const isOpen = useRef(active);
  isOpen.current = active;
  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: colors.primary.background }}
      edges={["top", "bottom"]}
    >
      <Conversation
        key={account || "signed-out"}
        account={account}
        close={close}
        isOpen={() => isOpen.current}
      />
    </SafeAreaView>
  );
}

function Conversation({
  account,
  close,
  isOpen
}: {
  account?: string;
  close: () => void;
  isOpen: () => boolean;
}) {
  const { colors } = useThemeColors();
  const palette = colors.primary;
  const [session, setSession] = useState(getId);
  const [history, setHistory] = useState<AssistantSession[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [proposal, setProposal] = useState<Proposal>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<AgentProgress>();
  const [error, setError] = useState("");
  const scroll = useRef<ScrollView>(null);
  const active = useRef(true);
  const pending = useRef(false);
  const cancelled = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const refreshHistory = React.useCallback(() => {
    if (account && assistantAccount() === account)
      setHistory(db.settings.getAssistantHistory());
  }, [account]);
  useEffect(() => {
    if (!account) return;
    const syncModels = () => {
      if (assistantAccount() === account)
        void syncModelsFromAccount(account);
    };
    syncModels();
    const subscription = db.eventManager.subscribe(
      EVENTS.syncCompleted,
      syncModels
    );
    return () => {
      subscription.unsubscribe();
    };
  }, [account]);
  useEffect(() => {
    if (!historyOpen) return;
    refreshHistory();
    const subscription = db.eventManager.subscribe(
      EVENTS.syncCompleted,
      refreshHistory
    );
    return () => {
      subscription.unsubscribe();
    };
  }, [historyOpen, refreshHistory]);

  function selectSession(saved?: AssistantSession) {
    if (pending.current) return;
    setSession(saved?.id ?? getId());
    setMessages(saved?.messages ?? []);
    setProposal(undefined);
    setDraft("");
    setError("");
    setHistoryOpen(false);
  }

  async function storeMessage(message: ConversationMessage) {
    if (
      !account ||
      assistantAccount() !== account ||
      (await db.user.getUser())?.id !== account
    )
      throw new Error("当前账号已切换。");
    if (assistantAccount() !== account) throw new Error("当前账号已切换。");
    await db.settings.addAssistantMessage(session, message);
  }

  async function send(text: string) {
    const value = text.trim();
    if (
      !value ||
      !isOpen() ||
      pending.current ||
      proposal ||
      !account ||
      assistantAccount() !== account
    )
      return;
    pending.current = true;
    cancelled.current = false;
    Keyboard.dismiss();
    const prompt: ConversationMessage = { role: "user", text: value };
    setError("");
    setProgress(undefined);
    setBusy(true);
    try {
      await storeMessage(prompt);
      setDraft("");
      const next = db.settings
        .getAssistantHistory()
        .find((item) => item.id === session)?.messages ?? [...messages, prompt];
      if (active.current) setMessages(next);
      const result = await converse(
        account,
        next,
        () => active.current && isOpen() && !cancelled.current,
        (nextProgress) => {
          if (active.current && !cancelled.current) setProgress(nextProgress);
        }
      );
      const answer: ConversationMessage = {
        role: "assistant",
        text: result.reply
      };
      await storeMessage(answer);
      if (!active.current || !isOpen()) return;
      setMessages([...next, answer]);
      setProposal(result.proposal);
    } catch (error) {
      if (active.current)
        setError(
          cancelled.current
            ? "已取消当前任务。"
            : error instanceof Error
            ? error.message
            : "模型请求失败。"
        );
    } finally {
      pending.current = false;
      if (active.current) {
        setBusy(false);
        setProgress(undefined);
      }
    }
  }

  async function apply() {
    if (!proposal || !isOpen() || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setProposal(undefined);
    try {
      await proposal.apply();
      const confirmation: ConversationMessage = {
        role: "assistant",
        text: `已完成 · ${proposal.summary}`
      };
      if (active.current) setMessages((list) => [...list, confirmation]);
      await storeMessage(confirmation);
    } catch (error) {
      if (active.current)
        setError(error instanceof Error ? error.message : "无法应用变更。");
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  const accent = palette.accent;
  return (
    <KeyboardAvoidingView style={styles.page} behavior="padding">
      <View style={[styles.header, { borderColor: palette.border }]}>
        <View
          style={[
            styles.mark,
            { backgroundColor: palette.accent, opacity: 0.9 }
          ]}
        >
          <AIIcon size={22} color={palette.background} />
        </View>
        <View style={styles.page}>
          <Text style={[styles.title, { color: palette.heading }]}>
            Lume AI
          </Text>
          <Text style={{ color: palette.paragraph, fontSize: 12 }}>
            笔记 · 提醒 · 设置
          </Text>
        </View>
        {account ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="新会话"
              disabled={busy}
              onPress={() => selectSession()}
              style={styles.icon}
            >
              <Icon name="square-edit-outline" size={22} color={palette.icon} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="历史会话"
              disabled={busy}
              onPress={() => {
                Keyboard.dismiss();
                setHistoryOpen(!historyOpen);
              }}
              style={styles.icon}
            >
              <Icon name="history" size={22} color={palette.icon} />
            </Pressable>
          </>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭 AI"
          onPress={close}
          hitSlop={8}
          style={styles.icon}
        >
          <Icon name="close" size={22} color={palette.icon} />
        </Pressable>
      </View>
      {historyOpen ? (
        <ScrollView contentContainerStyle={styles.body}>
          <Text style={[styles.title, { color: palette.heading }]}>
            历史会话
          </Text>
          {history.length === 0 ? (
            <Text style={{ color: palette.paragraph }}>暂无会话</Text>
          ) : null}
          {history.map((saved) => (
            <Pressable
              key={saved.id}
              accessibilityRole="button"
              onPress={() => selectSession(saved)}
              style={[styles.chip, { borderColor: palette.border }]}
            >
              <Text numberOfLines={2} style={{ color: palette.heading }}>
                {saved.title}
              </Text>
              <Text style={{ color: palette.paragraph }}>
                {new Date(saved.updatedAt).toLocaleString()}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : (
        <>
          <ScrollView
            ref={scroll}
            style={styles.page}
            keyboardShouldPersistTaps="handled"
            onContentSizeChange={() =>
              scroll.current?.scrollToEnd({ animated: true })
            }
            contentContainerStyle={styles.body}
          >
            {!messages.length ? (
              <View style={styles.welcome}>
                <Text style={[styles.hero, { color: palette.heading }]}>
                  {account ? "今天想做什么？" : "请先登录 Lume"}
                </Text>
                {account ? (
                  <>
                    <Text style={[styles.copy, { color: palette.paragraph }]}>
                      让 AI
                      帮你查找笔记、安排提醒，或把想法写下来。涉及修改时，你可以先预览再确认。
                    </Text>
                    <Text style={{ color: palette.paragraph, fontSize: 12 }}>
                      查询涉及的内容将发送给你配置的主模型服务。
                    </Text>
                    <View style={styles.chips}>
                      {suggestions.map((item) => (
                        <Pressable
                          key={item}
                          onPress={() => void send(item)}
                          style={[styles.chip, { borderColor: palette.border }]}
                        >
                          <Text style={{ color: accent }}>{item}</Text>
                        </Pressable>
                      ))}
                    </View>
                  </>
                ) : null}
              </View>
            ) : null}
            {messages.map((message, index) => (
              <View
                key={index}
                style={[
                  styles.bubble,
                  message.role === "user" ? styles.user : styles.assistant,
                  {
                    backgroundColor: colors.secondary.background,
                    borderColor: palette.border
                  }
                ]}
              >
                {message.role === "assistant" ? (
                  <Text
                    style={{ color: accent, fontSize: 12, fontWeight: "600" }}
                  >
                    Lume AI
                  </Text>
                ) : null}
                <Text
                  selectable
                  style={[styles.copy, { color: palette.paragraph }]}
                >
                  {message.text}
                </Text>
              </View>
            ))}
            {proposal ? (
              <View
                style={[
                  styles.card,
                  {
                    borderColor: accent,
                    backgroundColor: colors.secondary.background
                  }
                ]}
              >
                <Text
                  style={{ color: accent, fontSize: 13, fontWeight: "700" }}
                >
                  待确认
                </Text>
                <Text style={[styles.title, { color: palette.heading }]}>
                  {proposal.summary}
                </Text>
                {proposal.preview ? (
                  <Text
                    selectable
                    style={[styles.copy, { color: palette.paragraph }]}
                  >
                    {proposal.preview}
                  </Text>
                ) : null}
                <View style={styles.chips}>
                  <Pressable
                    onPress={() => setProposal(undefined)}
                    style={[styles.chip, { borderColor: palette.border }]}
                  >
                    <Text style={{ color: palette.paragraph }}>取消</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void apply()}
                    style={[
                      styles.chip,
                      { borderColor: accent, backgroundColor: accent }
                    ]}
                  >
                    <Text
                      style={{ color: palette.background, fontWeight: "600" }}
                    >
                      确认应用
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
            {busy ? (
              <View
                style={[
                  styles.progressCard,
                  {
                    borderColor: palette.border,
                    backgroundColor: colors.secondary.background
                  }
                ]}
              >
                <View style={styles.progressHead}>
                  <View style={styles.working}>
                    <ActivityIndicator size="small" color={accent} />
                    <Text
                      style={{
                        color: palette.paragraph,
                        fontSize: 13,
                        flexShrink: 1
                      }}
                    >
                      {progress?.detail || "正在处理…"}
                      {progress && progress.step > 1
                        ? `（第 ${progress.step} 步）`
                        : ""}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="停止当前任务"
                    onPress={() => {
                      cancelled.current = true;
                    }}
                    style={[styles.cancelBtn, { borderColor: palette.border }]}
                  >
                    <Text style={{ color: palette.paragraph, fontSize: 12 }}>
                      停止
                    </Text>
                  </Pressable>
                </View>
                {progress?.plan && progress.plan.length > 0 ? (
                  <View
                    style={[styles.planList, { borderColor: palette.border }]}
                  >
                    {progress.plan.map((item, idx) => (
                      <View key={idx} style={styles.planRow}>
                        <Text
                          style={{
                            color: accent,
                            fontSize: 12,
                            width: 14,
                            textAlign: "center"
                          }}
                        >
                          {item.status === "completed"
                            ? "✓"
                            : item.status === "in_progress"
                            ? "●"
                            : item.status === "skipped"
                            ? "–"
                            : "○"}
                        </Text>
                        <Text
                          style={{
                            color:
                              item.status === "in_progress"
                                ? palette.heading
                                : palette.paragraph,
                            fontWeight:
                              item.status === "in_progress" ? "600" : "400",
                            textDecorationLine:
                              item.status === "completed"
                                ? "line-through"
                                : "none",
                            opacity: item.status === "completed" ? 0.72 : 1,
                            fontSize: 13,
                            flexShrink: 1
                          }}
                        >
                          {item.title}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
            {error ? (
              <Text
                accessibilityRole="alert"
                style={[styles.copy, { color: palette.paragraph }]}
              >
                {error}
              </Text>
            ) : null}
          </ScrollView>
          <View
            style={[
              styles.composer,
              {
                borderColor: palette.border,
                backgroundColor: colors.secondary.background
              }
            ]}
          >
            <TextInput
              accessibilityLabel="AI 消息"
              editable={!!account && !proposal}
              placeholder="输入你的问题或指令…"
              placeholderTextColor={palette.paragraph}
              value={draft}
              onChangeText={setDraft}
              underlineColorAndroid="transparent"
              multiline
              maxLength={1600}
              style={[styles.input, { color: palette.heading }]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送"
              disabled={!draft.trim() || busy || !!proposal || !account}
              onPress={() => void send(draft)}
              style={({ pressed }) => [
                styles.send,
                {
                  backgroundColor: accent,
                  opacity:
                    !draft.trim() || busy || proposal || !account
                      ? 0.4
                      : pressed
                      ? 0.7
                      : 1
                }
              ]}
            >
              <Icon name="arrow-up-bold" size={22} color={palette.background} />
            </Pressable>
          </View>
        </>
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  mark: {
    width: 42,
    height: 42,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center"
  },
  icon: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center"
  },
  title: { fontSize: 17, fontWeight: "700" },
  body: {
    width: "100%",
    maxWidth: 720,
    alignSelf: "center",
    padding: 18,
    gap: 16
  },
  welcome: { gap: 12, paddingTop: 36, paddingBottom: 16 },
  hero: { fontSize: 28, fontWeight: "700" },
  copy: { fontSize: 15, lineHeight: 23 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    paddingVertical: 9,
    borderRadius: 20
  },
  bubble: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    padding: 13,
    gap: 6,
    maxWidth: "93%"
  },
  user: { alignSelf: "flex-end", borderBottomRightRadius: 5 },
  assistant: { alignSelf: "flex-start", borderBottomLeftRadius: 5 },
  card: { borderWidth: 1, borderRadius: 17, padding: 14, gap: 10 },
  progressCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 12,
    gap: 8
  },
  progressHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  cancelBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 4
  },
  planList: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 5
  },
  planRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6
  },
  working: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1 },
  composer: {
    width: "92%",
    maxWidth: 684,
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 22,
    marginVertical: 10,
    padding: 6
  },
  input: {
    flex: 1,
    minHeight: 38,
    maxHeight: 120,
    paddingHorizontal: 10,
    paddingVertical: 9,
    fontSize: 15
  },
  send: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center"
  }
});
