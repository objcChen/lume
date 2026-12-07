import {
  endpoint,
  EVENTS,
  inferModelLimits,
  MAX_MODEL_CONTEXT,
  MAX_MODEL_OUTPUT,
  MIN_MODEL_CONTEXT,
  MIN_MODEL_OUTPUT,
  type Effort,
  type Protocol
} from "@notesnook/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { db } from "../../common/db";
import {
  getModelProfile,
  limitsForProviderModel,
  loadModelSettings,
  localDay,
  modelFromProfile,
  modelRoles,
  providerKeys,
  readUsage,
  saveModelSettings,
  saveProviderKeys,
  syncModelSettingsFromAccount,
  type ModelRole,
  type ModelSettings,
  type Provider,
  type ProviderModel,
  type RoleSettings,
  type UsageRow
} from "./model-settings";
import { listProviderModels, providerQuota, testModel } from "./service";

const protocols: Record<Protocol, string> = {
  chat: "OpenAI 兼容",
  responses: "OpenAI Responses",
  anthropic: "Anthropic",
  gemini: "Gemini"
};

const efforts: Record<Effort, string> = {
  default: "默认",
  low: "低",
  medium: "中",
  high: "高"
};

const presets: Array<[string, Protocol, string]> = [
  ["OpenAI", "responses", "https://api.openai.com/v1"],
  ["Anthropic", "anthropic", "https://api.anthropic.com/v1"],
  ["Gemini", "gemini", "https://generativelanguage.googleapis.com/v1beta"],
  ["OpenRouter", "chat", "https://openrouter.ai/api/v1"],
  ["DeepSeek", "chat", "https://api.deepseek.com/v1"],
  ["通义千问", "chat", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
  ["Ollama", "chat", "http://localhost:11434/v1"],
  ["LM Studio", "chat", "http://localhost:1234/v1"],
  ["自定义", "chat", ""]
];

type Page =
  | { screen: "home" | "providers" | "add" | "usage" }
  | { screen: "provider"; id: string }
  | { screen: "select" | "context" | "effort"; role: ModelRole };

const formatNumber = (value: number) => value.toLocaleString();
const rowTotal = (row: UsageRow) => row.input + row.output;

function modelMetaText(model: ProviderModel) {
  return [
    ...(model.capabilities?.length ? model.capabilities : ["能力未确认"]),
    model.context ? `${formatNumber(model.context)} Token` : ""
  ]
    .filter(Boolean)
    .join(" · ");
}

function SettingRow({
  title,
  detail,
  onClick,
  selected,
  disabled,
  danger
}: {
  title: string;
  detail?: string;
  onClick?: () => void;
  selected?: boolean;
  disabled?: boolean;
  danger?: boolean;
}) {
  if (!onClick) {
    return (
      <div className="lume-ms-row static">
        <div className="lume-ms-row-text">
          <strong>{title}</strong>
          {detail ? <span>{detail}</span> : null}
        </div>
      </div>
    );
  }
  return (
    <button
      type="button"
      className={`lume-ms-row${selected ? " selected" : ""}${
        danger ? " danger" : ""
      }`}
      disabled={disabled}
      onClick={onClick}
    >
      <div className="lume-ms-row-text">
        <strong>{title}</strong>
        {detail ? <span>{detail}</span> : null}
      </div>
      <span className="lume-ms-chevron" aria-hidden="true">
        {selected ? "✓" : "›"}
      </span>
    </button>
  );
}

export function ModelSettingsView({
  account,
  onSettingsChange
}: {
  account: string;
  onSettingsChange?: (settings: ModelSettings) => void;
}) {
  const [settings, setSettings] = useState(() => loadModelSettings(account));
  const [page, setPage] = useState<Page>({ screen: "home" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");
  const visionFileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!account) return;
    let alive = true;
    const sync = () => {
      void syncModelSettingsFromAccount(account).then((next) => {
        if (!alive) return;
        setSettings(next);
        onSettingsChange?.(next);
      });
    };
    sync();
    const sub = db.eventManager.subscribe(EVENTS.syncCompleted, sync);
    return () => {
      alive = false;
      sub.unsubscribe();
    };
  }, [account]);

  const go = useCallback((next: Page) => {
    setFilter("");
    setManual("");
    setMessage("");
    setPage(next);
  }, []);

  const back = useCallback(
    () =>
      go({
        screen: ["add", "provider"].includes(page.screen) ? "providers" : "home"
      }),
    [go, page.screen]
  );

  const update = (next: ModelSettings) => {
    saveModelSettings(account, next);
    setSettings(next);
    onSettingsChange?.(next);
  };

  const updateRole = (role: ModelRole, data: Partial<RoleSettings>) =>
    update({
      ...settings,
      roles: {
        ...settings.roles,
        [role]: { ...settings.roles[role], ...data }
      }
    });

  const updateProvider = (provider: Provider) =>
    update({
      ...settings,
      providers: settings.providers.map((item) =>
        item.id === provider.id ? provider : item
      )
    });

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await work();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "操作失败。");
    } finally {
      setBusy(false);
    }
  }

  async function handleVisionFile(file: File) {
    if (
      !/^image\/(jpeg|png|webp|gif)$/.test(file.type) ||
      file.size > 5_000_000
    ) {
      throw new Error("请选择不超过 5 MB 的 JPEG、PNG、WebP 或 GIF 图片。");
    }
    const profile = getModelProfile(settings, "vision", account);
    if (!profile) throw new Error("请先配置看图模型。");
    if (
      !window.confirm(`将把所选图片发送到 ${profile.provider.name} 进行测试？`)
    ) {
      return;
    }
    const model = await modelFromProfile(profile);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const reply = await testModel(model, {
      mime: file.type,
      base64: btoa(binary)
    });
    setMessage(`看图结果：${reply}`);
  }

  const provider =
    page.screen === "provider"
      ? settings.providers.find((item) => item.id === page.id)
      : undefined;
  const role = "role" in page ? page.role : undefined;

  let content: React.ReactNode;

  if (page.screen === "home") {
    content = (
      <>
        <div className="lume-ai-card">
          <SettingRow
            title="服务商"
            detail={`${
              settings.providers.length
            } 家服务商 · ${settings.providers.reduce(
              (sum, item) => sum + item.keyCount,
              0
            )} 个密钥`}
            onClick={() => go({ screen: "providers" })}
          />
          <SettingRow
            title="Token 用量"
            detail="查看趋势、按服务商与模型分布"
            onClick={() => go({ screen: "usage" })}
          />
        </div>
        {(Object.entries(modelRoles) as [ModelRole, string][]).map(
          ([roleId, name]) => {
            const selected = settings.roles[roleId];
            const boundProvider = settings.providers.find(
              (item) => item.id === selected.providerId
            );
            return (
              <div className="lume-ai-card" key={roleId}>
                <SettingRow
                  title={name}
                  detail={
                    selected.model
                      ? `${selected.model} · ${boundProvider?.name ?? ""}`
                      : roleId === "light"
                      ? "未选择（默认跟随主模型）"
                      : "选择模型"
                  }
                  onClick={() => go({ screen: "select", role: roleId })}
                />
                <SettingRow
                  title={`思考强度 · ${efforts[selected.effort]}`}
                  onClick={() => go({ screen: "effort", role: roleId })}
                />
                <SettingRow
                  title="上下文与压缩"
                  detail={`上下文窗口 ${formatNumber(
                    selected.context
                  )} Token · 输出上限 ${formatNumber(selected.output)} Token`}
                  onClick={() => go({ screen: "context", role: roleId })}
                />
                {roleId === "vision" && selected.model ? (
                  <>
                    <input
                      ref={visionFileInput}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      style={{ display: "none" }}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = "";
                        if (!file) return;
                        void run(() => handleVisionFile(file));
                      }}
                    />
                    <SettingRow
                      title="测试看图"
                      detail="选择图片测试当前看图模型"
                      disabled={busy}
                      onClick={() => visionFileInput.current?.click()}
                    />
                  </>
                ) : null}
              </div>
            );
          }
        )}
      </>
    );
  } else if (page.screen === "providers") {
    content = (
      <>
        <h3 className="lume-ms-heading">服务商</h3>
        <div className="lume-ai-card">
          {settings.providers.map((item) => (
            <SettingRow
              key={item.id}
              title={item.name}
              detail={`${item.tested ? "已连接" : "未验证"} · ${
                item.models.length
              } 个模型 · ${item.keyCount} 个密钥`}
              onClick={() => go({ screen: "provider", id: item.id })}
            />
          ))}
          <SettingRow
            title="＋ 添加服务商"
            onClick={() => go({ screen: "add" })}
          />
        </div>
        <p className="lume-ai-empty-sub">
          模型配置与 API 密钥通过账号端到端加密同步到你的其他设备。
        </p>
      </>
    );
  } else if (page.screen === "add") {
    content = (
      <ProviderForm
        disabled={busy}
        run={run}
        save={(name, base, protocol, key, models, modelId, shouldTest) =>
          void run(async () => {
            const nextProvider: Provider = {
              id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
              name: name.trim(),
              base: endpoint(base),
              protocol,
              keyCount: key ? 1 : 0,
              budget: 0,
              models: [...models].sort(
                (a, b) => Number(b.id === modelId) - Number(a.id === modelId)
              )
            };
            nextProvider.name ||= new URL(nextProvider.base).hostname;
            const keys = key ? [key] : [];
            await saveProviderKeys(account, nextProvider.id, keys);
            try {
              if (shouldTest) {
                await testModel({
                  base: nextProvider.base,
                  protocol: nextProvider.protocol,
                  model: modelId,
                  key: keys[0] ?? "",
                  fallbackKeys: keys.slice(1),
                  account,
                  providerId: nextProvider.id,
                  providerName: nextProvider.name,
                  budget: nextProvider.budget
                });
                nextProvider.tested = Date.now();
              }
              const nextRoles = { ...settings.roles };
              if (!nextRoles.main.model && modelId) {
                const limits = limitsForProviderModel(nextProvider, modelId);
                nextRoles.main = {
                  ...nextRoles.main,
                  providerId: nextProvider.id,
                  model: modelId,
                  context: limits.context,
                  output: limits.output
                };
              }
              update({
                ...settings,
                providers: [...settings.providers, nextProvider],
                roles: nextRoles
              });
            } catch (error) {
              await saveProviderKeys(account, nextProvider.id, []);
              throw error;
            }
            go({ screen: "provider", id: nextProvider.id });
          })
        }
      />
    );
  } else if (provider) {
    content = (
      <ProviderDetail
        key={provider.id}
        account={account}
        provider={provider}
        settings={settings}
        busy={busy}
        update={updateProvider}
        run={run}
        notify={setMessage}
        remove={() => {
          if (!window.confirm(`删除「${provider.name}」及本机密钥？`)) return;
          void run(async () => {
            await saveProviderKeys(account, provider.id, []);
            const nextRoles = { ...settings.roles };
            for (const r of Object.keys(modelRoles) as ModelRole[]) {
              if (nextRoles[r].providerId === provider.id) {
                nextRoles[r] = { ...nextRoles[r], providerId: "", model: "" };
              }
            }
            update({
              providers: settings.providers.filter(
                (item) => item.id !== provider.id
              ),
              roles: nextRoles
            });
            go({ screen: "providers" });
          });
        }}
        select={(targetRole, modelId) => {
          const limits = limitsForProviderModel(provider, modelId);
          updateRole(targetRole, {
            providerId: provider.id,
            model: modelId,
            context: limits.context,
            output: limits.output
          });
          setMessage(`已设为${modelRoles[targetRole]}。`);
        }}
      />
    );
  } else if (page.screen === "select" && role) {
    const current = settings.roles[role];
    content = (
      <>
        <h3 className="lume-ms-heading">{modelRoles[role]}</h3>
        {role === "vision" && (
          <p className="lume-ai-empty-sub">保留用于图片输入的模型配置。</p>
        )}
        <div className="lume-ai-card">
          <label>
            搜索模型
            <input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="输入模型名的一部分"
            />
          </label>
        </div>
        {!settings.providers.length ? (
          <div className="lume-ai-card">
            <SettingRow
              title="＋ 添加服务商"
              onClick={() => go({ screen: "add" })}
            />
          </div>
        ) : null}
        {settings.providers.map((item) => (
          <div className="lume-ai-card" key={item.id}>
            <h4 className="lume-ai-card-title">{item.name}</h4>
            {item.models
              .filter((m) =>
                m.id.toLowerCase().includes(filter.trim().toLowerCase())
              )
              .map((m) => (
                <SettingRow
                  key={m.id}
                  title={m.id}
                  detail={modelMetaText(m)}
                  selected={
                    current.providerId === item.id && current.model === m.id
                  }
                  onClick={() => {
                    const limits = limitsForProviderModel(item, m.id);
                    updateRole(role, {
                      providerId: item.id,
                      model: m.id,
                      context: limits.context,
                      output: limits.output
                    });
                    back();
                  }}
                />
              ))}
            <div className="lume-model-fallback">
              <label>
                手动填写模型 ID
                <input
                  value={manual}
                  onChange={(event) => setManual(event.target.value)}
                  placeholder="例如 deepseek-chat"
                />
              </label>
              <button
                type="button"
                disabled={!manual.trim()}
                onClick={() => {
                  const modelId = manual.trim();
                  const limits = limitsForProviderModel(item, modelId);
                  if (!item.models.some((entry) => entry.id === modelId)) {
                    update({
                      providers: settings.providers.map((entry) =>
                        entry.id === item.id
                          ? {
                              ...entry,
                              models: [...entry.models, { id: modelId }]
                            }
                          : entry
                      ),
                      roles: {
                        ...settings.roles,
                        [role]: {
                          ...current,
                          providerId: item.id,
                          model: modelId,
                          context: limits.context,
                          output: limits.output
                        }
                      }
                    });
                  } else {
                    updateRole(role, {
                      providerId: item.id,
                      model: modelId,
                      context: limits.context,
                      output: limits.output
                    });
                  }
                  back();
                }}
              >
                使用此手动模型
              </button>
            </div>
          </div>
        ))}
        {current.model ? (
          <div className="lume-ai-card">
            <SettingRow
              title="清除选择"
              danger
              onClick={() => {
                updateRole(role, { providerId: "", model: "" });
                back();
              }}
            />
          </div>
        ) : null}
      </>
    );
  } else if (page.screen === "effort" && role) {
    content = (
      <>
        <h3 className="lume-ms-heading">{modelRoles[role]} · 思考强度</h3>
        <div className="lume-ai-card">
          {(Object.entries(efforts) as [Effort, string][]).map(([id, name]) => (
            <SettingRow
              key={id}
              title={name}
              selected={settings.roles[role].effort === id}
              onClick={() => {
                updateRole(role, { effort: id });
                back();
              }}
            />
          ))}
        </div>
        <p className="lume-ai-empty-sub">
          模型需支持所选的推理参数。遇到接口拒绝时可改回默认。
        </p>
      </>
    );
  } else if (page.screen === "context" && role) {
    const roleSettings = settings.roles[role];
    const boundProvider = settings.providers.find(
      (item) => item.id === roleSettings.providerId
    );
    const recommended = roleSettings.model
      ? limitsForProviderModel(boundProvider, roleSettings.model)
      : inferModelLimits("");
    content = (
      <ContextForm
        key={role}
        role={role}
        value={roleSettings}
        recommended={recommended}
        onSave={(value) => {
          updateRole(role, value);
          back();
        }}
      />
    );
  } else if (page.screen === "usage") {
    content = <UsageView account={account} />;
  }

  return (
    <div className="lume-ai-content lume-ai-settings">
      {page.screen !== "home" && (
        <div className="lume-ms-nav">
          <button type="button" onClick={back} disabled={busy}>
            ‹ 返回
          </button>
        </div>
      )}
      {content}
      {busy && (
        <div className="lume-ai-thinking" role="status">
          <span className="lume-ai-dots">
            <span />
            <span />
            <span />
          </span>
          正在连接…
        </div>
      )}
      {!!message && (
        <output className="lume-ai-message assistant" role="status">
          {message}
        </output>
      )}
    </div>
  );
}

