import { useEffect, useRef, useState } from "react";
import { useEditorStore } from "../../stores/editor-store";
import { useKeyStore } from "../../interfaces/key-store";
import { useStore as useUserStore } from "../../stores/user-store";
import { SharePeople } from "./actions";
import { db } from "../../common/db";
import {
  clearSharing,
  createIncomingNotebookNote,
  pollSharing,
  sharingAccount,
  useSharedNotes,
  type SharedNote
} from "./service";

export function useSharingRuntime() {
  const subject = useUserStore((store) => store.user?.id);
  const locked = useKeyStore((store) => store.isLocked);
  useEffect(() => {
    if (!subject || locked || !sharingAccount()) return;
    const poll = () => {
      if (!document.hidden) void pollSharing();
    };
    poll();
    const timer = window.setInterval(poll, 3000);
    window.addEventListener("online", poll);
    document.addEventListener("visibilitychange", poll);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", poll);
      document.removeEventListener("visibilitychange", poll);
      clearSharing();
    };
  }, [subject, locked]);
}

export function SharedNotes({
  account,
  close,
  notebookId
}: {
  account: string;
  close: () => void;
  notebookId?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const notes = useSharedNotes((state) => state.notes);
  const notebook = useSharedNotes((state) =>
    notebookId ? state.incomingNotebooks[notebookId] : undefined
  );
  const visible = Object.values(notes).filter(
    (note) => !notebookId || note.shareId === notebookId
  );
  const loaded = useSharedNotes((state) => state.loaded);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const creationRequest = useRef<string>();
  const [waitingFor, setWaitingFor] = useState<string>();
  useEffect(() => {
    dialog.current?.showModal();
    void pollSharing();
  }, [account]);
  const create = async () => {
    if (!notebookId || sharingAccount() !== account) return;
    setLoading(true);
    setError("");
    const id = (creationRequest.current ??= crypto.randomUUID());
    try {
      await createIncomingNotebookNote(notebookId, id);
      creationRequest.current = undefined;
      setWaitingFor(`lume-${notebookId}-by-${id}`);
    } catch (error) {
      setError(error instanceof Error ? error.message : "无法新建共享笔记。");
    } finally {
      setLoading(false);
    }
  };
  const awaitingSync = !!waitingFor && !notes[waitingFor];
  const open = async (note: SharedNote) => {
    setLoading(true);
    setError("");
    try {
      if (sharingAccount() !== account) return;
      if (!(await db.notes.note(note.id))) {
        if (
          note.owner ||
          !note.id.startsWith("lume-") ||
          (await db.notes.exists(note.id))
        )
          throw new Error("无法打开共享笔记。");
        if (sharingAccount() !== account) return;
        // Store only an opaque local placeholder. The regular editor loads the
        // encrypted shared document when the active account has access.
        await db.notes.add({ id: note.id, title: "共享笔记", localOnly: true });
      }
      if (
        sharingAccount() !== account ||
        !useSharedNotes.getState().notes[note.id]
      )
        return;
      await useEditorStore.getState().openSession(note.id);
      close();
    } catch {
      setError("无法打开共享笔记。");
    } finally {
      setLoading(false);
    }
  };
  return (
    <dialog
      className="lume-assistant"
      ref={dialog}
      onClose={close}
      aria-label="共享"
      style={{
        height: "min(80vh, 720px)",
        width: "min(720px, calc(100% - 24px))"
      }}
    >
      <header>
        <strong>{notebook || "共享"}</strong>
        {notebook && (
          <button
            type="button"
            disabled={loading || awaitingSync}
            onClick={() => void create()}
          >
            新建笔记
          </button>
        )}
        <button type="button" onClick={close}>
          关闭
        </button>
      </header>
      <div className="lume-ai-content lume-ai-history">
        {error && <p role="alert">{error}</p>}
        {awaitingSync && <p role="status">正在同步新笔记…</p>}
        {!loaded ? (
          <p>正在加载…</p>
        ) : visible.length === 0 ? (
          <p>暂无共享笔记</p>
        ) : (
          visible.map((note) => (
            <button
              key={note.id}
              type="button"
              onClick={() => void open(note)}
              disabled={loading}
            >
              <strong>
                <SharePeople size={14} /> {note.title || "无标题"}
              </strong>
              {note.headline && <span className="lume-shared-preview">{note.headline}</span>}
              <small>
                {[note.notebookTitle, note.owner ? "我共享的" : "共享给我的"]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </button>
          ))
        )}
      </div>
    </dialog>
  );
}
