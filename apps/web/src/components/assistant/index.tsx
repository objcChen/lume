import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent
} from "react";
import {
  EVENTS,
  getId,
  type AgentProgress,
  type AgentTraceEntry,
  type AssistantMessage,
  type AssistantSession,
  type PlanStep
} from "@notesnook/core";
import { db } from "../../common/db";
import { useStore as useUserStore } from "../../stores/user-store";
import { converse, type Proposal } from "./service";
import {
  getModelProfile,
  loadModelSettings,
  modelFromProfile,
  syncModelSettingsFromAccount
} from "./model-settings";
import { ModelSettingsView } from "./model-settings-view";
import { ArrowUp, Check, Close, Copy, LumeAI, Plus, Settings } from "../icons";
import "./assistant.css";

const QUICK_PROMPTS = [
  {
    title: "总结最近笔记",
    desc: "梳理近期更新的重点与关键信息",
    prompt: "帮我总结一下最近更新的几篇笔记的核心内容。"
  },
  {
    title: "查找待办事项",
    desc: "从笔记中提取未完成的任务清单",
    prompt: "帮我查找笔记中还没有完成的待办事项并按优先级整理。"
  },
  {
    title: "梳理知识主题",
    desc: "按主题归纳并发现相关笔记",
    prompt: "帮我看看最近记了哪些主题的内容，做个简要分类梳理。"
  },
  {
    title: "新建会议纪要",
    desc: "快速生成结构化的会议记录模板",
    prompt: "帮我新建一篇今天日期的会议纪要笔记，包含议题、结论和待办。"
  }
];

export const openAssistant = () =>
  window.dispatchEvent(new Event("lume:assistant"));
export const openModelSettings = () => {
  window.dispatchEvent(new CustomEvent("lume:assistant", { detail: "models" }));
};

export function GlobalAssistant() {
  const account = useUserStore((store) => store.user?.id);
  const [offset, setOffset] = useState<number>();
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const launch = (event: Event) => {
      setSettings((event as CustomEvent<string>).detail === "models");
      setOpen(true);
      setOffset(0);
    };
    window.addEventListener("lume:assistant", launch);
    return () => window.removeEventListener("lume:assistant", launch);
  }, []);
  useEffect(() => {
    if (open) return;
    let start: { x: number; y: number } | undefined;
    let distance = 0;
    let wheelTimer: ReturnType<typeof setTimeout> | undefined;
    const isList = (target: EventTarget | null) =>
      target instanceof Element &&
      !!target.closest(".list-pane, .mobile-list-pane") &&
      !target.closest("input, textarea, button, [contenteditable], a");
    const begin = (event: TouchEvent) => {
      if (event.touches.length !== 1 || !isList(event.target)) return;
      start = { x: event.touches[0].clientX, y: event.touches[0].clientY };
      distance = 0;
    };
    const move = (event: TouchEvent) => {
      if (!start || event.touches.length !== 1) return;
      const dx = start.x - event.touches[0].clientX;
      const dy = Math.abs(start.y - event.touches[0].clientY);
      if (dy > 12 && dy > Math.abs(dx)) {
        start = undefined;
        setOffset(undefined);
        return;
      }
      if (dx < 10 && !distance) return;
      if (event.cancelable) event.preventDefault();
      distance = Math.max(0, dx);
      setOffset(Math.max(0, innerWidth - distance));
    };
    const end = (event: TouchEvent) => {
      start = undefined;
      if (distance >= 110 && event.type !== "touchcancel") openAssistant();
      else setOffset(undefined);
      distance = 0;
    };
    const wheel = (event: WheelEvent) => {
      if (
        event.ctrlKey ||
        event.shiftKey ||
        !isList(event.target) ||
        event.deltaX <= Math.abs(event.deltaY) ||
        event.deltaX <= 0
      )
        return;
      event.preventDefault();
      distance += event.deltaX;
      setOffset(Math.max(0, innerWidth - distance));
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        distance = 0;
        setOffset(undefined);
      }, 180);
      if (distance >= 110) {
        clearTimeout(wheelTimer);
        openAssistant();
      }
    };
    document.addEventListener("touchstart", begin, { passive: true });
    document.addEventListener("touchmove", move, { passive: false });
    document.addEventListener("touchend", end);
    document.addEventListener("touchcancel", end);
    document.addEventListener("wheel", wheel, { passive: false });
    return () => {
      clearTimeout(wheelTimer);
      document.removeEventListener("touchstart", begin);
      document.removeEventListener("touchmove", move);
      document.removeEventListener("touchend", end);
      document.removeEventListener("touchcancel", end);
      document.removeEventListener("wheel", wheel);
    };
  }, [open]);
  useEffect(() => {
    if (open) panel.current?.focus();
  }, [open]);
  return (
    <div
      ref={panel}
      className={`lume-assistant-panel${open ? " open" : ""}`}
      style={{
        transform: `translateX(${offset == null ? "100%" : `${offset}px`})`,
        transition: offset != null && !open ? "none" : undefined
      }}
      role="dialog"
      aria-label="Lume AI"
      aria-hidden={!open}
      aria-modal={open || undefined}
      tabIndex={open ? -1 : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          setOpen(false);
          setOffset(undefined);
        }
      }}
    >
      {(offset != null || open) && (
        <Conversation
          key={account ?? "guest"}
          account={account}
          settings={settings}
          close={() => {
            setOpen(false);
            setOffset(undefined);
          }}
        />
      )}
    </div>
  );
}

