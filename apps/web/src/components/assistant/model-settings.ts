import { desktop } from "../../common/desktop-bridge";
import Config from "../../utils/config";
import type { Model } from "./service";

export const modelRoles = {
  main: "主模型",
  vision: "看图模型",
  light: "轻量模型"
} as const;

export type ModelRole = keyof typeof modelRoles;
type Profile = Omit<Model, "key" | "fallbackKeys"> & {
  id: string;
  name: string;
  credential?: string;
  credentialFormat?: "list";
};
export type ModelSettings = {
  profiles: Profile[];
  roles: Partial<Record<ModelRole, string>>;
};

const browserCredentials = new WeakMap<Profile, string[]>();
let browserSettings: { account: string; value: ModelSettings } | undefined;

export function loadModelSettings(account: string): ModelSettings {
  if (browserSettings?.account === account) return browserSettings.value;
  browserSettings = undefined;
  const saved = Config.get<ModelSettings>(`lume:models:${account}`);
  if (saved) return saved;
  const legacyKey = `lume:model:${account}`;
  const legacy = Config.get<Omit<Model, "key" | "fallbackKeys">>(legacyKey);
  if (!legacy?.base || !legacy.model) return { profiles: [], roles: {} };
  return {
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
  };
}

export function getModelProfile(settings: ModelSettings, role: ModelRole) {
  const id =
    settings.roles[role] ??
    (role === "light" ? settings.roles.main : undefined);
  return settings.profiles.find((profile) => profile.id === id);
}

export async function modelFromProfile(profile: Profile): Promise<Model> {
  const { credential, credentialFormat, id, name, ...model } = profile;
  const decrypted =
    credential && desktop
      ? await desktop.safeStorage.decryptString.query(credential)
      : "";
  const keys: string[] =
    browserCredentials.get(profile) ??
    (credentialFormat === "list" && decrypted
      ? JSON.parse(decrypted)
      : [decrypted]);
  return { ...model, key: keys[0] ?? "", fallbackKeys: keys.slice(1) };
}

export async function protectModelProfile(
  id: string,
  name: string,
  model: Model
): Promise<Profile> {
  const { key, fallbackKeys, ...settings } = model;
  const keys = [
    ...new Set(
      [key, ...(fallbackKeys ?? [])]
        .map((value) => value.trim())
        .filter(Boolean)
    )
  ];
  if (
    keys.length &&
    desktop &&
    !(await desktop.safeStorage.isEncryptionAvailable.query())
  )
    throw new Error("系统密钥存储暂不可用，请解锁后重试。");
  const profile: Profile = {
    ...settings,
    id,
    name,
    credentialFormat: "list",
    credential:
      keys.length && desktop
        ? await desktop.safeStorage.encryptString.query(JSON.stringify(keys))
        : undefined
  };
  if (!desktop) browserCredentials.set(profile, keys);
  return profile;
}

export function saveModelSettings(account: string, settings: ModelSettings) {
  if (!desktop) browserSettings = { account, value: settings };
  Config.set(`lume:models:${account}`, settings);
  Config.remove(`lume:model:${account}`);
  Config.remove(`lume:model:${account}:credential`);
}
