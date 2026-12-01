import { type AssistantMessage } from "@notesnook/core";
import { type Editor, getHTMLFromFragment } from "@notesnook/editor";
import { parseNoteAssistantReply } from "@notesnook/editor/note-assistant-format.js";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import { isLockedSession, useEditorStore } from "../../stores/editor-store";
import { useStore as useUserStore } from "../../stores/user-store";
import { generateNoteReply } from "./service";
import {
  getModelProfile,
  loadModelSettings,
  modelFromProfile
} from "./model-settings";
import { LumeAI } from "../icons";
import "./assistant.css";

const eventName = "lume:note-assistant";
export function openNoteAssistant() {
  window.dispatchEvent(new Event(eventName));
}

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
  const input = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  useLayoutEffect(() => {
    active.current = true;
    dialog.current?.showModal();
    input.current?.focus();
    return () => {
      active.current = false;
    };
  }, []);
  async function send(event: FormEvent) {
    event.preventDefault();
    if (busy || !draft.trim()) return;
    const next: AssistantMessage[] = [
      ...messages,
      { role: "user", text: draft.trim() }
    ];
    setBusy(true);
    setError("");
    setPreview(undefined);
    try {
      const profile = getModelProfile(
        loadModelSettings(account),
        selected ? "light" : "main"
      );
      if (!profile) throw new Error("请在设置中配置模型 API。");
      const model = await modelFromProfile(profile);
      if (!active.current || useUserStore.getState().user?.id !== account)
        return;
      const result = parseNoteAssistantReply(
        await generateNoteReply(model, content, next)
      );
      if (!active.current || useUserStore.getState().user?.id !== account)
        return;
      setMessages([...next, { role: "assistant", text: result.reply }]);
      setPreview(result.html);
      setDraft("");
    } catch (error) {
      if (active.current)
        setError(error instanceof Error ? error.message : "请求失败。");
    } finally {
      if (active.current) setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      onClose={close}
      onCancel={(event) => {
        if (saving) event.preventDefault();
      }}
      aria-label="笔记 AI"
      className="lume-assistant lume-note-ai"
    >
      <header>
        <strong>笔记 AI</strong>
        <button type="button" onClick={close} disabled={saving}>
          关闭
        </button>
      </header>
      <div className="lume-ai-content lume-ai-thread" aria-live="polite">
        {!messages.length && (
          <p>{selected ? "正在使用选中内容" : "正在使用整篇笔记"}</p>
        )}
        {messages.map((message, index) => (
          <p key={index} className={`lume-ai-message ${message.role}`}>
            {message.text}
          </p>
        ))}
        {busy && <p>处理中…</p>}
        {error && <p role="alert">{error}</p>}
        {preview !== undefined && (
          <div className="lume-ai-proposal">
            {preview ? (
              <div dangerouslySetInnerHTML={{ __html: preview }} />
            ) : (
              <p>清空{selected ? "选中内容" : "正文"}</p>
            )}
            <button
              type="button"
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
          </div>
        )}
      </div>
      <form className="lume-ai-composer" onSubmit={(event) => void send(event)}>
        <input
          ref={input}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="想怎样修改这篇笔记？"
          aria-label="笔记 AI 指令"
        />
        <button type="submit" disabled={saving || busy || !draft.trim()}>
          发送
        </button>
      </form>
    </dialog>
  );
}
