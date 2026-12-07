import {
  DEFAULT_MODEL_CONTEXT,
  DEFAULT_MODEL_OUTPUT,
  inferModelLimits,
  resolveRoleLimits,
  type Effort,
  type Protocol,
  type SyncedModelConfig,
  type Tokens
} from "@notesnook/core";
import { db } from "../../common/db";
import { desktop } from "../../common/desktop-bridge";
import Config from "../../utils/config";
import type { Model } from "./service";

export const modelRoles = {
  main: "主模型",
  vision: "看图模型",
  light: "轻量模型"
} as const;

export type ModelRole = keyof typeof modelRoles;

export type ProviderModel = {
  id: string;
  capabilities?: string[];
  context?: number;
  maxOutput?: number;
};

export type Provider = {
  id: string;
  name: string;
  base: string;
  protocol: Protocol;
  models: ProviderModel[];
  keyCount: number;
  budget: number;
  tested?: number;
};

export type RoleSettings = {
  providerId: string;
  model: string;
  effort: Effort;
  context: number;
  output: number;
  compress: boolean;
};

export type ModelSettings = {
  providers: Provider[];
  roles: Record<ModelRole, RoleSettings>;
  updatedAt?: number;
};

export type UsageRow = Tokens & {
  day: string;
  minute: number;
  providerId: string;
  provider: string;
  model: string;
  calls: number;
  unreported: number;
};

export type ResolvedModelProfile = {
  account: string;
  name: string;
  provider: Provider;
  role: RoleSettings;
};

type LegacyProfile = Omit<Model, "key" | "fallbackKeys"> & {
  id: string;
  name: string;
  credential?: string;
  credentialFormat?: "list";
};

type LegacyModelSettings = {
  profiles: LegacyProfile[];
  roles: Partial<Record<ModelRole, string>>;
};

export const roleDefaults = (): RoleSettings => ({
  providerId: "",
  model: "",
  effort: "default",
  context: DEFAULT_MODEL_CONTEXT,
  output: DEFAULT_MODEL_OUTPUT,
  compress: false
});

export function limitsForProviderModel(
  provider: Provider | undefined,
  modelId: string
) {
  const meta = provider?.models.find((item) => item.id === modelId);
  return inferModelLimits(modelId, meta);
}

function normalizeRoleSettings(
  providers: Provider[],
  role: Partial<RoleSettings> | undefined
): RoleSettings {
  const merged = { ...roleDefaults(), ...role };
  if (!merged.model) return merged;
  const provider = providers.find((item) => item.id === merged.providerId);
  const meta = provider?.models.find((item) => item.id === merged.model);
  const limits = resolveRoleLimits(
    merged.context,
    merged.output,
    merged.model,
    meta
  );
  return {
    ...merged,
    context: limits.context,
    output: limits.output
  };
}

const emptySettings = (): ModelSettings => ({
  providers: [],
  roles: {
    main: roleDefaults(),
    vision: roleDefaults(),
    light: roleDefaults()
  }
});

const browserKeyStore = new Map<string, string[]>();
const keyStorageId = (account: string, providerId: string) =>
  `lume:models:${account}:keys:${providerId}`;

