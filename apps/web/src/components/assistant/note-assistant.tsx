import { type AgentProgress, type AssistantMessage } from "@notesnook/core";
import { type Editor, getHTMLFromFragment } from "@notesnook/editor";
import { parseNoteAssistantReply } from "@notesnook/editor/note-assistant-format.js";
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import { isLockedSession, useEditorStore } from "../../stores/editor-store";
import { useStore as useUserStore } from "../../stores/user-store";
import { generateNoteReply } from "./service";
import {
  getModelProfile,
  modelFromProfile,
  syncModelSettingsFromAccount
} from "./model-settings";
import { ArrowUp, Check, Close, Copy, LumeAI } from "../icons";
import "./assistant.css";

const eventName = "lume:note-assistant";
export function openNoteAssistant() {
  window.dispatchEvent(new Event(eventName));
}

const NOTE_QUICK_ACTIONS = [
  { label: "润色表达", prompt: "请润色这段内容，让表达更流畅自然，保留原意。" },
  { label: "提炼摘要", prompt: "请用简洁的要点提炼核心内容摘要。" },
  { label: "修正错别字", prompt: "请修正其中的错别字、标点和语病，不要大幅改写风格。" },
  { label: "整理为要点", prompt: "请把内容整理成结构清晰的条理化列表。" },
  { label: "翻译为英文", prompt: "请将内容翻译为地道、自然的英文。" }
];

export function NoteAssistant({
  editor,
  sessionId,
  persist
}: {
  editor: Editor;
  sessionId: string;
  persist: () => void | Promise<void>;
}) {
  const [request, setRequest] = useState<{
    account: string;
    document: typeof editor.state.doc;
    selection: { from: number; to: number } | undefined;
    content: string;
  }>();
  const applied = useRef<{ html: string; document: typeof editor.state.doc }>();
  const canEdit = () => {
    const session = useEditorStore.getState().getActiveSession(["default"]);
    return (
      !editor.isDestroyed &&
      editor.isEditable &&
      session &&
      session.id === sessionId &&
      !isLockedSession(session) &&
      !session.needsHydration
    );
  };
  const open = () => {
    const account = useUserStore.getState().user?.id;
    if (!account || !canEdit()) return;
    const { doc, selection } = editor.state;
    applied.current = undefined;
    const range = !selection.empty
      ? { from: selection.from, to: selection.to }
      : undefined;
    setRequest({
      account,
      document: doc,
      selection: range,
      content: getHTMLFromFragment(
        range ? doc.slice(range.from, range.to).content : doc.content,
        editor.schema
      )
    });
  };
  useLayoutEffect(() => {
    window.addEventListener(eventName, open);
    return () => window.removeEventListener(eventName, open);
  }, [editor, sessionId]);
  const activeSession = useEditorStore((state) =>
    state.getActiveSession(["default"])
  );
  const account = useUserStore((state) => state.user?.id);
  const visible = canEdit() && activeSession?.id === sessionId && !!account;
  if (!visible) return null;
  return (
    <>
      <button
        className="lume-note-ai-trigger"
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={open}
        title="笔记 AI"
        aria-label="笔记 AI"
      >
        <LumeAI size={16} color="accent" />
      </button>
      {request && request.account === account && (
        <NoteConversation
          content={request.content}
          account={request.account}
          selected={!!request.selection}
          close={() => setRequest(undefined)}
          apply={async (html) => {
            const pending = applied.current;
            const expected = pending?.document ?? request.document;
            if (
              !canEdit() ||
              !expected.eq(editor.state.doc) ||
              (pending && pending.html !== html) ||
              useUserStore.getState().user?.id !== request.account
            )
              throw new Error("笔记已更新，请重新打开笔记 AI。");
            if (!pending) {
              const chain = editor.chain().setMeta("preventSave", true);
              let changed: boolean;
              if (!request.selection)
                changed = chain.setContent(html, true).run();
              else if (html)
                changed = chain.insertContentAt(request.selection, html).run();
              else changed = chain.deleteRange(request.selection).run();
              if (!changed) throw new Error("无法应用编辑结果。");
              applied.current = { html, document: editor.state.doc };
            }
            await persist();
            setRequest(undefined);
          }}
        />
      )}
    </>
  );
}