function Conversation({
  account,
  settings,
  close
}: {
  account?: string;
  settings: boolean;
  close: () => void;
}) {
  const [id, setId] = useState(getId);
  const [history, setHistory] = useState<AssistantSession[]>([]);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<AgentProgress>();
  const [elapsedSec, setElapsedSec] = useState(0);
  const [tracesByIndex, setTracesByIndex] = useState<
    Record<
      number,
      { trace: AgentTraceEntry[]; plan?: PlanStep[]; durationSec: number }
    >
  >({});
  const [proposal, setProposal] = useState<Proposal>();
  const [showSettings, setShowSettings] = useState(settings);
  useEffect(() => {
    setShowSettings(settings);
    if (settings) setShowHistory(false);
  }, [settings]);
  const [modelSettings, setModelSettings] = useState(() =>
    loadModelSettings(account ?? "")
  );
  const active = useRef(false);
  const running = useRef(false);
  const cancelled = useRef(false);
  const thread = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [copiedIndex, setCopiedIndex] = useState<number>();
  const mainProfile = account
    ? getModelProfile(modelSettings, "main", account)
    : undefined;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (!account) return;
    const refresh = () => {
      if (useUserStore.getState().user?.id === account && db.isInitialized) {
        setHistory(db.settings.getAssistantHistory());
        void syncModelSettingsFromAccount(account).then((synced) => {
          if (active.current) setModelSettings(synced);
        });
      }
    };
    const sync = db.eventManager.subscribe(EVENTS.syncCompleted, refresh);
    const updates = db.eventManager.subscribe(
      EVENTS.databaseUpdated,
      (event) => {
        if (event.collection === "settings") refresh();
      }
    );
    refresh();
    return () => {
      sync.unsubscribe();
      updates.unsubscribe();
    };
  }, [account]);
  useEffect(() => {
    if (!showSettings || !account) return;
    setModelSettings(loadModelSettings(account));
  }, [account, showSettings]);
  useEffect(() => {
    if (!busy) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [busy]);
  useEffect(() => {
    thread.current?.scrollTo({
      top: thread.current.scrollHeight,
      behavior: "smooth"
    });
  }, [messages, busy, progress, proposal]);
  useEffect(() => {
    const el = composer.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft]);
  useEffect(() => {
    if (account && !showSettings && !showHistory) {
      composer.current?.focus();
    }
  }, [account, showSettings, showHistory, id]);

  function guard() {
    if (
      cancelled.current ||
      !active.current ||
      !account ||
      useUserStore.getState().user?.id !== account
    )
      throw new Error(cancelled.current ? "已取消当前任务。" : "AI 会话已结束。");
  }
  async function append(message: AssistantMessage) {
    guard();
    if ((await db.user.getUser())?.id !== account)
      throw new Error("当前账号已切换。");
    guard();
    await db.settings.addAssistantMessage(id, message);
    guard();
    const saved = db.settings.getAssistantHistory();
    setHistory(saved);
    const next = saved.find((session) => session.id === id)?.messages ?? [];
    setMessages(next);
    return next;
  }
  function activate(session?: AssistantSession) {
    setId(session?.id ?? getId());
    setMessages(session?.messages ?? []);
    setTracesByIndex({});
    setShowHistory(false);
    setShowSettings(false);
    setProposal(undefined);
    setDraft("");
    setError("");
  }
  async function run(job: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    cancelled.current = false;
    setBusy(true);
    setProgress(undefined);
    setError("");
    try {
      await job();
    } catch (error) {
      if (active.current)
        setError(error instanceof Error ? error.message : "请求失败。");
    } finally {
      running.current = false;
      if (active.current) {
        setBusy(false);
        setProgress(undefined);
      }
    }
  }
  function submitMessage(rawText: string) {
    const text = rawText.trim();
    if (!text || proposal || !account) return;
    const profile = getModelProfile(loadModelSettings(account), "main", account);
    if (!profile) {
      setError("请先配置主模型。");
      setShowSettings(true);
      return;
    }
    void run(async () => {
      const startedAt = Date.now();
      const config = await modelFromProfile(profile);
      guard();
      const next = await append({ role: "user", text });
      setDraft("");
      const result = await converse(config, next, guard, (nextProgress) => {
        if (active.current && !cancelled.current) setProgress(nextProgress);
      });
      const updated = await append({ role: "assistant", text: result.reply });
      const traceList =
        "trace" in result && Array.isArray(result.trace) ? result.trace : [];
      if (traceList.length > 0 && active.current) {
        const replyIndex = updated.length - 1;
        setTracesByIndex((prev) => ({
          ...prev,
          [replyIndex]: {
            trace: traceList,
            plan: "plan" in result ? result.plan : undefined,
            durationSec: Math.max(1, Math.round((Date.now() - startedAt) / 1000))
          }
        }));
      }
      setProposal(result.proposal);
    });
  }
  function send(event: FormEvent) {
    event.preventDefault();
    submitMessage(draft);
  }
  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      submitMessage(draft);
    }
  }
  function copyReply(text: string, index: number) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedIndex(index);
      setTimeout(() => {
        setCopiedIndex((cur) => (cur === index ? undefined : cur));
      }, 1500);
    });
  }
  return (
    <div className="lume-assistant">
      <header>
        <div className="lume-ai-title-group">
          <LumeAI size={18} color="accent" />
          <strong>Lume AI</strong>
          {account && (
            <button
              type="button"
              className={`lume-ai-badge clickable${
                mainProfile ? "" : " accent"
              }`}
              disabled={busy}
              onClick={() => {
                setShowHistory(false);
                setShowSettings(true);
              }}
              title="点击配置模型 API"
            >
              {mainProfile ? mainProfile.name : "未配置模型"}
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => activate()}
          disabled={busy || !account}
        >
          <Plus size={14} /> 新会话
        </button>
        <button
          type="button"
          className={showHistory ? "active" : undefined}
          onClick={() => {
            setShowSettings(false);
            setShowHistory(!showHistory);
          }}
          disabled={busy || !account}
        >
          历史会话
        </button>
        <button
          type="button"
          className={showSettings ? "active" : undefined}
          onClick={() => {
            setShowHistory(false);
            setShowSettings(!showSettings);
          }}
          disabled={busy || !account}
        >
          <Settings size={14} /> 配置模型 API
        </button>
        <button
          type="button"
          className="lume-ai-icon-btn"
          onClick={close}
          title="关闭 AI (Esc)"
          aria-label="关闭 AI"
        >
          <Close size={16} />
        </button>
      </header>
      {!account ? (
        <div className="lume-ai-content">
          <div className="lume-ai-empty">
            <div className="lume-ai-empty-icon">
              <LumeAI size={24} color="accent" />
            </div>
            <h2>请先登录 Lume</h2>
            <p className="lume-ai-empty-sub">登录后即可使用 Lume AI 对话与笔记检索能力。</p>
          </div>
        </div>
      ) : showSettings ? (
        <ModelSettingsView
          account={account}
          onSettingsChange={setModelSettings}
        />
      ) : showHistory ? (
        <div className="lume-ai-content lume-ai-history">
          <h2>历史会话</h2>
          {!history.length && (
            <p className="lume-ai-empty-sub">暂无历史会话记录</p>
          )}
          {history.map((session) => (
            <button
              key={session.id}
              type="button"
              className={session.id === id ? "current" : undefined}
              onClick={() => activate(session)}
            >
              <div className="lume-ai-history-head">
                <strong>{session.title}</strong>
                {session.id === id && (
                  <span className="lume-ai-badge accent">当前</span>
                )}
              </div>
              <small>
                {session.messages.length} 条消息 ·{" "}
                {new Date(session.updatedAt).toLocaleString()}
              </small>
            </button>
          ))}
        </div>
      ) : (
        <>
          <div
            className="lume-ai-content lume-ai-thread"
            ref={thread}
            aria-live="polite"
          >
            {!messages.length && (
              <div className="lume-ai-empty">
                <div className="lume-ai-empty-icon">
                  <LumeAI size={24} color="accent" />
                </div>
                <h2>今天想做什么？</h2>
                <p className="lume-ai-empty-sub">
                  查询涉及的内容会发送给你配置的主模型服务。
                </p>
                <div className="lume-ai-prompts">
                  {QUICK_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      className="lume-ai-prompt-card"
                      disabled={busy || !!proposal}
                      onClick={() => submitMessage(item.prompt)}
                    >
                      <strong>{item.title}</strong>
                      <span>{item.desc}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((message, index) => (
              <div key={index} className={`lume-ai-msg-row ${message.role}`}>
                {message.role === "assistant" && (
                  <div className="lume-ai-avatar" aria-hidden="true">
                    <LumeAI size={14} color="accent" />
                  </div>
                )}
                <div className="lume-ai-msg-body">
                  {message.role === "assistant" && tracesByIndex[index] && (
                    <details className="lume-ai-trace-summary">
                      <summary>
                        执行过程（{tracesByIndex[index].trace.length} 步 ·{" "}
                        {tracesByIndex[index].durationSec}s）
                      </summary>
                      <ul className="lume-ai-trace-list">
                        {tracesByIndex[index].trace.map((item) => (
                          <li key={item.id} className="lume-ai-trace-item">
                            <span className="lume-ai-trace-dot">✓</span>
                            <span>
                              {item.label}
                              {item.detail ? (
                                <span className="lume-ai-trace-detail">
                                  · {item.detail}
                                </span>
                              ) : null}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  <p className={`lume-ai-message ${message.role}`}>
                    {message.text}
                  </p>
                  {message.role === "assistant" && (
                    <div
                      className={`lume-ai-msg-actions${
                        copiedIndex === index ? " visible" : ""
                      }`}
                    >
                      <button
                        type="button"
                        className="lume-ai-copy-btn"
                        onClick={() => copyReply(message.text, index)}
                      >
                        {copiedIndex === index ? (
                          <>
                            <Check size={12} /> 已复制
                          </>
                        ) : (
                          <>
                            <Copy size={12} /> 复制
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
            {busy && (
              <div className="lume-ai-msg-row assistant">
                <div className="lume-ai-avatar" aria-hidden="true">
                  <LumeAI size={14} color="accent" />
                </div>
                <div className="lume-ai-progress-card" role="status">
                  <div className="lume-ai-progress-head">
                    <span className="lume-ai-progress-status">
                      <span className="lume-ai-dots">
                        <span />
                        <span />
                        <span />
                      </span>
                      <span>
                        {progress?.detail || "正在连接模型…"}
                        {progress && progress.step > 1
                          ? `（第 ${progress.step} 步）`
                          : ""}
                      </span>
                    </span>
                    <span className="lume-ai-progress-timer">
                      {elapsedSec > 0 ? `${elapsedSec}s` : ""}
                    </span>
                    <button
                      type="button"
                      className="lume-ai-cancel-btn"
                      onClick={() => {
                        cancelled.current = true;
                      }}
                    >
                      停止
                    </button>
                  </div>
                  {progress?.plan && progress.plan.length > 0 && (
                    <ul className="lume-ai-plan-list">
                      {progress.plan.map((item, idx) => (
                        <li
                          key={idx}
                          className={`lume-ai-plan-item ${item.status}`}
                        >
                          <span className="lume-ai-plan-icon" aria-hidden="true">
                            {item.status === "completed"
                              ? "✓"
                              : item.status === "in_progress"
                              ? "●"
                              : item.status === "skipped"
                              ? "–"
                              : "○"}
                          </span>
                          <span>{item.title}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {progress?.trace && progress.trace.length > 0 && (
                    <ul className="lume-ai-trace-list">
                      {progress.trace.map((item) => (
                        <li
                          key={item.id}
                          className={`lume-ai-trace-item ${item.status}`}
                        >
                          <span className="lume-ai-trace-dot" aria-hidden="true">
                            {item.status === "done" ? "✓" : "▸"}
                          </span>
                          <span>
                            {item.label}
                            {item.detail ? (
                              <span className="lume-ai-trace-detail">
                                · {item.detail}
                              </span>
                            ) : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
            {proposal && (
              <div className="lume-ai-proposal">
                <div className="lume-ai-proposal-header">
                  <span>待确认的变更</span>
                </div>
                <div className="lume-ai-proposal-body">{proposal.text}</div>
                <div className="lume-ai-proposal-actions">
                  <button
                    type="button"
                    className="lume-ai-btn-primary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        setProposal(undefined);
                        await proposal.apply();
                        await append({
                          role: "assistant",
                          text: "已完成变更。"
                        });
                      })
                    }
                  >
                    确认变更
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setProposal(undefined)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="lume-ai-composer-wrap">
            <form className="lume-ai-composer" onSubmit={send}>
              <textarea
                ref={composer}
                rows={1}
                aria-label="输入消息"
                placeholder="问问 Lume AI…"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleComposerKeyDown}
              />
              <button
                type="submit"
                className="lume-ai-btn-primary lume-ai-send-btn"
                disabled={busy || !!proposal || !draft.trim()}
                title="发送"
                aria-label="发送"
              >
                <ArrowUp size={16} color="accentForeground" />
              </button>
            </form>
            <div className="lume-ai-composer-hint">
              Enter 发送 · Shift+Enter 换行 · Esc 关闭
            </div>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="lume-ai-error">
          {error}
        </p>
      )}
    </div>
  );
}
