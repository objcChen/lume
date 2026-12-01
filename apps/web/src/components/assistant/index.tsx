import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  EVENTS,
  getId,
  type AssistantMessage,
  type AssistantSession
} from "@notesnook/core";
import { db } from "../../common/db";
import { useStore as useUserStore } from "../../stores/user-store";
import {
  converse,
  listModels,
  testModel,
  type Model,
  type Proposal
} from "./service";
import {
  getModelProfile,
  loadModelSettings,
  modelFromProfile,
  modelRoles,
  protectModelProfile,
  saveModelSettings,
  type ModelRole
} from "./model-settings";
import "./assistant.css";

const emptyModel = (): Model => ({
  base: "",
  model: "",
  protocol: "chat",
  key: ""
});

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
  const [proposal, setProposal] = useState<Proposal>();
  const [showSettings, setShowSettings] = useState(settings);
  useEffect(() => {
    setShowSettings(settings);
    if (settings) setShowHistory(false);
  }, [settings]);
  const [modelSettings, setModelSettings] = useState(() =>
    loadModelSettings(account ?? "")
  );
  const [profileId, setProfileId] = useState(
    () => modelSettings.roles.main ?? ""
  );
  const [profileName, setProfileName] = useState("");
  const [config, setConfig] = useState<Model>(emptyModel);
  const [testResult, setTestResult] = useState("");
  const [modelIds, setModelIds] = useState<string[]>([]);
  const active = useRef(false);
  const running = useRef(false);
  const thread = useRef<HTMLDivElement>(null);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (!account) return;
    const refresh = () => {
      if (useUserStore.getState().user?.id === account && db.isInitialized)
        setHistory(db.settings.getAssistantHistory());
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
    const saved = loadModelSettings(account);
    setModelSettings(saved);
    void loadProfile(saved.roles.main ?? "", saved);
  }, [account, showSettings]);
  useEffect(() => {
    thread.current?.scrollTo({ top: thread.current.scrollHeight });
  }, [messages]);

  function guard() {
    if (
      !active.current ||
      !account ||
      useUserStore.getState().user?.id !== account
    )
      throw new Error("AI 会话已结束。");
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
    setShowHistory(false);
    setShowSettings(false);
    setProposal(undefined);
    setDraft("");
    setError("");
  }
  async function run(job: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await job();
    } catch (error) {
      if (active.current)
        setError(error instanceof Error ? error.message : "请求失败。");
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  }
  function send(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || proposal || !account) return;
    const profile = getModelProfile(loadModelSettings(account), "main");
    if (!profile) {
      setError("请先配置主模型。");
      setShowSettings(true);
      return;
    }
    void run(async () => {
      const config = await modelFromProfile(profile);
      guard();
      const next = await append({ role: "user", text });
      setDraft("");
      const result = await converse(config, next, guard);
      await append({ role: "assistant", text: result.reply });
      setProposal(result.proposal);
    });
  }
  async function loadProfile(id: string, saved = modelSettings) {
    setModelIds([]);
    setTestResult("");
    await run(async () => {
      const profile = saved.profiles.find((entry) => entry.id === id);
      const model = profile ? await modelFromProfile(profile) : emptyModel();
      guard();
      setProfileId(id);
      setProfileName(profile?.name ?? "");
      setConfig(model);
    });
  }
  function assignRole(role: ModelRole, id: string) {
    guard();
    if (!account) return;
    const next = {
      ...modelSettings,
      roles: { ...modelSettings.roles, [role]: id || undefined }
    };
    saveModelSettings(account, next);
    setModelSettings(next);
  }
  function saveConfig(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      if (!account) return;
      guard();
      const id = profileId || getId();
      const profile = await protectModelProfile(
        id,
        profileName.trim() || config.model,
        config
      );
      guard();
      const profiles = [...modelSettings.profiles];
      const index = profiles.findIndex((entry) => entry.id === id);
      if (index === -1) profiles.push(profile);
      else profiles[index] = profile;
      const roles = {
        ...modelSettings.roles,
        main: modelSettings.roles.main ?? id
      };
      const next = { profiles, roles };
      saveModelSettings(account, next);
      setModelSettings(next);
      setProfileId(id);
      setProfileName(profile.name);
      setTestResult("已保存");
    });
  }
  function removeProfile() {
    if (!account || !profileId) return;
    guard();
    const roles = { ...modelSettings.roles };
    for (const role of Object.keys(modelRoles) as ModelRole[]) {
      if (roles[role] === profileId) delete roles[role];
    }
    const next = {
      profiles: modelSettings.profiles.filter(
        (profile) => profile.id !== profileId
      ),
      roles
    };
    saveModelSettings(account, next);
    setModelSettings(next);
    void loadProfile(roles.main ?? "", next);
  }
  return (
    <div className="lume-assistant">
      <header>
        <strong>Lume AI</strong>
        <button
          type="button"
          onClick={() => activate()}
          disabled={busy || !account}
        >
          新会话
        </button>
        <button
          type="button"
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
          onClick={() => {
            setShowHistory(false);
            setShowSettings(!showSettings);
          }}
          disabled={busy || !account}
        >
          配置模型 API
        </button>
        <button type="button" onClick={close} aria-label="关闭 AI">
          ×
        </button>
      </header>
      {!account ? (
        <div className="lume-ai-content">请先登录 Lume</div>
      ) : showSettings ? (
        <form
          className="lume-ai-content lume-ai-settings"
          onSubmit={saveConfig}
        >
          <fieldset disabled={busy} className="lume-ai-settings">
            {(Object.keys(modelRoles) as ModelRole[]).map((role) => (
              <label key={role}>
                {modelRoles[role]}
                <select
                  value={modelSettings.roles[role] ?? ""}
                  onChange={(event) => assignRole(role, event.target.value)}
                >
                  <option value="">
                    {role === "light" ? "跟随主模型" : "未配置"}
                  </option>
                  {modelSettings.profiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <label>
              服务商配置
              <select
                value={profileId}
                onChange={(event) => void loadProfile(event.target.value)}
              >
                <option value="">添加服务商</option>
                {modelSettings.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              配置名称
              <input
                value={profileName}
                onChange={(e) => setProfileName(e.target.value)}
                placeholder="默认使用模型 ID"
              />
            </label>
            <label>
              接口地址
              <input
                required
                type="url"
                value={config.base}
                onChange={(e) => {
                  setConfig({
                    ...config,
                    base: e.target.value,
                    key: "",
                    fallbackKeys: [],
                    model: ""
                  });
                  setModelIds([]);
                }}
                placeholder="https://example.com/v1"
              />
            </label>
            <label>
              协议
              <select
                value={config.protocol}
                onChange={(e) => {
                  setConfig({
                    ...config,
                    protocol: e.target.value as Model["protocol"],
                    model: "",
                    key: "",
                    fallbackKeys: []
                  });
                  setModelIds([]);
                }}
              >
                <option value="chat">OpenAI Chat Completions</option>
                <option value="responses">OpenAI Responses</option>
                <option value="anthropic">Anthropic</option>
                <option value="gemini">Gemini</option>
              </select>
            </label>
            <label>
              API 密钥
              <input
                type="password"
                value={config.key}
                onChange={(e) => {
                  setConfig({ ...config, key: e.target.value });
                  setModelIds([]);
                }}
              />
            </label>
            {(config.fallbackKeys ?? []).map((key, index) => (
              <div className="lume-model-fallback" key={index}>
                <label>
                  备用密钥 {index + 1}
                  <input
                    type="password"
                    value={key}
                    onChange={(event) => {
                      const fallbackKeys = [...(config.fallbackKeys ?? [])];
                      fallbackKeys[index] = event.target.value;
                      setConfig({ ...config, fallbackKeys });
                      setModelIds([]);
                    }}
                  />
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setConfig({
                      ...config,
                      fallbackKeys: config.fallbackKeys?.filter(
                        (_, position) => position !== index
                      )
                    });
                    setModelIds([]);
                  }}
                >
                  移除备用密钥 {index + 1}
                </button>
              </div>
            ))}
            <button
              type="button"
              disabled={(config.fallbackKeys?.length ?? 0) >= 5}
              onClick={() =>
                setConfig({
                  ...config,
                  fallbackKeys: [...(config.fallbackKeys ?? []), ""]
                })
              }
            >
              添加备用密钥
            </button>
            <button
              type="button"
              disabled={busy || !config.base}
              onClick={() =>
                void run(async () => {
                  const ids = await listModels(config);
                  guard();
                  if (!ids.length) throw new Error("服务商未返回可用模型。");
                  setModelIds(ids);
                  setConfig((current) => ({
                    ...current,
                    model: ids.includes(current.model) ? current.model : ""
                  }));
                })
              }
            >
              获取模型列表
            </button>
            <label>
              模型 ID
              {modelIds.length ? (
                <select
                  id="lume-models"
                  value={config.model}
                  required
                  onChange={(event) =>
                    setConfig({ ...config, model: event.target.value })
                  }
                >
                  <option value="" disabled>
                    选择模型
                  </option>
                  {modelIds.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  value={config.model}
                  readOnly
                  placeholder="先获取模型列表"
                />
              )}
            </label>
            <label>
              推理强度
              <select
                value={config.effort ?? "default"}
                onChange={(event) =>
                  setConfig({
                    ...config,
                    effort: event.target.value as Model["effort"]
                  })
                }
              >
                <option value="default">默认</option>
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
              </select>
            </label>
            <label>
              上下文上限
              <input
                type="number"
                min={1024}
                step={1}
                placeholder="默认"
                value={config.context ?? ""}
                onChange={(event) =>
                  setConfig({
                    ...config,
                    context: event.target.valueAsNumber || undefined
                  })
                }
              />
            </label>
            <label>
              输出上限
              <input
                type="number"
                min={256}
                step={1}
                placeholder="默认"
                value={config.output ?? ""}
                onChange={(event) =>
                  setConfig({
                    ...config,
                    output: event.target.valueAsNumber || undefined
                  })
                }
              />
            </label>
            <button
              type="button"
              disabled={!config.model}
              onClick={() =>
                void run(async () => {
                  setTestResult("");
                  const reply = await testModel(config);
                  guard();
                  setTestResult(reply);
                })
              }
            >
              测试模型
            </button>
            {modelSettings.roles.vision && (
              <label>
                测试看图（PNG、JPEG 或 WebP，最大 170 KB）
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (!file || !account) return;
                    void run(async () => {
                      setTestResult("");
                      if (
                        !/^image\/(png|jpeg|webp)$/.test(file.type) ||
                        file.size > 170_000
                      )
                        throw new Error(
                          "请选择 170 KB 以内的 PNG、JPEG 或 WebP 图片。"
                        );
                      const profile = getModelProfile(
                        loadModelSettings(account),
                        "vision"
                      );
                      if (!profile) throw new Error("请先配置看图模型。");
                      const model = await modelFromProfile(profile);
                      const bytes = new Uint8Array(await file.arrayBuffer());
                      let binary = "";
                      for (const byte of bytes)
                        binary += String.fromCharCode(byte);
                      guard();
                      const reply = await testModel(model, {
                        mime: file.type,
                        base64: btoa(binary)
                      });
                      guard();
                      setTestResult(reply);
                    });
                  }}
                />
              </label>
            )}
            {testResult && (
              <output className="lume-ai-message" role="status">
                {testResult}
              </output>
            )}
            <button type="submit" disabled={!config.model}>
              保存服务商配置
            </button>
            {profileId && (
              <button type="button" onClick={removeProfile}>
                移除当前配置
              </button>
            )}
          </fieldset>
        </form>
      ) : showHistory ? (
        <div className="lume-ai-content lume-ai-history">
          <h2>历史会话</h2>
          {!history.length && <p>暂无会话</p>}
          {history.map((session) => (
            <button
              key={session.id}
              type="button"
              onClick={() => activate(session)}
            >
              <strong>{session.title}</strong>
              <small>{new Date(session.updatedAt).toLocaleString()}</small>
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
              <>
                <h2>今天想做什么？</h2>
                <p>查询涉及的内容会发送给你配置的主模型服务。</p>
              </>
            )}
            {messages.map((message, index) => (
              <p key={index} className={`lume-ai-message ${message.role}`}>
                {message.text}
              </p>
            ))}
            {busy && <p>处理中…</p>}
            {proposal && (
              <div className="lume-ai-proposal">
                <p>{proposal.text}</p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      setProposal(undefined);
                      await proposal.apply();
                      await append({ role: "assistant", text: "已完成变更。" });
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
            )}
          </div>
          <form className="lume-ai-composer" onSubmit={send}>
            <input
              aria-label="输入消息"
              placeholder="问问 Lume AI…"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <button
              type="submit"
              disabled={busy || !!proposal || !draft.trim()}
            >
              发送
            </button>
          </form>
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
