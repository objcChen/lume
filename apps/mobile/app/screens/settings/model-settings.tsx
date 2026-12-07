import { useThemeColors } from "@notesnook/theme";
import {
  keepLocalCopy,
  pick,
  types,
  isErrorWithCode,
  errorCodes
} from "@react-native-documents/picker";
import BlobUtil from "react-native-blob-util";
import { santizeUri } from "../../common/filesystem/utils";
import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Keyboard,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View
} from "react-native";
import { useUserStore } from "../../stores/use-user-store";
import { EVENTS } from "@notesnook/core";
import { db } from "../../common/database";
import {
  isManagedProvider,
  limitsForModel,
  listModels,
  loadModels,
  localDay,
  providerKeys,
  providerQuota,
  readUsage,
  saveModels,
  saveProviderKeys,
  syncModelsFromAccount,
  testModel,
  selectedModel,
  runVisionModel,
  type Model,
  type ModelSettings,
  type Provider,
  type Role,
  type RoleSettings,
  type UsageRow
} from "../../services/models";
import {
  endpoint,
  type Effort,
  type Protocol
} from "../../services/models/protocol";
import {
  inferModelLimits,
  MAX_MODEL_CONTEXT,
  MAX_MODEL_OUTPUT,
  MIN_MODEL_CONTEXT,
  MIN_MODEL_OUTPUT
} from "../../services/models/budget";

const roles: Record<Role, string> = {
  main: "主模型",
  vision: "看图模型",
  light: "轻量模型"
};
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
  | { screen: "select" | "context" | "effort"; role: Role };
const number = (value: number) => value.toLocaleString();
const total = (row: UsageRow) => row.input + row.output;

function Label({
  children,
  secondary
}: {
  children: React.ReactNode;
  secondary?: boolean;
}) {
  const { colors } = useThemeColors();
  return (
    <Text
      style={{
        color: secondary
          ? colors.secondary.paragraph
          : colors.primary.paragraph,
        fontSize: secondary ? 13 : 16
      }}
    >
      {children}
    </Text>
  );
}

