import type { Editor } from "@tiptap/core";
import type { FamilyNoteAccess } from "@notesnook/common";
import { TagSuggestions } from "./tag-suggestions.js";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  applyRewrite,
  isCurrent,
  modelURL,
  requestRewrite,
  type RewriteSelection
} from "./rewrite.js";

type ModelSettings = { base: string; model: string };

function readSettings(): ModelSettings {
  try {
    const value = JSON.parse(
      localStorage.getItem("familyRewrite:model") || "{}"
    );
    if (typeof value.base === "string" && typeof value.model === "string")
      return value;
  } catch {
    /* Device storage may be disabled. */
  }
  return { base: "", model: "" };
}

export function RewritePanel({
  editor, familyNotes, selection,
  onClose
}: {
  editor: Editor; familyNotes?: FamilyNoteAccess;
  selection?: RewriteSelection;
  onClose: () => void;
}) {
  const [scope,setScope] = useState<string>();
  const [tagsOpen,setTagsOpen] = useState(false);
  // A scope is pinned when the panel opens. Read current authorization again
  // immediately before sending or applying, even if the component stayed mounted.
  const access = useRef(familyNotes).current;
  const [models, setModels] = useState<Awaited<ReturnType<NonNullable<FamilyNoteAccess["models"]>>>>();
  const native = Boolean(access?.models);
  useEffect(() => {
    let live = true;
    access?.inspect().then(s => { if (live && typeof s === "string") setScope(s); }).catch(() => {});
    access?.models?.().then(value => { if (live) setModels(value); }).catch(() => {});
    return () => {live = false;};
  }, [access]);
  const authorized = async () => Boolean(scope && access && await access.inspect() === scope);
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController>();
  const [settings, setSettings] = useState(readSettings);
  const [enabled, setEnabled] = useState(() =>
    Boolean(settings.base && settings.model)
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState("");
  const active = native ? Boolean(models?.main) : enabled;
  const canTag = native ? Boolean(models?.light) : enabled;

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      request.current?.abort();
      element.close();
    };
  }, []);

  function close() {
    request.current?.abort();
    onClose();
  }

  async function generate() {
    if (!active || !selection || request.current) return;
    if (!isCurrent(selection)) {
      setError("笔记已变化，请重新选择原文。");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 45000);
    setBusy(true);
    setError("");
    try {
      if (!await authorized() || !isCurrent(selection) || controller.signal.aborted)
        throw new Error("这篇笔记当前不可用于 AI。");
      let text: string;
      if (native) {
        if (!access?.generate || !scope || !models?.main) throw new Error("请先在设置中选择主模型。");
        const result = await access.generate(scope, "rewrite", selection.text, models.main);
        if ("error" in result) throw new Error(result.error);
        text = result.text;
      } else {
        text = await requestRewrite(modelURL(settings.base), settings.model, selection.text, controller.signal);
      }
      if (controller.signal.aborted) return;
      if (
        !(await authorized()) ||
        !isCurrent(selection) ||
        controller.signal.aborted
      )
        throw new Error("笔记或访问权限已变化，请重新选择原文。");
      setPreview(text);
    } catch (e) {
      setError(
        controller.signal.aborted
          ? "请求已停止。"
          : e instanceof Error
          ? e.message
          : "无法连接家庭模型。"
      );
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) request.current = undefined;
      setBusy(false);
    }
  }

  return createPortal(
    <dialog
      className="family-rewrite"
      ref={dialog}
      aria-label="AI 改写选区"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <h2>{tagsOpen ? "当前笔记的建议标签" : "AI 改写选区"}</h2>
      {tagsOpen && access && scope ? <TagSuggestions editor={editor} scope={scope} access={access} base={models?.light?.base ?? settings.base} model={models?.light?.model ?? settings.model} nativeModel={models?.light} close={close} /> : <>
      {canTag && access && scope && !busy && !preview &&
        <button type="button" onClick={() => setTagsOpen(true)}>为当前笔记建议标签</button>}
      {(active || canTag) && !scope && <p>仅支持当前账号可编辑的普通笔记。保险库和仅本机笔记不会发送。</p>}
      {!active && native ? (
        <p>在设置 → 模型中选择主模型后，就可以改写选区。</p>
      ) : !active ? (
        <>
          <label>
            家庭模型 API 地址
            <input
              type="url"
              autoCapitalize="none"
              spellCheck={false}
              value={settings.base}
              placeholder="https://model.home.arpa/v1"
              onChange={(e) =>
                setSettings({ ...settings, base: e.target.value })
              }
            />
          </label>
          <label>
            模型名称
            <input
              value={settings.model}
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) =>
                setSettings({ ...settings, model: e.target.value })
              }
            />
          </label>
          <p>在这台设备启用后，每次改写都要先确认发送选区。</p>
        </>
      ) : (
        <>
          <p>
            模型：{models?.main?.model ?? settings.model} · {models?.main?.base ?? settings.base}
          </p>
          {!native && !preview && !busy && (
            <button
              type="button"
              onClick={() => {
                try {
                  localStorage.removeItem("familyRewrite:model");
                } catch {
                  /* Optional. */
                }
                setEnabled(false);
                setError("");
              }}
            >
              关闭或更改模型
            </button>
          )}
          {!selection ? (
            <p>请在一个段落中选择格式一致的文字（最多 8,000 个字符）。</p>
          ) : (
            <>
              <p>选中的原文</p>
              <pre>{selection.text}</pre>
              {preview ? (
                <>
                  <p>改写预览</p>
                  <pre>{preview}</pre>
                </>
              ) : (
                <p>
                  点「发送选区并预览」会把上方原文发送给这个模型服务。
                </p>
              )}
            </>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="family-rewrite-actions">
        <button type="button" onClick={close}>
          取消
        </button>
        {!native && !active && (
          <button
            type="button"
            disabled={!settings.base.trim() || !settings.model.trim()}
            onClick={() => {
              try {
                modelURL(settings.base);
                localStorage.setItem(
                  "familyRewrite:model",
                  JSON.stringify(settings)
                );
                setEnabled(true);
                setError("");
              } catch {
                setError("请检查模型地址及本机存储权限。");
              }
            }}
          >
            保存并启用
          </button>
        )}
        {active &&
          selection &&
          (preview ? (
            <button
              type="button"
              onClick={async () => {
                if (await authorized().catch(() => false) && applyRewrite(selection, preview)) close();
                else setError("笔记或段落格式已变化，请重新选择原文。");
              }}
            >
              应用改写
            </button>
          ) : (
            <button
              type="button"
              disabled={!scope || busy}
              onClick={generate}
            >
              {busy ? "正在生成…" : "发送选区并预览"}
            </button>
          ))}
      </div></>}
    </dialog>,
    document.body
  );
}
