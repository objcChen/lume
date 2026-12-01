import type { Editor } from "@notesnook/editor";
import {
  DOMParser as EditorParser,
  DOMSerializer,
  type Node as ProseMirrorNode
} from "@notesnook/editor/prosemirror.js";
import CreationIcon from "mdi-react/CreationIcon";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { useTabStore } from "../hooks/useTabStore";
import { postAsyncWithTimeout } from "../utils";
import { EditorEvents } from "../utils/editor-events";
import {
  parseNoteAssistantReply,
  safeAssistantHtml
} from "./note-assistant-format";
import styles from "./note-assistant.module.css";

const openEvent = "lume:note-assistant";

type Scope = {
  scope: string;
  model?: { provider: string; model: string; base: string };
};
type Snapshot = {
  doc: ProseMirrorNode;
  from: number;
  to: number;
  selected: boolean;
  content: string;
  title?: string;
  protectedContent: boolean;
};
type Message = { role: "user" | "assistant"; text: string };

export function NoteAssistantButton({ tabId }: { tabId: string }) {
  return (
    <button
      type="button"
      aria-label="笔记 AI"
      title="笔记 AI"
      className={styles.trigger}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() =>
        window.dispatchEvent(new CustomEvent(openEvent, { detail: tabId }))
      }
    >
      <CreationIcon size={22} />
    </button>
  );
}