function Heading({ children }: { children: React.ReactNode }) {
  const { colors } = useThemeColors();
  return (
    <Text
      accessibilityRole="header"
      style={{ color: colors.primary.heading, fontSize: 19, fontWeight: "600" }}
    >
      {children}
    </Text>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  const { colors } = useThemeColors();
  return (
    <View
      style={[styles.card, { backgroundColor: colors.secondary.background }]}
    >
      {children}
    </View>
  );
}

function Row({
  title,
  detail,
  onPress,
  selected,
  disabled,
  compact = false
}: {
  title: string;
  detail?: string;
  onPress?: () => void;
  selected?: boolean;
  disabled?: boolean;
  compact?: boolean;
}) {
  const { colors } = useThemeColors();
  const content = (
    <>
      <View style={{ flex: compact ? undefined : 1, gap: 4 }}>
        <Label>{title}</Label>
        {detail ? <Label secondary>{detail}</Label> : null}
      </View>
      {onPress && (!compact || selected) ? (
        <Text style={{ color: colors.primary.paragraph, fontSize: 19 }}>
          {selected ? "✓" : "›"}
        </Text>
      ) : null}
    </>
  );
  return onPress ? (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      onPress={onPress}
      disabled={disabled}
      style={[
        styles.row,
        compact && styles.choice,
        compact && {
          backgroundColor: selected
            ? colors.selected.background
            : colors.primary.background
        },
        { opacity: disabled ? 0.5 : 1 }
      ]}
    >
      {content}
    </TouchableOpacity>
  ) : (
    <View style={styles.row}>{content}</View>
  );
}

function Field({
  title,
  value,
  change,
  placeholder,
  secret,
  numeric,
  disabled
}: {
  title: string;
  value: string;
  change: (value: string) => void;
  placeholder?: string;
  secret?: boolean;
  numeric?: boolean;
  disabled?: boolean;
}) {
  const { colors } = useThemeColors();
  return (
    <View style={{ gap: 5, padding: 10 }}>
      <Label secondary>{title}</Label>
      <TextInput
        accessibilityLabel={title}
        editable={!disabled}
        underlineColorAndroid="transparent"
        value={value}
        onChangeText={change}
        placeholder={placeholder}
        placeholderTextColor={colors.secondary.paragraph}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry={secret}
        keyboardType={numeric ? "number-pad" : "default"}
        style={{
          color: colors.primary.paragraph,
          backgroundColor: colors.primary.background,
          padding: 10,
          borderRadius: 9,
          fontSize: 15
        }}
      />
    </View>
  );
}

function ModelText({ model }: { model: Model }) {
  return (
    <Label secondary>
      {[
        ...(model.capabilities?.length ? model.capabilities : ["能力未确认"]),
        model.context ? `${number(model.context)} Token` : ""
      ]
        .filter(Boolean)
        .join(" · ")}
    </Label>
  );
}

export default function ModelSettingsScreen() {
  const account = useUserStore((state) => state.user?.id);
  return account ? (
    <AccountSettings key={account} account={account} />
  ) : (
    <View style={styles.container}>
      <Label>登录后可配置模型。</Label>
    </View>
  );
}

function AccountSettings({ account }: { account: string }) {
  const [settings, setSettings] = useState(() => loadModels(account));
  const [page, setPage] = useState<Page>({ screen: "home" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");
  useEffect(() => {
    let alive = true;
    const sync = () => {
      void syncModelsFromAccount(account).then((next) => {
        if (alive) setSettings(next);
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
  useEffect(() => {
    if (page.screen === "home") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!busy) back();
      return true;
    });
    return () => sub.remove();
  }, [back, busy, page.screen]);
  const update = (next: ModelSettings) => {
    saveModels(account, next);
    setSettings(next);
  };
  const updateRole = (role: Role, data: Partial<RoleSettings>) =>
    update({
      ...settings,
      roles: { ...settings.roles, [role]: { ...settings.roles[role], ...data } }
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
  async function tryVision() {
    const selected = selectedModel(account, "vision");
    if (!selected) return;
    let file;
    try {
      [file] = await pick({ type: [types.images], allowMultiSelection: false });
    } catch (error) {
      if (
        isErrorWithCode(error) &&
        error.code === errorCodes.OPERATION_CANCELED
      )
        return;
      throw error;
    }
    const mime = file?.type;
    if (
      !file ||
      !mime ||
      !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mime) ||
      (file.size ?? 0) > 5_000_000
    )
      throw new Error("请选择不超过 5 MB 的 JPEG、PNG、WebP 或 GIF 图片。");
    const consent = await new Promise<boolean>((resolve) => {
      Alert.alert(
        "测试看图模型",
        `将把所选图片发送到 ${selected.provider.name}。`,
        [
          { text: "取消", style: "cancel", onPress: () => resolve(false) },
          { text: "发送", onPress: () => resolve(true) }
        ],
        { cancelable: true, onDismiss: () => resolve(false) }
      );
    });
    if (!consent) return;
    const [copy] = await keepLocalCopy({
      files: [{ uri: file.uri, fileName: `lume-vision-${Date.now()}` }],
      destination: "cachesDirectory"
    });
    if (copy.status !== "success") throw new Error("无法读取所选图片。");
    const path = santizeUri(copy.localUri);
    try {
      const stat = await BlobUtil.fs.stat(path);
      if (Number(stat.size) > 5_000_000) throw new Error("图片超过 5 MB。");
      const base64 = await BlobUtil.fs.readFile(path, "base64");
      const response = await runVisionModel(
        account,
        { mime, base64 },
        async () => {
          const state = useUserStore.getState();
          const current = selectedModel(account, "vision");
          return (
            state.user?.id === account &&
            !state.appLocked &&
            current?.provider.base === selected.provider.base &&
            current?.provider.id === selected.provider.id &&
            current?.model === selected.model
          );
        }
      );
      Alert.alert("看图结果", response);
    } finally {
      void BlobUtil.fs.unlink(path).catch(() => undefined);
    }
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
        <Card>
          <Row
            title="服务商"
            detail={`${
              settings.providers.length
            } 家服务商 · ${settings.providers.reduce(
              (sum, item) => sum + item.keyCount,
              0
            )} 个密钥`}
            onPress={() => go({ screen: "providers" })}
          />
        </Card>
        <Card>
          <Row title="Token 用量" onPress={() => go({ screen: "usage" })} />
        </Card>
        {Object.entries(roles).map(([id, name]) => {
          const role = id as Role;
          const selected = settings.roles[role];
          const provider = settings.providers.find(
            (item) => item.id === selected.providerId
          );
          return (
            <Card key={id}>
              <Row
                title={name}
                detail={
                  selected.model
                    ? `${selected.model} · ${provider?.name ?? ""}`
                    : "选择模型"
                }
                onPress={() => go({ screen: "select", role })}
              />
              <Row
                title={`思考强度 · ${efforts[selected.effort]}`}
                onPress={() => go({ screen: "effort", role })}
              />
              <Row
                title="上下文与压缩"
                detail={`上下文窗口 ${number(
                  selected.context
                )} Token · 输出上限 ${number(selected.output)} Token`}
                onPress={() => go({ screen: "context", role })}
              />
              {role === "vision" && selected.model ? (
                <Row title="测试看图" onPress={() => void run(tryVision)} />
              ) : null}
            </Card>
          );
        })}
      </>
    );
  } else if (page.screen === "providers") {
    content = (
      <>
        <Heading>服务商</Heading>
        <Card>
          {settings.providers.map((item) => (
            <Row
              key={item.id}
              title={item.name}
              detail={`${item.tested ? "已连接" : "未验证"} · ${
                item.models.length
              } 个模型`}
              onPress={() => go({ screen: "provider", id: item.id })}
            />
          ))}
          <Row title="＋ 添加服务商" onPress={() => go({ screen: "add" })} />
        </Card>
        <Label secondary>
          模型配置与 API 密钥通过账号端到端加密同步到你的其他设备。
        </Label>
      </>
    );
  } else if (page.screen === "add") {
    content = (
      <ProviderForm
        disabled={busy}
        run={run}
        save={(name, base, protocol, key, models, modelId, test) =>
          run(async () => {
            const provider: Provider = {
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
            provider.name ||= new URL(provider.base).hostname;
            const keys = key ? [key] : [];
            await saveProviderKeys(account, provider.id, keys);
            try {
              if (test) await testModel(account, provider, modelId);
              if (test) provider.tested = Date.now();
              update({
                ...settings,
                providers: [...settings.providers, provider]
              });
            } catch (error) {
              await saveProviderKeys(account, provider.id, []);
              throw error;
            }
            go({ screen: "provider", id: provider.id });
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
        remove={() =>
          Alert.alert("删除服务商", `删除「${provider.name}」及本机密钥？`, [
            { text: "取消", style: "cancel" },
            {
              text: "删除",
              style: "destructive",
              onPress: () =>
                run(async () => {
                  await saveProviderKeys(account, provider.id, []);
                  const nextRoles = { ...settings.roles };
                  for (const role of Object.keys(roles) as Role[])
                    if (nextRoles[role].providerId === provider.id)
                      nextRoles[role] = {
                        ...nextRoles[role],
                        providerId: "",
                        model: ""
                      };
                  update({
                    providers: settings.providers.filter(
                      (item) => item.id !== provider.id
                    ),
                    roles: nextRoles
                  });
                  go({ screen: "providers" });
                })
            }
          ])
        }
        select={(role, model) => {
          const limits = limitsForModel(provider, model);
          updateRole(role, {
            providerId: provider.id,
            model,
            context: limits.context,
            output: limits.output
          });
          setMessage(`已设为${roles[role]}。`);
        }}
      />
    );
  } else if (page.screen === "select" && role) {
    const current = settings.roles[role];
    content = (
      <>
        <Heading>{roles[role]}</Heading>
        {role === "vision" && (
          <Label secondary>保留用于图片输入的模型配置。</Label>
        )}
        <Card>
          <Field
            title="搜索模型"
            value={filter}
            change={setFilter}
            placeholder="输入模型名的一部分"
          />
        </Card>
        {!settings.providers.length ? (
          <Card>
            <Row title="添加服务商" onPress={() => go({ screen: "add" })} />
          </Card>
        ) : null}
        {settings.providers.map((item) => (
          <Card key={item.id}>
            <Row title={item.name} />
            {item.models
              .filter((model) =>
                model.id.toLowerCase().includes(filter.trim().toLowerCase())
              )
              .map((model) => (
                <View key={model.id}>
                  <Row
                    title={model.id}
                    selected={
                      current.providerId === item.id &&
                      current.model === model.id
                    }
                    onPress={() => {
                      const limits = limitsForModel(item, model.id);
                      updateRole(role, {
                        providerId: item.id,
                        model: model.id,
                        context: limits.context,
                        output: limits.output
                      });
                      back();
                    }}
                  />
                  <View style={styles.caption}>
                    <ModelText model={model} />
                  </View>
                </View>
              ))}
            <Field
              title="手动填写模型 ID"
              value={manual}
              change={setManual}
              placeholder="例如 deepseek-chat"
            />
            <Row
              title="使用此服务商的手动模型"
              disabled={!manual.trim()}
              onPress={() => {
                const model = manual.trim();
                const limits = limitsForModel(item, model);
                if (!item.models.some((entry) => entry.id === model)) {
                  update({
                    providers: settings.providers.map((entry) =>
                      entry.id === item.id
                        ? { ...entry, models: [...entry.models, { id: model }] }
                        : entry
                    ),
                    roles: {
                      ...settings.roles,
                      [role]: {
                        ...current,
                        providerId: item.id,
                        model,
                        context: limits.context,
                        output: limits.output
                      }
                    }
                  });
                } else {
                  updateRole(role, {
                    providerId: item.id,
                    model,
                    context: limits.context,
                    output: limits.output
                  });
                }
                back();
              }}
            />
          </Card>
        ))}
        {current.model ? (
          <Card>
            <Row
              title="清除选择"
              onPress={() => {
                updateRole(role, { providerId: "", model: "" });
                back();
              }}
            />
          </Card>
        ) : null}
      </>
    );
  } else if (page.screen === "effort" && role) {
    content = (
      <>
        <Heading>{roles[role]} · 思考强度</Heading>
        <Card>
          {Object.entries(efforts).map(([id, name]) => (
            <Row
              key={id}
              title={name}
              selected={settings.roles[role].effort === id}
              onPress={() => {
                updateRole(role, { effort: id as Effort });
                back();
              }}
            />
          ))}
        </Card>
        <Label secondary>
          模型需支持所选的推理参数。遇到接口拒绝时可改回默认。
        </Label>
      </>
    );
  } else if (page.screen === "context" && role) {
    const roleSettings = settings.roles[role];
    const boundProvider = settings.providers.find(
      (item) => item.id === roleSettings.providerId
    );
    const recommended = roleSettings.model
      ? limitsForModel(boundProvider, roleSettings.model)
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
    content = <Usage account={account} />;
  }
  return (
    <ScrollView
      key={page.screen}
      contentContainerStyle={styles.container}
      keyboardShouldPersistTaps="handled"
    >
      {page.screen !== "home" && (
        <Row title="‹ 返回" onPress={back} disabled={busy} />
      )}
      {content}
      {!!message && (
        <Text accessibilityLiveRegion="polite">
          <Label>{message}</Label>
        </Text>
      )}
      {busy && <ActivityIndicator accessibilityLabel="正在连接" />}
    </ScrollView>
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
    models: Model[],
    modelId: string,
    test: boolean
  ) => void;
}) {
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("chat");
  const [key, setKey] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<Model[]>([]);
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
    Keyboard.dismiss();
    void run(async () => {
      clearModels();
      const keys = key.trim() ? [key.trim()] : [];
      const available = await listModels(
        { base: endpoint(base), protocol },
        keys
      );
      if (!available.length) throw new Error("服务商未返回可用模型。");
      setModels(available);
    });
  };
  const submit = (test: boolean) =>
    save(name, base, protocol, key.trim(), models, model, test);
  return (
    <>
      <Heading>添加服务商</Heading>
      <Card>
        <View style={styles.wrap}>
          {presets.map(([title, api, url]) => (
            <Row
              compact
              key={title}
              title={title}
              disabled={disabled}
              onPress={() => {
                setName(title === "自定义" ? "" : title);
                setProtocol(api);
                setBase(url);
                setKey("");
                clearModels();
              }}
            />
          ))}
        </View>
      </Card>
      <Card>
        <Row title="接口协议" />
        <View style={styles.wrap}>
          {Object.entries(protocols).map(([id, label]) => (
            <Row
              compact
              key={id}
              title={label}
              disabled={disabled}
              selected={protocol === id}
              onPress={() => {
                setProtocol(id as Protocol);
                setKey("");
                clearModels();
              }}
            />
          ))}
        </View>
        <Field
          title="接口地址"
          value={base}
          disabled={disabled}
          change={(value) => {
            setBase(value);
            clearModels();
          }}
          placeholder="https://example.com/v1"
        />
        <Field
          title="服务商名称"
          value={name}
          disabled={disabled}
          change={setName}
          placeholder="默认使用接口的主机名"
        />
        <Field
          title="API 密钥"
          value={key}
          disabled={disabled}
          change={(value) => {
            setKey(value);
            clearModels();
          }}
          placeholder="无需认证的本地服务可留空"
          secret
        />
        <Row
          title={models.length ? "重新获取模型列表" : "获取模型列表"}
          disabled={disabled || !base.trim()}
          onPress={fetchModels}
        />
        {models.length > 0 && (
          <>
            <Row
              title="选择模型 ID"
              detail={model || `${models.length} 个可用模型`}
            />
            {models.length > 10 && (
              <Field
                title="搜索模型 ID"
                value={filter}
                change={(value) => {
                  setFilter(value);
                  setLimit(20);
                }}
                disabled={disabled}
              />
            )}
            {filtered.slice(0, limit).map((item) => (
              <Row
                key={item.id}
                title={item.id}
                selected={model === item.id}
                disabled={disabled}
                onPress={() => {
                  setModel(item.id);
                  Keyboard.dismiss();
                }}
              />
            ))}
            {!filtered.length && <Label secondary>没有匹配的模型。</Label>}
            {filtered.length > limit && (
              <Row
                title="显示更多模型"
                disabled={disabled}
                onPress={() => setLimit((count) => count + 20)}
              />
            )}
          </>
        )}
        <Row
          title="测试并保存"
          disabled={disabled || !model}
          onPress={() => submit(true)}
        />
        <Row
          title="直接保存"
          disabled={disabled || !model}
          onPress={() => submit(false)}
        />
      </Card>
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
  run: (work: () => Promise<void>) => void;
  update: (value: Provider) => void;
  notify: (value: string) => void;
  remove: () => void;
  select: (role: Role, model: string) => void;
}) {
  const [key, setKey] = useState("");
  const [model, setModel] = useState("");
  const [budget, setBudget] = useState(String(provider.budget || ""));
  const [quota, setQuota] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [expandedModel, setExpandedModel] = useState("");
  return (
    <>
      <Heading>{provider.name}</Heading>
      <Card>
        <Row
          title={provider.tested ? "已连接" : "未验证"}
          detail={`${protocols[provider.protocol]} · ${provider.base}`}
        />
        <Row
          title="当前额度"
          detail={quota || "未查询或服务商未提供"}
          onPress={() =>
            run(async () =>
              setQuota(
                (await providerQuota(account, provider)) ??
                  "服务商未提供此密钥的额度。"
              )
            )
          }
          disabled={busy}
        />
      </Card>
      {isManagedProvider(provider) ? (
        <Card>
          <Row
            title="使用 Lume 账号连接"
            detail="登录后即可使用，服务商密钥由服务器保管。"
          />
        </Card>
      ) : (
        <Card>
          <Row title="API 密钥池" detail="认证失败或限流时会尝试下一把密钥。" />
          {Array.from({ length: provider.keyCount }, (_, index) => (
            <Row
              key={index}
              title={`密钥 ${index + 1} · ••••••••`}
              disabled={busy}
              onPress={() =>
                Alert.alert(`移除密钥 ${index + 1}？`, undefined, [
                  { text: "取消", style: "cancel" },
                  {
                    text: "移除",
                    style: "destructive",
                    onPress: () =>
                      run(async () => {
                        const keys = (
                          await providerKeys(account, provider.id)
                        ).filter((_, i) => i !== index);
                        await saveProviderKeys(account, provider.id, keys);
                        update({ ...provider, keyCount: keys.length });
                      })
                  }
                ])
              }
            />
          ))}
          <Field title="添加 API 密钥" value={key} change={setKey} secret />
          <Row
            title="保存密钥"
            disabled={busy || !key.trim()}
            onPress={() =>
              run(async () => {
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
              })
            }
          />
        </Card>
      )}
      <Card>
        <Field
          title="每日 Token 预算"
          value={budget}
          change={setBudget}
          numeric
          placeholder="0 为不限"
        />
        <Label secondary>
          以本机记录的实际用量为准。达到预算后暂停新请求。
        </Label>
        <Row
          title="保存预算"
          disabled={busy}
          onPress={() => {
            const count = Number(budget);
            if (!Number.isSafeInteger(count) || count < 0)
              return notify("请输入有效的非负整数。");
            update({ ...provider, budget: count });
            notify("已保存预算。");
          }}
        />
      </Card>
      <Card>
        <Row title="模型" detail={`${provider.models.length} 个`} />
        <Row
          title="刷新模型列表"
          disabled={busy}
          onPress={() =>
            run(async () => {
              const models = await listModels(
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
        />
        {(showAll ? provider.models : provider.models.slice(0, 3)).map(
          (item) => (
            <View key={item.id}>
              <Row
                title={item.id}
                detail={Object.keys(roles)
                  .filter(
                    (role) =>
                      settings.roles[role as Role].providerId === provider.id &&
                      settings.roles[role as Role].model === item.id
                  )
                  .map((role) => roles[role as Role])
                  .join(" · ")}
                disabled={busy}
                onPress={() =>
                  setExpandedModel(expandedModel === item.id ? "" : item.id)
                }
              />
              <View style={styles.caption}>
                <ModelText model={item} />
              </View>
              {expandedModel === item.id && (
                <View style={styles.wrap}>
                  {Object.entries(roles).map(([role, title]) => (
                    <Row
                      compact
                      key={role}
                      title={`设为${title}`}
                      disabled={busy}
                      onPress={() => {
                        select(role as Role, item.id);
                        setExpandedModel("");
                      }}
                    />
                  ))}
                  <Row
                    compact
                    title="测试此模型"
                    disabled={busy}
                    onPress={() =>
                      run(async () => {
                        await testModel(account, provider, item.id);
                        update({ ...provider, tested: Date.now() });
                        notify("测试通过，模型返回了文本。");
                      })
                    }
                  />
                </View>
              )}
            </View>
          )
        )}
        {provider.models.length > 3 && (
          <Row
            title={
              showAll ? "收起模型" : `查看全部 ${provider.models.length} 个模型`
            }
            onPress={() => setShowAll(!showAll)}
          />
        )}
        <Field
          title="模型 ID"
          value={model}
          change={setModel}
          placeholder="手动填写，或测试列表中的第一个模型"
        />
        <Row
          title="添加手动模型"
          disabled={busy || !model.trim()}
          onPress={() => {
            const id = model.trim();
            if (!provider.models.some((item) => item.id === id))
              update({ ...provider, models: [...provider.models, { id }] });
            setModel("");
          }}
        />
        <Row
          title="测试模型"
          disabled={busy || (!model.trim() && !provider.models.length)}
          onPress={() =>
            run(async () => {
              await testModel(
                account,
                provider,
                model.trim() || provider.models[0].id
              );
              update({ ...provider, tested: Date.now() });
              notify("测试通过，模型返回了文本。");
            })
          }
        />
      </Card>
      <Card>
        <Row title="删除服务商" onPress={remove} disabled={busy} />
      </Card>
    </>
  );
}

function ContextForm({
  role,
  value,
  recommended,
  onSave
}: {
  role: Role;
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
      <Heading>{roles[role]} · 上下文与压缩</Heading>
      <Card>
        <Row
          title="按当前模型恢复推荐值"
          detail={`上下文窗口 ${number(
            recommended.context
          )} Token · 输出上限 ${number(recommended.output)} Token`}
          onPress={() => {
            setContext(String(recommended.context));
            setOutput(String(recommended.output));
          }}
        />
        <Field
          title={`上下文窗口（${number(MIN_MODEL_CONTEXT)}–${number(
            MAX_MODEL_CONTEXT
          )} Token）`}
          value={context}
          change={setContext}
          numeric
        />
        <Field
          title={`输出上限（${number(MIN_MODEL_OUTPUT)}–${number(
            MAX_MODEL_OUTPUT
          )} Token）`}
          value={output}
          change={setOutput}
          numeric
        />
        <Row
          title={`长内容处理：${compress ? "优先截短" : "按上下文自动压缩"}`}
          onPress={() => setCompress(!compress)}
        />
        <Row
          title="保存"
          disabled={!valid}
          onPress={() =>
            onSave({ context: ctxNum, output: outNum, compress })
          }
        />
      </Card>
    </>
  );
}

function Usage({ account }: { account: string }) {
  const [range, setRange] = useState(7);
  const [provider, setProvider] = useState("");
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
      map.set(label, (map.get(label) || 0) + total(row));
      return map;
    }, new Map<string, number>())
  ];
  const chart = (groups: [string, number][]) => {
    const max = Math.max(1, ...groups.map(([, n]) => n));
    return groups.map(([label, n]) => (
      <View key={label} style={{ padding: 8, gap: 4 }}>
        <Label secondary>
          {label} · {number(n)}
        </Label>
        <View
          style={{
            height: 4,
            borderRadius: 2,
            width: `${(n / max) * 100}%`,
            backgroundColor: "#629acb"
          }}
        />
      </View>
    ));
  };
  return (
    <>
      <Heading>Token 用量</Heading>
      <Card>
        <View style={styles.wrap}>
          {[1, 7, 30, 90, 0].map((days) => (
            <Row
              compact
              key={days}
              title={days === 1 ? "24 小时" : days ? `${days} 天` : "自定义"}
              selected={range === days}
              onPress={() => setRange(days)}
            />
          ))}
        </View>
        {!range && (
          <>
            <Field
              title="起始日期（YYYY-MM-DD）"
              value={from}
              change={setFrom}
            />
            <Field
              title="结束日期（YYYY-MM-DD）"
              value={through}
              change={setThrough}
            />
          </>
        )}
        <Row
          title={`${number(sum("input") + sum("output"))} Token`}
          detail={range === 1 ? "过去 24 小时" : `${first} 至 ${last}`}
        />
        <Row
          title={`输入 ${number(sum("input"))} · 输出 ${number(sum("output"))}`}
          detail={`缓存命中 ${number(sum("cache"))} · 调用 ${number(
            sum("calls")
          )} 次`}
        />
        {!!sum("unreported") && (
          <Row title={`${sum("unreported")} 次调用未返回 Token 数`} />
        )}
        {!valid && <Row title="请输入有效的日期范围" />}
        {valid && !rows.length && <Row title="此日期范围暂无用量" />}
      </Card>
      {rows.length > 0 && (
        <>
          <Card>
            <Row title="用量趋势" />
            {chart(
              group((row) => row.day).sort(([a], [b]) => a.localeCompare(b))
            )}
          </Card>
          <Card>
            <Row title="按服务商" />
            {chart(group((row) => row.provider).sort((a, b) => b[1] - a[1]))}
          </Card>
          <Card>
            <Row title="按模型" />
            <View style={styles.wrap}>
              {["", ...new Set(rows.map((row) => row.provider))].map(
                (value) => (
                  <Row
                    compact
                    key={value}
                    title={value || "全部"}
                    selected={provider === value}
                    onPress={() => setProvider(value)}
                  />
                )
              )}
            </View>
            {chart(
              group(
                (row) => row.model,
                provider
                  ? rows.filter((row) => row.provider === provider)
                  : rows
              ).sort((a, b) => b[1] - a[1])
            )}
          </Card>
        </>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, gap: 12 },
  card: { borderRadius: 13, padding: 4 },
  row: {
    paddingHorizontal: 10,
    paddingVertical: 9,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 6, padding: 6 },
  choice: { borderRadius: 18, minHeight: 36, paddingVertical: 5 },
  caption: { paddingHorizontal: 10, paddingBottom: 8 }
});