function ProviderForm({
  disabled,
  run,
  save
}: {
  disabled: boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  save: (
    name: string,
    base: string,
    protocol: Protocol,
    key: string,
    models: ProviderModel[],
    modelId: string,
    test: boolean
  ) => void;
}) {
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("chat");
  const [key, setKey] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<ProviderModel[]>([]);
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(20);

  const filtered = models.filter((item) =>
    item.id.toLowerCase().includes(filter.trim().toLowerCase())
  );

  const clearModels = () => {
    setModels([]);
    setModel("");
    setFilter("");
    setLimit(20);
  };

  const fetchModels = () => {
    void run(async () => {
      clearModels();
      const keys = key.trim() ? [key.trim()] : [];
      const available = await listProviderModels(
        { base: endpoint(base), protocol },
        keys
      );
      if (!available.length) throw new Error("服务商未返回可用模型。");
      setModels(available);
    });
  };

  const submit = (shouldTest: boolean) =>
    save(name, base, protocol, key.trim(), models, model, shouldTest);

  return (
    <>
      <h3 className="lume-ms-heading">添加服务商</h3>
      <div className="lume-ai-card">
        <h4 className="lume-ai-card-title">快捷预设</h4>
        <div className="lume-ms-chips">
          {presets.map(([title, api, url]) => (
            <button
              key={title}
              type="button"
              className={`lume-ai-chip${
                base === url && protocol === api && title !== "自定义"
                  ? " selected"
                  : ""
              }`}
              disabled={disabled}
              onClick={() => {
                setName(title === "自定义" ? "" : title);
                setProtocol(api);
                setBase(url);
                setKey("");
                clearModels();
              }}
            >
              {title}
            </button>
          ))}
        </div>
      </div>

      <div className="lume-ai-card">
        <h4 className="lume-ai-card-title">接口协议</h4>
        <div className="lume-ms-chips">
          {(Object.entries(protocols) as [Protocol, string][]).map(
            ([id, label]) => (
              <button
                key={id}
                type="button"
                className={`lume-ai-chip${protocol === id ? " selected" : ""}`}
                disabled={disabled}
                onClick={() => {
                  setProtocol(id);
                  setKey("");
                  clearModels();
                }}
              >
                {label}
              </button>
            )
          )}
        </div>

        <div className="lume-ai-grid-2">
          <label>
            接口地址
            <input
              type="url"
              value={base}
              disabled={disabled}
              onChange={(event) => {
                setBase(event.target.value);
                clearModels();
              }}
              placeholder="https://example.com/v1"
            />
          </label>
          <label>
            服务商名称
            <input
              value={name}
              disabled={disabled}
              onChange={(event) => setName(event.target.value)}
              placeholder="默认使用接口的主机名"
            />
          </label>
        </div>

        <label>
          API 密钥
          <input
            type="password"
            value={key}
            disabled={disabled}
            onChange={(event) => {
              setKey(event.target.value);
              clearModels();
            }}
            placeholder="无需认证的本地服务可留空"
          />
        </label>

        <div className="lume-ai-settings-actions">
          <button
            type="button"
            disabled={disabled || !base.trim()}
            onClick={fetchModels}
          >
            {models.length ? "重新获取模型列表" : "获取模型列表"}
          </button>
        </div>

        {models.length > 0 && (
          <>
            <SettingRow
              title="选择模型 ID"
              detail={model || `${models.length} 个可用模型`}
            />
            {models.length > 10 && (
              <label>
                搜索模型 ID
                <input
                  value={filter}
                  disabled={disabled}
                  onChange={(event) => {
                    setFilter(event.target.value);
                    setLimit(20);
                  }}
                  placeholder="输入关键字过滤"
                />
              </label>
            )}
            <div className="lume-ms-model-list">
              {filtered.slice(0, limit).map((item) => (
                <SettingRow
                  key={item.id}
                  title={item.id}
                  detail={modelMetaText(item)}
                  selected={model === item.id}
                  disabled={disabled}
                  onClick={() => setModel(item.id)}
                />
              ))}
              {!filtered.length && (
                <p className="lume-ai-empty-sub">没有匹配的模型。</p>
              )}
              {filtered.length > limit && (
                <SettingRow
                  title="显示更多模型"
                  disabled={disabled}
                  onClick={() => setLimit((count) => count + 20)}
                />
              )}
            </div>
          </>
        )}

        <div className="lume-ai-settings-actions">
          <button
            type="button"
            className="lume-ai-btn-primary"
            disabled={disabled || !model}
            onClick={() => submit(true)}
          >
            测试并保存
          </button>
          <button
            type="button"
            disabled={disabled || !model}
            onClick={() => submit(false)}
          >
            直接保存
          </button>
        </div>
      </div>
    </>
  );
}