export const localDay = (date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(date.getDate()).padStart(2, "0")}`;

function isNewFormat(value: unknown): value is ModelSettings {
  return (
    !!value &&
    typeof value === "object" &&
    Array.isArray((value as ModelSettings).providers) &&
    !!(value as ModelSettings).roles &&
    typeof (value as ModelSettings).roles.main === "object"
  );
}

function migrateLegacySettings(
  account: string,
  legacy: LegacyModelSettings
): ModelSettings {
  const settings = emptySettings();
  const profileToProvider = new Map<string, Provider>();
  for (const profile of legacy.profiles ?? []) {
    if (!profile?.base || !profile?.model) continue;
    const provider: Provider = {
      id: profile.id,
      name: profile.name || profile.model,
      base: profile.base,
      protocol: profile.protocol,
      models: [{ id: profile.model }],
      keyCount: profile.credential ? 1 : 0,
      budget: 0
    };
    settings.providers.push(provider);
    profileToProvider.set(profile.id, provider);
    if (profile.credential) {
      Config.set(keyStorageId(account, provider.id), {
        credential: profile.credential,
        format: profile.credentialFormat ?? "single"
      });
    }
  }
  for (const role of Object.keys(modelRoles) as ModelRole[]) {
    const profileId = legacy.roles?.[role];
    const profile = legacy.profiles?.find((p) => p.id === profileId);
    if (profile && profileToProvider.has(profile.id)) {
      const limits = resolveRoleLimits(
        profile.context,
        profile.output,
        profile.model
      );
      settings.roles[role] = {
        providerId: profile.id,
        model: profile.model,
        effort: profile.effort ?? "default",
        context: limits.context,
        output: limits.output,
        compress: false
      };
    }
  }
  saveModelSettings(account, settings);
  return settings;
}

export function loadModelSettings(account: string): ModelSettings {
  if (!account) return emptySettings();
  const saved = Config.get<unknown>(`lume:models:${account}`);
  if (isNewFormat(saved)) {
    const providers = saved.providers ?? [];
    return {
      providers,
      roles: {
        main: normalizeRoleSettings(providers, saved.roles?.main),
        vision: normalizeRoleSettings(providers, saved.roles?.vision),
        light: normalizeRoleSettings(providers, saved.roles?.light)
      },
      updatedAt:
        typeof saved.updatedAt === "number" ? saved.updatedAt : undefined
    };
  }
  if (
    saved &&
    typeof saved === "object" &&
    Array.isArray((saved as LegacyModelSettings).profiles)
  ) {
    return migrateLegacySettings(account, saved as LegacyModelSettings);
  }
  const legacyKey = `lume:model:${account}`;
  const legacy = Config.get<Omit<Model, "key" | "fallbackKeys">>(legacyKey);
  if (!legacy?.base || !legacy.model) return emptySettings();
  return migrateLegacySettings(account, {
    profiles: [
      {
        id: "legacy",
        name: legacy.model,
        base: legacy.base,
        model: legacy.model,
        protocol: legacy.protocol,
        effort: legacy.effort,
        context: legacy.context,
        output: legacy.output,
        credential: Config.get<string>(`${legacyKey}:credential`)
      }
    ],
    roles: { main: "legacy" }
  });
}

export function saveModelSettings(
  account: string,
  settings: ModelSettings,
  options?: { sync?: boolean }
) {
  if (!account) return;
  const next: ModelSettings = {
    ...settings,
    updatedAt: options?.sync === false ? settings.updatedAt ?? Date.now() : Date.now()
  };
  Config.set(`lume:models:${account}`, next);
  Config.remove(`lume:model:${account}`);
  Config.remove(`lume:model:${account}:credential`);
  if (options?.sync !== false) {
    void pushModelSettingsToAccount(account, next).catch(() => undefined);
  }
}

export async function providerKeys(
  account: string,
  providerId: string
): Promise<string[]> {
  const storageKey = keyStorageId(account, providerId);
  const inMemory = browserKeyStore.get(storageKey);
  if (inMemory?.length) return inMemory;
  const stored = Config.get<{ credential?: string; format?: "list" | "single" }>(
    storageKey
  );
  if (stored?.credential && desktop) {
    const decrypted = await desktop.safeStorage.decryptString.query(
      stored.credential
    );
    if (decrypted) {
      if (stored.format === "list") {
        try {
          const parsed = JSON.parse(decrypted);
          const list = Array.isArray(parsed)
            ? parsed.filter((v): v is string => typeof v === "string" && !!v)
            : [];
          if (list.length) return list;
        } catch {
          // Fall through to synced config.
        }
      } else {
        return [decrypted];
      }
    }
  }
  if (db.isInitialized) {
    try {
      const user = await db.user.getUser();
      if (user?.id === account) {
        const synced = db.settings.getAssistantModelConfig();
        const cloudKeys = synced?.keys?.[providerId];
        if (Array.isArray(cloudKeys) && cloudKeys.length) {
          const clean = cloudKeys.filter(
            (v): v is string => typeof v === "string" && !!v.trim()
          );
          if (clean.length) {
            if (!desktop) browserKeyStore.set(storageKey, clean);
            return clean;
          }
        }
      }
    } catch {
      // Ignore if DB is locked or unavailable.
    }
  }
  return [];
}

export async function saveProviderKeys(
  account: string,
  providerId: string,
  keys: string[],
  options?: { sync?: boolean }
) {
  const clean = [...new Set(keys.map((v) => v.trim()).filter(Boolean))];
  const storageKey = keyStorageId(account, providerId);
  if (!clean.length) {
    browserKeyStore.delete(storageKey);
    Config.remove(storageKey);
  } else if (desktop) {
    if (!(await desktop.safeStorage.isEncryptionAvailable.query())) {
      throw new Error("系统密钥存储暂不可用，请解锁后重试。");
    }
    const credential = await desktop.safeStorage.encryptString.query(
      JSON.stringify(clean)
    );
    Config.set(storageKey, { credential, format: "list" });
  } else {
    browserKeyStore.set(storageKey, clean);
  }
  if (options?.sync !== false) {
    void pushModelSettingsToAccount(account).catch(() => undefined);
  }
}

export async function pushModelSettingsToAccount(
  account: string,
  settings?: ModelSettings
): Promise<void> {
  if (!account || !db.isInitialized) return;
  const user = await db.user.getUser();
  if (user?.id !== account) return;
  const current = settings ?? loadModelSettings(account);
  const keys: Record<string, string[]> = {};
  for (const provider of current.providers) {
    const list = await providerKeys(account, provider.id);
    if (list.length) keys[provider.id] = list;
  }
  const payload: SyncedModelConfig = {
    version: 1,
    updatedAt: current.updatedAt || Date.now(),
    providers: current.providers,
    roles: current.roles,
    keys
  };
  await db.settings.setAssistantModelConfig(payload);
}

export async function syncModelSettingsFromAccount(
  account: string
): Promise<ModelSettings> {
  const local = loadModelSettings(account);
  if (!account || !db.isInitialized) return local;
  try {
    const user = await db.user.getUser();
    if (user?.id !== account) return local;
    const cloud = db.settings.getAssistantModelConfig();
    if (!cloud) {
      if (local.providers.length > 0) {
        await pushModelSettingsToAccount(account, local);
      }
      return local;
    }
    const localUpdated = local.updatedAt ?? 0;
    const shouldApplyCloud =
      cloud.updatedAt > localUpdated ||
      (local.providers.length === 0 && cloud.providers.length > 0);
    if (!shouldApplyCloud) {
      if (localUpdated > cloud.updatedAt && local.providers.length > 0) {
        await pushModelSettingsToAccount(account, local);
      }
      return local;
    }
    const providers = cloud.providers ?? [];
    const hydratedProviders: Provider[] = [];
    for (const provider of providers) {
      const cloudKeys = Array.isArray(cloud.keys?.[provider.id])
        ? cloud.keys[provider.id].filter(
            (v): v is string => typeof v === "string" && !!v.trim()
          )
        : [];
      if (cloudKeys.length > 0) {
        try {
          await saveProviderKeys(account, provider.id, cloudKeys, {
            sync: false
          });
        } catch {
          // Keep in-memory fallback if OS keychain is temporarily unavailable.
          browserKeyStore.set(keyStorageId(account, provider.id), cloudKeys);
        }
      }
      hydratedProviders.push({
        ...provider,
        keyCount: cloudKeys.length || provider.keyCount
      });
    }
    const next: ModelSettings = {
      providers: hydratedProviders,
      roles: {
        main: normalizeRoleSettings(hydratedProviders, cloud.roles?.main),
        vision: normalizeRoleSettings(hydratedProviders, cloud.roles?.vision),
        light: normalizeRoleSettings(hydratedProviders, cloud.roles?.light)
      },
      updatedAt: cloud.updatedAt
    };
    saveModelSettings(account, next, { sync: false });
    return next;
  } catch {
    return local;
  }
}

export function getModelProfile(
  settings: ModelSettings,
  role: ModelRole,
  account = ""
): ResolvedModelProfile | undefined {
  const chosen =
    role === "light" && !settings.roles.light.model
      ? settings.roles.main
      : settings.roles[role];
  if (!chosen?.providerId || !chosen.model) return undefined;
  const provider = settings.providers.find(
    (item) => item.id === chosen.providerId
  );
  if (!provider) return undefined;
  return {
    account,
    name: chosen.model,
    provider,
    role: chosen
  };
}

export async function modelFromProfile(
  profile: ResolvedModelProfile
): Promise<Model> {
  const keys = profile.account
    ? await providerKeys(profile.account, profile.provider.id)
    : [];
  return {
    base: profile.provider.base,
    protocol: profile.provider.protocol,
    model: profile.role.model,
    key: keys[0] ?? "",
    fallbackKeys: keys.slice(1),
    effort: profile.role.effort,
    context: profile.role.context,
    output: profile.role.output,
    account: profile.account || undefined,
    providerId: profile.provider.id,
    providerName: profile.provider.name,
    budget: profile.provider.budget
  };
}

export function readUsage(
  account: string,
  from: string,
  through: string,
  since?: number
): UsageRow[] {
  const indexKey = `lume:models:${account}:usage`;
  const days = Config.get<string[]>(indexKey) ?? [];
  return days
    .filter((day) => day >= from && day <= through)
    .flatMap((day) => Config.get<UsageRow[]>(`${indexKey}:${day}`) ?? [])
    .filter((row) => since === undefined || row.minute >= since);
}

export function recordUsage(
  account: string,
  provider: { id: string; name: string },
  model: string,
  tokens?: Tokens
) {
  if (!account) return;
  const day = localDay();
  const minute = Math.floor(Date.now() / 60000);
  const indexKey = `lume:models:${account}:usage`;
  const dayKey = `${indexKey}:${day}`;
  const days = Config.get<string[]>(indexKey) ?? [];
  const rows = Config.get<UsageRow[]>(dayKey) ?? [];
  let row = rows.find(
    (item) =>
      item.providerId === provider.id &&
      item.model === model &&
      item.minute === minute
  );
  if (!row) {
    row = {
      day,
      minute,
      providerId: provider.id,
      provider: provider.name,
      model,
      calls: 0,
      unreported: 0,
      input: 0,
      output: 0,
      cache: 0
    };
    rows.push(row);
  }
  row.calls++;
  if (tokens) {
    row.input += tokens.input;
    row.output += tokens.output;
    row.cache += tokens.cache;
  } else {
    row.unreported++;
  }
  Config.set(dayKey, rows);
  if (!days.includes(day)) Config.set(indexKey, [...days, day]);
}

export function todayProviderUsage(account: string, providerId: string) {
  const today = localDay();
  return readUsage(account, today, today)
    .filter((row) => row.providerId === providerId)
    .reduce((sum, row) => sum + row.input + row.output, 0);
}