function NoteConversation({
  content,
  account,
  selected,
  close,
  apply
}: {
  content: string;
  account: string;
  selected: boolean;
  close: () => void;
  apply: (html: string) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const active = useRef(false);
  const cancelled = useRef(false);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<AgentProgress>();
  const [elapsedSec, setElapsedSec] = useState(0);
  const [saving, setSaving] = useState(false);
  const [copiedIndex, setCopiedIndex] = useState<number>();

  useLayoutEffect(() => {
    active.current = true;
    dialog.current?.showModal();
    input.current?.focus();
    return () => {
      active.current = false;
    };
  }, []);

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
  }, [messages, busy, progress, preview, error]);

  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  async function submitText(text: string) {
    const trimmed = text.trim();
    if (busy || saving || !trimmed) return;
    const next: AssistantMessage[] = [
      ...messages,
      { role: "user", text: trimmed }
    ];
    cancelled.current = false;
    setBusy(true);
    setProgress(undefined);
    setError("");
    setPreview(undefined);
    setMessages(next);
    setDraft("");
    try {
      const syncedSettings = await syncModelSettingsFromAccount(account);
      const profile = getModelProfile(
        syncedSettings,
        selected ? "light" : "main",
        account
      );
      if (!profile) throw new Error("请在设置中配置模型 API。");
      const model = await modelFromProfile(profile);
      const guard = () => {
        if (cancelled.current) throw new Error("已取消当前任务。");
        if (!active.current || useUserStore.getState().user?.id !== account)
          throw new Error("笔记 AI 会话已结束。");
      };
      guard();
      const result = parseNoteAssistantReply(
        await generateNoteReply(model, content, next, {
          guard,
          onProgress: (nextProgress) => {
            if (active.current && !cancelled.current) setProgress(nextProgress);
          }
        })
      );
      guard();
      setMessages([...next, { role: "assistant", text: result.reply }]);
      setPreview(result.html);
    } catch (error) {
      if (active.current)
        setError(error instanceof Error ? error.message : "请求失败。");
    } finally {
      if (active.current) {
        setBusy(false);
        setProgress(undefined);
      }
    }
  }

  function send(event: FormEvent) {
    event.preventDefault();
    void submitText(draft);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void submitText(draft);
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
    <dialog
      ref={dialog}
      onClose={close}
      onCancel={(event) => {
        if (saving) event.preventDefault();
      }}
      onClick={(event) => {
        if (event.target === dialog.current && !saving) close();
      }}
      aria-label="笔记 AI"
      className="lume-assistant lume-note-ai"
    >
      <header>
        <div className="lume-ai-title-group">
          <LumeAI size={17} color="accent" />
          <strong>笔记 AI</strong>
          <span className="lume-ai-badge accent">
            {selected ? "选中内容" : "整篇笔记"}
          </span>
        </div>
        {messages.length > 0 && (
          <button
            type="button"
            disabled={busy || saving}
            onClick={() => {
              setMessages([]);
              setPreview(undefined);
              setError("");
              input.current?.focus();
            }}
          >
            清空
          </button>
        )}
        <button
          type="button"
          className="lume-ai-icon-btn"
          onClick={close}
          disabled={saving}
          title="关闭"
          aria-label="关闭"
        >
          <Close size={16} />
        </button>
      </header>
      <div
        ref={thread}
        className="lume-ai-content lume-ai-thread"
        aria-live="polite"
      >
        {!messages.length && (
          <div className="lume-ai-empty">
            <div className="lume-ai-empty-icon">
              <LumeAI size={22} color="accent" />
            </div>
            <p className="lume-ai-empty-sub">
              {selected
                ? "已选定片段，可以直接让 AI 改写、润色或翻译"
                : "正在基于整篇笔记对话，可直接提炼摘要或优化排版"}
            </p>
            <div className="lume-ai-chips">
              {NOTE_QUICK_ACTIONS.map((action) => (
                <button
                  key={action.label}
                  type="button"
                  className="lume-ai-chip"
                  disabled={busy || saving}
                  onClick={() => void submitText(action.prompt)}
                >
                  {action.label}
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
                  <span>{progress?.detail || "正在处理…"}</span>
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
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="lume-ai-error">
            {error}
          </p>
        )}
        {preview !== undefined && (
          <div className="lume-ai-proposal">
            <div className="lume-ai-proposal-header">
              <span>编辑预览（{selected ? "替换选中内容" : "替换整篇正文"}）</span>
            </div>
            <div className="lume-ai-proposal-body rich">
              {preview ? (
                <div dangerouslySetInnerHTML={{ __html: preview }} />
              ) : (
                <p>清空{selected ? "选中内容" : "正文"}</p>
              )}
            </div>
            <div className="lume-ai-proposal-actions">
              <button
                type="button"
                className="lume-ai-btn-primary"
                disabled={saving}
                onClick={async () => {
                  setSaving(true);
                  setError("");
                  try {
                    await apply(preview);
                  } catch (error) {
                    setError((error as Error).message);
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                {saving ? "正在保存…" : "应用编辑"}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => setPreview(undefined)}
              >
                放弃
              </button>
            </div>
          </div>
        )}
      </div>
      <div className="lume-ai-composer-wrap">
        <form className="lume-ai-composer" onSubmit={send}>
          <textarea
            ref={input}
            rows={1}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="想怎样修改这篇笔记？（Enter 发送，Shift+Enter 换行）"
            aria-label="笔记 AI 指令"
          />
          <button
            type="submit"
            className="lume-ai-btn-primary lume-ai-send-btn"
            disabled={saving || busy || !draft.trim()}
            title="发送"
            aria-label="发送"
          >
            <ArrowUp size={16} color="accentForeground" />
          </button>
        </form>
      </div>
    </dialog>
  );
}