export function NoteAssistant({
  editor,
  tabId,
  noteId
}: {
  editor: Editor;
  tabId: string;
  noteId?: string;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const activeTab = useTabStore((state) => state.currentTab);
  useEffect(() => {
    function open(event: Event) {
      if (
        (event as CustomEvent).detail !== tabId ||
        activeTab !== tabId ||
        !editor.isEditable ||
        editor.isDestroyed
      )
        return;
      const { selection, doc, schema } = editor.state;
      const selected = !selection.empty;
      const from = selected ? selection.from : 0;
      const to = selected ? selection.to : doc.content.size;
      const fragment = selected ? doc.slice(from, to).content : doc.content;
      const wrapper = document.createElement("div");
      wrapper.appendChild(
        DOMSerializer.fromSchema(schema).serializeFragment(fragment)
      );
      // Supported text markup is sent to the model. Preserve media, links and
      // other rich content the model cannot safely recreate.
      let protectedContent = false;
      fragment.descendants((node) => {
        if (
          node.marks.some(
            (mark) =>
              ![
                "bold",
                "italic",
                "underline",
                "strike",
                "code",
                "subscript",
                "superscript",
                "highlight",
                "textStyle"
              ].includes(mark.type.name)
          ) ||
          (!node.isText &&
            ![
              "paragraph",
              "heading",
              "hardBreak",
              "horizontalRule",
              "blockquote",
              "bulletList",
              "orderedList",
              "listItem",
              "codeBlock",
              "table",
              "tableRow",
              "tableHeader",
              "tableCell"
            ].includes(node.type.name))
        )
          protectedContent = true;
      });
      const next: Snapshot = {
        doc,
        from,
        to,
        selected,
        content: safeAssistantHtml(wrapper.innerHTML),
        title: editorTitles[tabId]?.current?.value,
        protectedContent
      };
      // WKWebView needs the modal and input focus in the original tap.
      flushSync(() => setSnapshot(next));
    }
    window.addEventListener(openEvent, open);
    return () => window.removeEventListener(openEvent, open);
  }, [activeTab, editor, tabId]);
  useEffect(() => {
    setSnapshot(undefined);
  }, [activeTab, noteId]);

  if (!snapshot || activeTab !== tabId) return null;
  return (
    <NoteConversation
      editor={editor}
      tabId={tabId}
      noteId={noteId}
      snapshot={snapshot}
      close={() => setSnapshot(undefined)}
    />
  );
}

function NoteConversation({
  editor,
  tabId,
  noteId,
  snapshot,
  close
}: {
  editor: Editor;
  tabId: string;
  noteId?: string;
  snapshot: Snapshot;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const busyRef = useRef(false);
  const applying = useRef(false);
  const saveEdit = useRef<() => Promise<void>>();
  const [scope, setScope] = useState<Scope>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const call = (value: object, timeout = 5000) =>
    postAsyncWithTimeout(
      EditorEvents.familyNote,
      value,
      tabId,
      noteId,
      undefined,
      timeout
    );
  const current = () =>
    !editor.isDestroyed &&
    editor.isEditable &&
    editor.state.doc.eq(snapshot.doc) &&
    useTabStore.getState().currentTab === tabId &&
    useTabStore.getState().getCurrentNoteId() === noteId;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    input.current?.focus({ preventScroll: true });
    return () => element.close();
  }, []);

  useEffect(() => {
    const holdWhileSaving = (event: Event) => {
      if (applying.current) event.preventDefault();
    };
    window.addEventListener("handleBackPress", holdWhileSaving);
    return () => window.removeEventListener("handleBackPress", holdWhileSaving);
  }, []);

  useEffect(() => {
    alive.current = true;
    void call({ action: "assistant-scope" })
      .then((result) => {
        if (!alive.current) return;
        if (!result?.scope) setError("这篇笔记当前不可用于 AI。");
        else {
          setScope(result);
          if (!result.model) setError("请先在设置 → 模型中选择主模型。");
        }
      })
      .catch(() => {
        if (alive.current) setError("无法连接编辑器。");
      });
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    transcript.current?.scrollTo({
      top: transcript.current.scrollHeight,
      behavior: "smooth"
    });
  }, [messages, busy, preview, error]);

  async function send(text: string) {
    if (!scope?.model || !text.trim() || busyRef.current) return;
    if (!current()) {
      setError("原文已有更新，请重新打开笔记 AI。");
      return;
    }
    const next: Message[] = [...messages, { role: "user", text: text.trim() }];
    busyRef.current = true;
    setBusy(true);
    setMessages(next);
    setDraft("");
    setError("");
    setPreview(undefined);
    try {
      const result = await call(
        {
          action: "assistant-chat",
          scope: scope.scope,
          expected: scope.model,
          input: JSON.stringify({
            range: snapshot.selected ? "selection" : "note",
            title: snapshot.title,
            originalHtml: snapshot.content,
            previousDraftHtml: preview,
            conversation: next.slice(-8)
          })
        },
        42000
      );
      if (!alive.current) return;
      if (!result?.text) throw new Error(result?.error || "模型请求未完成。");
      const reply = parseNoteAssistantReply(result.text);
      setMessages([...next, { role: "assistant", text: reply.reply }]);
      setPreview(reply.html);
    } catch (error) {
      if (alive.current)
        setError(error instanceof Error ? error.message : "模型请求失败。");
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function apply() {
    if (preview === undefined || busyRef.current || snapshot.protectedContent)
      return;
    busyRef.current = true;
    applying.current = true;
    setBusy(true);
    setSaving(true);
    setError("");
    try {
      const access = await call({ action: "assistant-scope" });
      if (!alive.current) return;
      if (!scope || access?.scope !== scope.scope)
        throw new Error("原文或权限已有更新，请重新选择后重试。");
      if (!saveEdit.current) {
        if (!current()) throw new Error("原文已有更新，请重新打开笔记 AI。");
        const wrapper = document.createElement("div");
        wrapper.innerHTML = preview;
        const { state, view } = editor;
        const parser = EditorParser.fromSchema(state.schema);
        const { from, to } = snapshot;
        const transaction = snapshot.selected
          ? state.tr.replaceRange(from, to, parser.parseSlice(wrapper))
          : state.tr.replaceWith(from, to, parser.parse(wrapper).content);
        if (!transaction.docChanged) throw new Error("生成结果与原文相同。");
        const controller = editorControllers[tabId];
        if (!controller) throw new Error("无法连接编辑器。");
        saveEdit.current = controller.applyAssistantEdit(editor, () =>
          view.dispatch(transaction.setMeta("ignoreEdit", true).scrollIntoView())
        );
      }
      await saveEdit.current();
      if (alive.current) close();
    } catch (error) {
      if (alive.current)
        setError(error instanceof Error ? error.message : "无法应用变更。");
    } finally {
      busyRef.current = false;
      applying.current = false;
      if (alive.current) {
        setSaving(false);
        setBusy(false);
      }
    }
  }

  return createPortal(
    <dialog
      ref={dialog}
      className={styles.sheet}
      onCancel={(event) => {
        event.preventDefault();
        if (!applying.current) close();
      }}
      aria-label="笔记 AI"
    >
      <div className={styles.frame}>
        <header className={styles.header}>
          <div className={styles.mark}>
            <CreationIcon size={21} />
          </div>
          <div className={styles.heading}>
            <strong>笔记 AI</strong>
            <span>{snapshot.selected ? "已选内容" : "整篇笔记"}</span>
          </div>
          <button
            type="button"
            aria-label="关闭"
            className={styles.close}
            disabled={saving}
            onClick={() => {
              if (!applying.current) close();
            }}
          >
            ×
          </button>
        </header>
        <div className={styles.transcript} ref={transcript}>
          {!messages.length ? (
            <div className={styles.intro}>
              <strong>想怎样调整这段内容？</strong>
              <p>
                {snapshot.selected ? "选中的内容" : "这篇笔记的正文"}
                将发送给你配置的主模型服务。
              </p>
              <div className={styles.chips}>
                {["润色表达", "整理成要点", "调整标题和段落格式"].map(
                  (text) => (
                    <button
                      key={text}
                      type="button"
                      disabled={!scope?.model}
                      onClick={() => void send(text)}
                    >
                      {text}
                    </button>
                  )
                )}
              </div>
            </div>
          ) : null}
          {messages.map((message, index) => (
            <div
              key={index}
              className={`${styles.bubble} ${
                message.role === "user" ? styles.user : ""
              }`}
            >
              {message.text}
            </div>
          ))}
          {preview !== undefined ? (
            <div className={styles.preview}>
              <strong>修改预览</strong>
              {preview ? (
                <div
                  className={styles.rich}
                  dangerouslySetInnerHTML={{ __html: preview }}
                />
              ) : (
                <p>清除{snapshot.selected ? "选区" : "正文"}</p>
              )}
              {snapshot.protectedContent ? (
                <p>原文含链接、媒体或其他特殊块，选取文本部分后可应用改写。</p>
              ) : (
                <button
                  className={styles.primary}
                  type="button"
                  disabled={busy}
                  onClick={() => void apply()}
                >
                  应用到{snapshot.selected ? "选区" : "正文"}
                </button>
              )}
            </div>
          ) : null}
          {busy ? (
            <div role="status" className={styles.status}>
              {saving ? "正在保存到笔记…" : "正在处理…"}
            </div>
          ) : null}
          {error ? (
            <div role="alert" className={styles.status}>
              {error}
            </div>
          ) : null}
        </div>
        <form
          className={styles.composer}
          onSubmit={(event) => {
            event.preventDefault();
            void send(draft);
          }}
        >
          <textarea
            ref={input}
            rows={2}
            maxLength={1600}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label="AI 消息"
            placeholder="例如：把这段改成更简洁的清单…"
          />
          <button
            type="submit"
            aria-label="发送"
            className={styles.send}
            disabled={busy || !scope?.model || !draft.trim()}
          >
            ↑
          </button>
        </form>
      </div>
    </dialog>,
    document.body
  );
}