function ProviderDetail({
  account,
  provider,
  settings,
  busy,
  run,
  update,
  notify,
  remove,
  select
}: {
  account: string;
  provider: Provider;
  settings: ModelSettings;
  busy: boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  update: (value: Provider) => void;
  notify: (value: string) => void;
  remove: () => void;
  select: (role: ModelRole, model: string) => void;
}) {
  const [key, setKey] = useState("");
  const [model, setModel] = useState("");
  const [budget, setBudget] = useState(String(provider.budget || ""));
  const [quota, setQuota] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [expandedModel, setExpandedModel] = useState("");

  async function runModelTest(modelId: string) {
    const keys = await providerKeys(account, provider.id);
    await testModel({
      base: provider.base,
      protocol: provider.protocol,
      model: modelId,
      key: keys[0] ?? "",
      fallbackKeys: keys.slice(1),
      account,
      providerId: provider.id,
      providerName: provider.name,
      budget: provider.budget
    });
    update({ ...provider, tested: Date.now() });
    notify("测试通过，模型返回了文本。");
  }

  return (
    <>
      <h3 className="lume-ms-heading">{provider.name}</h3>
      <div className="lume-ai-card">
        <SettingRow
          title={provider.tested ? "已连接" : "未验证"}
          detail={`${protocols[provider.protocol]} · ${provider.base}`}
        />
        <SettingRow
          title="当前额度"
          detail={quota || "点击查询（如服务商支持）"}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const keys = await providerKeys(account, provider.id);
              setQuota(
                (await providerQuota(provider, keys)) ??
                  "服务商未提供此密钥的额度。"
              );
            })
          }
        />
      </div>

      <div className="lume-ai-card">
        <SettingRow
          title="API 密钥池"
          detail="认证失败或限流时会尝试下一把密钥。"
        />
        {Array.from({ length: provider.keyCount }, (_, index) => (
          <SettingRow
            key={index}
            title={`密钥 ${index + 1} · ••••••••`}
            detail="点击移除"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`移除密钥 ${index + 1}？`)) return;
              void run(async () => {
                const keys = (await providerKeys(account, provider.id)).filter(
                  (_, i) => i !== index
                );
                await saveProviderKeys(account, provider.id, keys);
                update({ ...provider, keyCount: keys.length });
              });
            }}
          />
        ))}
        <div className="lume-model-fallback">
          <label>
            添加 API 密钥
            <input
              type="password"
              value={key}
              disabled={busy}
              onChange={(event) => setKey(event.target.value)}
              placeholder="输入新密钥加入密钥池"
            />
          </label>
          <button
            type="button"
            disabled={busy || !key.trim()}
            onClick={() =>
              void run(async () => {
                endpoint(provider.base);
                const keys = [
                  ...new Set([
                    ...(await providerKeys(account, provider.id)),
                    key.trim()
                  ])
                ];
                await saveProviderKeys(account, provider.id, keys);
                update({ ...provider, keyCount: keys.length });
                setKey("");
                notify("已保存密钥。");
              })
            }
          >
            保存密钥
          </button>
        </div>
      </div>

      <div className="lume-ai-card">
        <div className="lume-model-fallback">
          <label>
            每日 Token 预算（0 为不限）
            <input
              type="number"
              min={0}
              step={1}
              value={budget}
              disabled={busy}
              onChange={(event) => setBudget(event.target.value)}
              placeholder="0 为不限"
            />
          </label>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              const count = Number(budget || 0);
              if (!Number.isSafeInteger(count) || count < 0) {
                notify("请输入有效的非负整数。");
                return;
              }
              update({ ...provider, budget: count });
              notify("已保存预算。");
            }}
          >
            保存预算
          </button>
        </div>
        <p className="lume-ai-empty-sub">
          以本机记录的实际用量为准。达到预算后暂停新请求。
        </p>
      </div>

      <div className="lume-ai-card">
        <SettingRow title="模型" detail={`${provider.models.length} 个`} />
        <div className="lume-ai-settings-actions">
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const models = await listProviderModels(
                  provider,
                  await providerKeys(account, provider.id)
                );
                const known = new Set(models.map((item) => item.id));
                update({
                  ...provider,
                  tested: Date.now(),
                  models: [
                    ...models,
                    ...provider.models.filter((item) => !known.has(item.id))
                  ]
                });
                notify("已刷新模型列表。");
              })
            }
          >
            刷新模型列表
          </button>
        </div>

        {(showAll ? provider.models : provider.models.slice(0, 3)).map(
          (item) => {
            const assignedRoles = (Object.keys(modelRoles) as ModelRole[])
              .filter(
                (r) =>
                  settings.roles[r].providerId === provider.id &&
                  settings.roles[r].model === item.id
              )
              .map((r) => modelRoles[r])
              .join(" · ");
            return (
              <div key={item.id} className="lume-ms-model-entry">
                <SettingRow
                  title={item.id}
                  detail={[assignedRoles, modelMetaText(item)]
                    .filter(Boolean)
                    .join(" · ")}
                  disabled={busy}
                  onClick={() =>
                    setExpandedModel(expandedModel === item.id ? "" : item.id)
                  }
                />
                {expandedModel === item.id && (
                  <div className="lume-ms-chips">
                    {(Object.entries(modelRoles) as [ModelRole, string][]).map(
                      ([r, title]) => (
                        <button
                          key={r}
                          type="button"
                          className="lume-ai-chip"
                          disabled={busy}
                          onClick={() => {
                            select(r, item.id);
                            setExpandedModel("");
                          }}
                        >
                          设为{title}
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      className="lume-ai-chip"
                      disabled={busy}
                      onClick={() => void run(() => runModelTest(item.id))}
                    >
                      测试此模型
                    </button>
                  </div>
                )}
              </div>
            );
          }
        )}

        {provider.models.length > 3 && (
          <SettingRow
            title={
              showAll
                ? "收起模型"
                : `查看全部 ${provider.models.length} 个模型`
            }
            onClick={() => setShowAll(!showAll)}
          />
        )}

        <div className="lume-model-fallback">
          <label>
            手动填写模型 ID
            <input
              value={model}
              disabled={busy}
              onChange={(event) => setModel(event.target.value)}
              placeholder="手动填写，或测试列表中的第一个模型"
            />
          </label>
          <button
            type="button"
            disabled={busy || !model.trim()}
            onClick={() => {
              const id = model.trim();
              if (!provider.models.some((item) => item.id === id)) {
                update({ ...provider, models: [...provider.models, { id }] });
              }
              setModel("");
            }}
          >
            添加手动模型
          </button>
          <button
            type="button"
            disabled={busy || (!model.trim() && !provider.models.length)}
            onClick={() =>
              void run(() =>
                runModelTest(model.trim() || provider.models[0].id)
              )
            }
          >
            测试模型
          </button>
        </div>
      </div>

      <div className="lume-ai-card">
        <SettingRow
          title="删除服务商"
          danger
          disabled={busy}
          onClick={remove}
        />
      </div>
    </>
  );
}

function ContextForm({
  role,
  value,
  recommended,
  onSave
}: {
  role: ModelRole;
  value: RoleSettings;
  recommended: { context: number; output: number };
  onSave: (value: Partial<RoleSettings>) => void;
}) {
  const [context, setContext] = useState(String(value.context));
  const [output, setOutput] = useState(String(value.output));
  const [compress, setCompress] = useState(value.compress);
  const ctxNum = +context;
  const outNum = +output;
  const valid =
    Number.isInteger(ctxNum) &&
    ctxNum >= MIN_MODEL_CONTEXT &&
    ctxNum <= MAX_MODEL_CONTEXT &&
    Number.isInteger(outNum) &&
    outNum >= MIN_MODEL_OUTPUT &&
    outNum <= MAX_MODEL_OUTPUT &&
    outNum < ctxNum;

  return (
    <>
      <h3 className="lume-ms-heading">{modelRoles[role]} · 上下文与压缩</h3>
      <div className="lume-ai-card">
        <SettingRow
          title="模型推荐配置"
          detail={`上下文窗口 ${formatNumber(
            recommended.context
          )} Token · 输出上限 ${formatNumber(recommended.output)} Token`}
          onClick={() => {
            setContext(String(recommended.context));
            setOutput(String(recommended.output));
          }}
        />
        <div className="lume-ai-grid-2">
          <label>
            上下文窗口（{formatNumber(MIN_MODEL_CONTEXT)}–
            {formatNumber(MAX_MODEL_CONTEXT)} Token）
            <input
              type="number"
              min={MIN_MODEL_CONTEXT}
              max={MAX_MODEL_CONTEXT}
              value={context}
              onChange={(event) => setContext(event.target.value)}
            />
          </label>
          <label>
            输出上限（{formatNumber(MIN_MODEL_OUTPUT)}–
            {formatNumber(MAX_MODEL_OUTPUT)} Token）
            <input
              type="number"
              min={MIN_MODEL_OUTPUT}
              max={MAX_MODEL_OUTPUT}
              value={output}
              onChange={(event) => setOutput(event.target.value)}
            />
          </label>
        </div>
        <SettingRow
          title={`长内容自动压缩：${compress ? "优先截短" : "按上下文自动压缩"}`}
          detail="对话和长笔记超出预算时会自动压缩或分段处理"
          onClick={() => setCompress(!compress)}
        />
        <div className="lume-ai-settings-actions">
          <button
            type="button"
            className="lume-ai-btn-primary"
            disabled={!valid}
            onClick={() =>
              onSave({ context: ctxNum, output: outNum, compress })
            }
          >
            保存
          </button>
          <button
            type="button"
            onClick={() => {
              setContext(String(recommended.context));
              setOutput(String(recommended.output));
            }}
          >
            恢复推荐值
          </button>
        </div>
      </div>
    </>
  );
}

function UsageView({ account }: { account: string }) {
  const [range, setRange] = useState(7);
  const [providerFilter, setProviderFilter] = useState("");
  const now = new Date();
  const start = new Date(now);
  if (range === 1) start.setTime(now.getTime() - 24 * 60 * 60 * 1000);
  else start.setDate(now.getDate() - (range || 7) + 1);
  const [from, setFrom] = useState(localDay(start));
  const [through, setThrough] = useState(localDay(now));
  const first = range ? localDay(start) : from;
  const last = range ? localDay(now) : through;
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(first) &&
    /^\d{4}-\d{2}-\d{2}$/.test(last) &&
    first <= last;
  const rows = valid
    ? readUsage(
        account,
        first,
        last,
        range === 1 ? Math.floor(start.getTime() / 60000) : undefined
      )
    : [];

  const sum = (key: "input" | "output" | "cache" | "calls" | "unreported") =>
    rows.reduce((acc, row) => acc + row[key], 0);

  const group = (key: (row: UsageRow) => string, data = rows) => [
    ...data.reduce((map, row) => {
      const label = key(row);
      map.set(label, (map.get(label) || 0) + rowTotal(row));
      return map;
    }, new Map<string, number>())
  ];

  const renderChart = (groups: [string, number][]) => {
    const max = Math.max(1, ...groups.map(([, n]) => n));
    return (
      <div className="lume-ms-chart">
        {groups.map(([label, n]) => (
          <div key={label} className="lume-ms-chart-item">
            <div className="lume-ms-chart-label">
              <span>{label}</span>
              <span>{formatNumber(n)}</span>
            </div>
            <div className="lume-ms-chart-track">
              <div
                className="lume-ms-chart-bar"
                style={{ width: `${(n / max) * 100}%` }}
              />
            </div>
          </div>
        ))}
      </div>
    );
  };

  return (
    <>
      <h3 className="lume-ms-heading">Token 用量</h3>
      <div className="lume-ai-card">
        <div className="lume-ms-chips">
          {[1, 7, 30, 90, 0].map((days) => (
            <button
              key={days}
              type="button"
              className={`lume-ai-chip${range === days ? " selected" : ""}`}
              onClick={() => setRange(days)}
            >
              {days === 1 ? "24 小时" : days ? `${days} 天` : "自定义"}
            </button>
          ))}
        </div>
        {!range && (
          <div className="lume-ai-grid-2">
            <label>
              起始日期（YYYY-MM-DD）
              <input
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </label>
            <label>
              结束日期（YYYY-MM-DD）
              <input
                value={through}
                onChange={(event) => setThrough(event.target.value)}
              />
            </label>
          </div>
        )}
        <SettingRow
          title={`${formatNumber(sum("input") + sum("output"))} Token`}
          detail={range === 1 ? "过去 24 小时" : `${first} 至 ${last}`}
        />
        <SettingRow
          title={`输入 ${formatNumber(sum("input"))} · 输出 ${formatNumber(
            sum("output")
          )}`}
          detail={`缓存命中 ${formatNumber(sum("cache"))} · 调用 ${formatNumber(
            sum("calls")
          )} 次`}
        />
        {!!sum("unreported") && (
          <SettingRow title={`${sum("unreported")} 次调用未返回 Token 数`} />
        )}
        {!valid && <SettingRow title="请输入有效的日期范围" />}
        {valid && !rows.length && <SettingRow title="此日期范围暂无用量" />}
      </div>

      {rows.length > 0 && (
        <>
          <div className="lume-ai-card">
            <h4 className="lume-ai-card-title">用量趋势</h4>
            {renderChart(
              group((row) => row.day).sort(([a], [b]) => a.localeCompare(b))
            )}
          </div>
          <div className="lume-ai-card">
            <h4 className="lume-ai-card-title">按服务商</h4>
            {renderChart(
              group((row) => row.provider).sort((a, b) => b[1] - a[1])
            )}
          </div>
          <div className="lume-ai-card">
            <h4 className="lume-ai-card-title">按模型</h4>
            <div className="lume-ms-chips">
              {["", ...new Set(rows.map((row) => row.provider))].map(
                (value) => (
                  <button
                    key={value || "all"}
                    type="button"
                    className={`lume-ai-chip${
                      providerFilter === value ? " selected" : ""
                    }`}
                    onClick={() => setProviderFilter(value)}
                  >
                    {value || "全部"}
                  </button>
                )
              )}
            </div>
            {renderChart(
              group(
                (row) => row.model,
                providerFilter
                  ? rows.filter((row) => row.provider === providerFilter)
                  : rows
              ).sort((a, b) => b[1] - a[1])
            )}
          </div>
        </>
      )}
    </>
  );
}
