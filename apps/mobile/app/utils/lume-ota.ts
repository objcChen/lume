import type { LumePlatform, LumeRelease } from "./lume-release";

export const LUME_OTA_CHANNEL = "stable";
export const LUME_OTA_SCHEMA_VERSION = 1;
export const LUME_OTA_PUBLIC_KEYS: Record<string, string> = {
  k1: "RPRUOuVGDtnHEAIV8KoFkTgWGfDUx9769GQlFbI7mn8="
};

export type OtaChannel = "stable" | "canary";
export type OtaTrackName = "rn" | "editor";
export type OtaTrackStatusValue = "embedded" | "pending" | "verified";
export type OtaBundleScope =
  | "android"
  | "ios"
  | "mobile"
  | "desktop"
  | "macos"
  | "windows"
  | "linux";
export type OtaBundleKind = "rnBundle" | "editorBundle" | "rendererBundle";

export type OtaBundleEntry = {
  id: string;
  version: string;
  scope: OtaBundleScope;
  path: string;
  size: number;
  sha256: string;
  signature: string;
  minNativeBuild: number | null;
  maxNativeBuild: number | null;
  minAppVersion: string | null;
  maxAppVersion: string | null;
  nativeFingerprint: string | null;
  hermesBytecodeVersion: number | null;
  excludedPaths: string[];
  mandatory: boolean;
  notes: string | null;
  rollbackTo: string | null;
  requiresRnId?: string | null;
  requiresEditorId?: string | null;
};

export type OtaPlatformRollbackMap = {
  rnBundle?: string | null;
  editorBundle?: string | null;
};

export type OtaPlatformManifest = {
  nativeRelease: LumeRelease | null;
  rnBundle: OtaBundleEntry | null;
  editorBundle: OtaBundleEntry | null;
  rollbackTo: OtaPlatformRollbackMap;
};

export type OtaManifest = {
  channel: OtaChannel;
  revision: number;
  publishedAt: string;
  disabledIds: string[];
  platforms: Partial<Record<LumePlatform | "macos" | "windows" | "linux", unknown>>;
};

export type OtaEnvelope = {
  schemaVersion: 1;
  keyId: string;
  signature: string;
  manifest: OtaManifest;
};

export type TrackStatus = {
  activeSlot: string | null;
  activeBundleId: string | null;
  activeVersion: string | null;
  activeDir: string | null;
  activeIndexUri?: string | null;
  readAccessDir?: string | null;
  stagedSlot: string | null;
  stagedBundleId: string | null;
  stagedVersion: string | null;
  previousSlot: string | null;
  status: OtaTrackStatusValue;
  bootAttempts: number;
  failedBundleIds: string[];
  lastRollbackReason: string | null;
};

export type LumeOtaStatus = {
  platform: "android" | "ios";
  appVersion: string;
  versionCode: number;
  baseBuild: number;
  runtimeFingerprint: string;
  hermesBytecodeVersion: number;
  rootDir: string;
  lastSeenRevision: number;
  rn: TrackStatus;
  editor: TrackStatus;
};

export type OtaTrackPlanAction =
  | { type: "noop"; reason: string }
  | {
      type: "rollback";
      track: OtaTrackName;
      reason: "disabled-by-manifest" | "rollback-to-builtin";
      replaceWith?: OtaBundleEntry;
    }
  | {
      type: "install";
      track: OtaTrackName;
      bundle: OtaBundleEntry;
    };

export type OtaPlan = {
  revision: number;
  keyId: string;
  rn: OtaTrackPlanAction;
  editor: OtaTrackPlanAction;
};

const BUNDLE_ID_RE = /^[0-9A-Za-z._-]{1,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BUNDLE_PATH_RE =
  /^\/downloads\/ota\/bundles\/lume-ota-(android|ios|mobile|macos|windows|linux|desktop)-(rn|editor|renderer)-([0-9A-Za-z._-]{1,64})-([0-9a-f]{12})\.zip$/;

const VALID_SCOPES = new Set<OtaBundleScope>([
  "android",
  "ios",
  "mobile",
  "desktop",
  "macos",
  "windows",
  "linux"
]);

/**
 * RFC 8785 subset canonical JSON matching Python:
 * `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Canonical JSON does not allow non-finite numbers");
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`
    );
    return `{${entries.join(",")}}`;
  }
  throw new Error(`Unsupported value type in canonicalJson: ${type}`);
}

export function buildManifestSignaturePayload(manifest: OtaManifest): string {
  return `lume-ota-manifest-v1\n${canonicalJson(manifest)}`;
}

export function buildBundleSignaturePayload(
  kind: OtaBundleKind,
  bundle: Pick<
    OtaBundleEntry,
    | "scope"
    | "id"
    | "sha256"
    | "size"
    | "minNativeBuild"
    | "maxNativeBuild"
    | "hermesBytecodeVersion"
  >
): string {
  return [
    "lume-ota-bundle-v1",
    `scope=${bundle.scope}`,
    `kind=${kind}`,
    `id=${bundle.id}`,
    `sha256=${bundle.sha256}`,
    `size=${bundle.size}`,
    `minNativeBuild=${bundle.minNativeBuild ?? ""}`,
    `maxNativeBuild=${bundle.maxNativeBuild ?? ""}`,
    `hermesBytecodeVersion=${bundle.hermesBytecodeVersion ?? ""}`
  ].join("\n");
}

export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) {
    throw new Error(`Invalid semver comparison: "${a}" vs "${b}"`);
  }
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function assertNullablePositiveInt(
  value: unknown,
  field: string
): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function assertNullableSemver(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !SEMVER_RE.test(value)) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function assertNullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

export function validateBundleEntry(
  raw: unknown,
  expectedKind: "rnBundle" | "editorBundle"
): OtaBundleEntry | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${expectedKind}`);
  }

  const id = raw.id;
  if (typeof id !== "string" || !BUNDLE_ID_RE.test(id)) {
    throw new Error(`Invalid ${expectedKind}.id`);
  }
  const version = raw.version;
  if (typeof version !== "string" || version.length < 1 || version.length > 64) {
    throw new Error(`Invalid ${expectedKind}.version`);
  }
  const scope = raw.scope;
  if (typeof scope !== "string" || !VALID_SCOPES.has(scope as OtaBundleScope)) {
    throw new Error(`Invalid ${expectedKind}.scope`);
  }
  const size = raw.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
    throw new Error(`Invalid ${expectedKind}.size`);
  }
  const sha256 = raw.sha256;
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    throw new Error(`Invalid ${expectedKind}.sha256`);
  }
  const path = raw.path;
  if (typeof path !== "string") {
    throw new Error(`Invalid ${expectedKind}.path`);
  }
  const pathMatch = BUNDLE_PATH_RE.exec(path);
  if (!pathMatch) {
    throw new Error(`Disallowed ${expectedKind}.path`);
  }
  const [, pathScope, pathKind, , pathHash] = pathMatch;
  const expectedPathKind = expectedKind === "rnBundle" ? "rn" : "editor";
  if (pathKind !== expectedPathKind) {
    throw new Error(`Mismatched ${expectedKind}.path kind`);
  }
  if (pathScope !== scope) {
    throw new Error(`Mismatched ${expectedKind}.path scope`);
  }
  if (pathHash !== sha256.slice(0, 12)) {
    throw new Error(`Mismatched ${expectedKind}.path hash suffix`);
  }

  const signature = raw.signature;
  if (
    typeof signature !== "string" ||
    signature.length < 16 ||
    !BASE64_RE.test(signature)
  ) {
    throw new Error(`Invalid ${expectedKind}.signature`);
  }

  const minNativeBuild = assertNullablePositiveInt(
    raw.minNativeBuild,
    `${expectedKind}.minNativeBuild`
  );
  const maxNativeBuild = assertNullablePositiveInt(
    raw.maxNativeBuild,
    `${expectedKind}.maxNativeBuild`
  );
  if (
    minNativeBuild !== null &&
    maxNativeBuild !== null &&
    minNativeBuild > maxNativeBuild
  ) {
    throw new Error(`Invalid ${expectedKind} native build range`);
  }

  const minAppVersion = assertNullableSemver(
    raw.minAppVersion,
    `${expectedKind}.minAppVersion`
  );
  const maxAppVersion = assertNullableSemver(
    raw.maxAppVersion,
    `${expectedKind}.maxAppVersion`
  );
  if (
    minAppVersion !== null &&
    maxAppVersion !== null &&
    compareSemver(minAppVersion, maxAppVersion) > 0
  ) {
    throw new Error(`Invalid ${expectedKind} app version range`);
  }

  const nativeFingerprint = assertNullableString(
    raw.nativeFingerprint,
    `${expectedKind}.nativeFingerprint`
  );
  const hermesBytecodeVersion = assertNullablePositiveInt(
    raw.hermesBytecodeVersion,
    `${expectedKind}.hermesBytecodeVersion`
  );

  let excludedPaths: string[] = [];
  if (raw.excludedPaths !== undefined && raw.excludedPaths !== null) {
    if (
      !Array.isArray(raw.excludedPaths) ||
      !raw.excludedPaths.every(
        (p) => typeof p === "string" && p.length > 0 && !p.includes("..")
      )
    ) {
      throw new Error(`Invalid ${expectedKind}.excludedPaths`);
    }
    excludedPaths = raw.excludedPaths;
  }

  const mandatory = raw.mandatory;
  if (typeof mandatory !== "boolean") {
    throw new Error(`Invalid ${expectedKind}.mandatory`);
  }

  const notes = assertNullableString(raw.notes, `${expectedKind}.notes`);
  const rollbackTo = assertNullableString(
    raw.rollbackTo,
    `${expectedKind}.rollbackTo`
  );
  if (
    rollbackTo !== null &&
    rollbackTo !== "builtin" &&
    !BUNDLE_ID_RE.test(rollbackTo)
  ) {
    throw new Error(`Invalid ${expectedKind}.rollbackTo`);
  }

  const requiresRnId = assertNullableString(
    raw.requiresRnId,
    `${expectedKind}.requiresRnId`
  );
  const requiresEditorId = assertNullableString(
    raw.requiresEditorId,
    `${expectedKind}.requiresEditorId`
  );

  return {
    id,
    version,
    scope: scope as OtaBundleScope,
    path,
    size,
    sha256,
    signature,
    minNativeBuild,
    maxNativeBuild,
    minAppVersion,
    maxAppVersion,
    nativeFingerprint,
    hermesBytecodeVersion,
    excludedPaths,
    mandatory,
    notes,
    rollbackTo,
    ...(requiresRnId !== null ? { requiresRnId } : {}),
    ...(requiresEditorId !== null ? { requiresEditorId } : {})
  };
}

export function parseOtaEnvelope(raw: unknown): OtaEnvelope {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid OTA envelope");
  }
  if (raw.schemaVersion !== LUME_OTA_SCHEMA_VERSION) {
    throw new Error(`Unsupported OTA schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (typeof raw.keyId !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(raw.keyId)) {
    throw new Error("Invalid OTA keyId");
  }
  if (
    typeof raw.signature !== "string" ||
    raw.signature.length < 16 ||
    !BASE64_RE.test(raw.signature)
  ) {
    throw new Error("Invalid OTA signature");
  }
  if (!isPlainObject(raw.manifest)) {
    throw new Error("Invalid OTA manifest");
  }

  const m = raw.manifest;
  if (m.channel !== "stable" && m.channel !== "canary") {
    throw new Error("Invalid OTA channel");
  }
  if (
    typeof m.revision !== "number" ||
    !Number.isSafeInteger(m.revision) ||
    m.revision < 1
  ) {
    throw new Error("Invalid OTA revision");
  }
  if (typeof m.publishedAt !== "string" || m.publishedAt.length < 10) {
    throw new Error("Invalid OTA publishedAt");
  }
  if (
    !Array.isArray(m.disabledIds) ||
    !m.disabledIds.every((id) => typeof id === "string" && BUNDLE_ID_RE.test(id))
  ) {
    throw new Error("Invalid OTA disabledIds");
  }
  if (!isPlainObject(m.platforms)) {
    throw new Error("Invalid OTA platforms");
  }

  return {
    schemaVersion: 1,
    keyId: raw.keyId,
    signature: raw.signature,
    manifest: m as unknown as OtaManifest
  };
}

export function readPlatformOtaEntry(
  manifest: OtaManifest,
  platform: LumePlatform
): OtaPlatformManifest | null {
  const platforms = manifest.platforms;
  const rawEntry =
    platform === "androidNext"
      ? (platforms.androidNext ?? platforms.android)
      : platforms[platform];

  if (rawEntry === undefined || rawEntry === null) return null;
  if (!isPlainObject(rawEntry)) {
    throw new Error(`Invalid OTA platform entry for ${platform}`);
  }

  const rnBundle = validateBundleEntry(rawEntry.rnBundle, "rnBundle");
  const editorBundle = validateBundleEntry(
    rawEntry.editorBundle,
    "editorBundle"
  );

  const rollbackTo: OtaPlatformRollbackMap = {};
  if (rawEntry.rollbackTo !== undefined && rawEntry.rollbackTo !== null) {
    if (!isPlainObject(rawEntry.rollbackTo)) {
      throw new Error(`Invalid rollbackTo map for platform "${platform}"`);
    }
    for (const kind of ["rnBundle", "editorBundle"] as const) {
      const target = rawEntry.rollbackTo[kind];
      if (target === undefined || target === null) continue;
      if (
        typeof target !== "string" ||
        (target !== "builtin" && !BUNDLE_ID_RE.test(target))
      ) {
        throw new Error(`Invalid rollbackTo.${kind} for platform "${platform}"`);
      }
      rollbackTo[kind] = target;
    }
  }

  // Enforce expected scopes for mobile tracks
  const expectedRnScope = platform === "ios" ? "ios" : "android";
  if (rnBundle && rnBundle.scope !== expectedRnScope) {
    throw new Error(
      `Invalid rnBundle.scope "${rnBundle.scope}" for platform "${platform}"`
    );
  }
  if (
    editorBundle &&
    editorBundle.scope !== "mobile" &&
    editorBundle.scope !== expectedRnScope
  ) {
    throw new Error(
      `Invalid editorBundle.scope "${editorBundle.scope}" for platform "${platform}"`
    );
  }

  return {
    nativeRelease: (rawEntry.nativeRelease as LumeRelease | null) ?? null,
    rnBundle,
    editorBundle,
    rollbackTo
  };
}

export function isBundleCompatibleWithDevice(
  bundle: OtaBundleEntry,
  device: Pick<
    LumeOtaStatus,
    "appVersion" | "versionCode" | "runtimeFingerprint" | "hermesBytecodeVersion"
  >
): { compatible: true } | { compatible: false; reason: string } {
  const deviceBuild = Number(device.versionCode);
  if (
    (bundle.minNativeBuild !== null || bundle.maxNativeBuild !== null) &&
    (!Number.isSafeInteger(deviceBuild) || deviceBuild < 1)
  ) {
    return { compatible: false, reason: "invalid-native-build" };
  }
  if (
    bundle.minNativeBuild !== null &&
    deviceBuild < bundle.minNativeBuild
  ) {
    return { compatible: false, reason: "below-min-native-build" };
  }
  if (
    bundle.maxNativeBuild !== null &&
    deviceBuild > bundle.maxNativeBuild
  ) {
    return { compatible: false, reason: "above-max-native-build" };
  }
  if (
    bundle.minAppVersion !== null &&
    compareSemver(device.appVersion, bundle.minAppVersion) < 0
  ) {
    return { compatible: false, reason: "below-min-app-version" };
  }
  if (
    bundle.maxAppVersion !== null &&
    compareSemver(device.appVersion, bundle.maxAppVersion) > 0
  ) {
    return { compatible: false, reason: "above-max-app-version" };
  }
  if (
    bundle.nativeFingerprint !== null &&
    bundle.nativeFingerprint !== device.runtimeFingerprint
  ) {
    return { compatible: false, reason: "runtime-fingerprint-mismatch" };
  }
  if (
    bundle.hermesBytecodeVersion !== null &&
    bundle.hermesBytecodeVersion !== device.hermesBytecodeVersion
  ) {
    return { compatible: false, reason: "hermes-bytecode-mismatch" };
  }
  return { compatible: true };
}

function planSingleTrack(
  track: OtaTrackName,
  bundle: OtaBundleEntry | null,
  platformRollback: string | null,
  trackStatus: TrackStatus,
  disabledIds: Set<string>,
  device: Pick<
    LumeOtaStatus,
    "appVersion" | "versionCode" | "runtimeFingerprint" | "hermesBytecodeVersion"
  >
): OtaTrackPlanAction {
  const activeId = trackStatus.activeBundleId;
  const stagedId = trackStatus.stagedBundleId;
  const activeDisabled = !!activeId && disabledIds.has(activeId);
  const stagedDisabled = !!stagedId && disabledIds.has(stagedId);
  const forcedBuiltin = (bundle?.rollbackTo ?? platformRollback) === "builtin";

  const canInstallReplacement =
    bundle !== null &&
    !forcedBuiltin &&
    !disabledIds.has(bundle.id) &&
    !trackStatus.failedBundleIds.includes(bundle.id) &&
    isBundleCompatibleWithDevice(bundle, device).compatible;

  if (forcedBuiltin) {
    if (activeId || stagedId) {
      return {
        type: "rollback",
        track,
        reason: "rollback-to-builtin"
      };
    }
    return { type: "noop", reason: "already-builtin" };
  }

  if (activeDisabled || stagedDisabled) {
    const replaceWith =
      canInstallReplacement &&
      bundle &&
      bundle.id !== activeId &&
      bundle.id !== stagedId
        ? bundle
        : undefined;
    return {
      type: "rollback",
      track,
      reason: "disabled-by-manifest",
      ...(replaceWith ? { replaceWith } : {})
    };
  }

  if (!bundle) {
    return { type: "noop", reason: "no-bundle-published" };
  }

  if (disabledIds.has(bundle.id)) {
    return { type: "noop", reason: "target-bundle-disabled" };
  }

  if (bundle.id === activeId) {
    return { type: "noop", reason: "already-active" };
  }

  if (bundle.id === stagedId) {
    return { type: "noop", reason: "already-staged" };
  }

  if (trackStatus.failedBundleIds.includes(bundle.id)) {
    return { type: "noop", reason: "bundle-previously-failed" };
  }

  const compat = isBundleCompatibleWithDevice(bundle, device);
  if (!compat.compatible) {
    return { type: "noop", reason: compat.reason };
  }

  return { type: "install", track, bundle };
}

export function planOtaActions(
  envelope: OtaEnvelope,
  platform: LumePlatform,
  device: LumeOtaStatus
): OtaPlan {
  if (envelope.manifest.revision < device.lastSeenRevision) {
    throw new Error(
      `Stale OTA manifest revision ${envelope.manifest.revision} < ${device.lastSeenRevision}`
    );
  }

  const platformEntry = readPlatformOtaEntry(envelope.manifest, platform);
  if (!platformEntry) {
    return {
      revision: envelope.manifest.revision,
      keyId: envelope.keyId,
      rn: { type: "noop", reason: "platform-not-present" },
      editor: { type: "noop", reason: "platform-not-present" }
    };
  }

  const disabledIds = new Set(envelope.manifest.disabledIds);
  let rn = planSingleTrack(
    "rn",
    platformEntry.rnBundle,
    platformEntry.rollbackTo.rnBundle ?? null,
    device.rn,
    disabledIds,
    device
  );
  let editor = planSingleTrack(
    "editor",
    platformEntry.editorBundle,
    platformEntry.rollbackTo.editorBundle ?? null,
    device.editor,
    disabledIds,
    device
  );

  // Coordinated dependency guard: if editorBundle requires a specific RN bundle,
  // only install editorBundle when that RN bundle is active, staged, or being installed now.
  if (editor.type === "install" && editor.bundle.requiresRnId) {
    const requiredRnId = editor.bundle.requiresRnId;
    const rnWillMatch =
      device.rn.activeBundleId === requiredRnId ||
      device.rn.stagedBundleId === requiredRnId ||
      (rn.type === "install" && rn.bundle.id === requiredRnId) ||
      (rn.type === "rollback" && rn.replaceWith?.id === requiredRnId);
    if (!rnWillMatch) {
      editor = { type: "noop", reason: "missing-required-rn-bundle" };
    }
  }

  if (rn.type === "install" && rn.bundle.requiresEditorId) {
    const requiredEditorId = rn.bundle.requiresEditorId;
    const editorWillMatch =
      device.editor.activeBundleId === requiredEditorId ||
      device.editor.stagedBundleId === requiredEditorId ||
      (editor.type === "install" && editor.bundle.id === requiredEditorId) ||
      (editor.type === "rollback" &&
        editor.replaceWith?.id === requiredEditorId);
    if (!editorWillMatch) {
      rn = { type: "noop", reason: "missing-required-editor-bundle" };
    }
  }

  return {
    revision: envelope.manifest.revision,
    keyId: envelope.keyId,
    rn,
    editor
  };
}

/**
 * Pure editor source state model (shared by source.ts and unit tests).
 */
export type EditorSourceState = {
  uri: string;
  allowingReadAccessToURL?: string;
  isOta: boolean;
  otaId: string | null;
  revision: number;
  pendingSwap: {
    uri: string;
    allowingReadAccessToURL?: string;
    otaId: string;
  } | null;
  failedOtaIds: string[];
};

export function createBuiltinEditorSourceState(
  builtinUri: string,
  revision = 0,
  failedOtaIds: string[] = []
): EditorSourceState {
  return {
    uri: builtinUri,
    allowingReadAccessToURL: undefined,
    isOta: false,
    otaId: null,
    revision,
    pendingSwap: null,
    failedOtaIds
  };
}

export function applyEditorSourceTransition(
  state: EditorSourceState,
  event:
    | {
        type: "apply-ota";
        otaId: string;
        uri: string;
        allowingReadAccessToURL?: string;
        currentlyEditing: boolean;
      }
    | { type: "flush-pending" }
    | { type: "fallback-builtin"; builtinUri: string; failedOtaId?: string | null }
): EditorSourceState {
  switch (event.type) {
    case "apply-ota": {
      if (state.failedOtaIds.includes(event.otaId)) {
        return state;
      }
      if (state.isOta && state.otaId === event.otaId && state.uri === event.uri) {
        return state.pendingSwap ? { ...state, pendingSwap: null } : state;
      }
      if (event.currentlyEditing) {
        return {
          ...state,
          pendingSwap: {
            otaId: event.otaId,
            uri: event.uri,
            allowingReadAccessToURL: event.allowingReadAccessToURL
          }
        };
      }
      return {
        ...state,
        uri: event.uri,
        allowingReadAccessToURL: event.allowingReadAccessToURL,
        isOta: true,
        otaId: event.otaId,
        revision: state.revision + 1,
        pendingSwap: null
      };
    }
    case "flush-pending": {
      if (!state.pendingSwap) return state;
      if (state.failedOtaIds.includes(state.pendingSwap.otaId)) {
        return { ...state, pendingSwap: null };
      }
      return {
        ...state,
        uri: state.pendingSwap.uri,
        allowingReadAccessToURL: state.pendingSwap.allowingReadAccessToURL,
        isOta: true,
        otaId: state.pendingSwap.otaId,
        revision: state.revision + 1,
        pendingSwap: null
      };
    }
    case "fallback-builtin": {
      const nextFailed =
        event.failedOtaId && !state.failedOtaIds.includes(event.failedOtaId)
          ? [...state.failedOtaIds, event.failedOtaId]
          : state.failedOtaIds;
      if (!state.isOta && state.uri === event.builtinUri && !state.pendingSwap) {
        return nextFailed === state.failedOtaIds
          ? state
          : { ...state, failedOtaIds: nextFailed };
      }
      return {
        uri: event.builtinUri,
        allowingReadAccessToURL: undefined,
        isOta: false,
        otaId: null,
        revision: state.revision + 1,
        pendingSwap: null,
        failedOtaIds: nextFailed
      };
    }
  }
}

export function shouldAutoCheckOta(
  now: number,
  lastCheckedAt: number,
  debounceMs = 5000
): boolean {
  if (lastCheckedAt <= 0) return true;
  return now - lastCheckedAt >= debounceMs;
}

export function canAutoApplyStagedRnOta(params: {
  stagedBundleId: string | null | undefined;
  appLocked: boolean;
  currentlyEditing: boolean;
  hasPendingNative: boolean;
  alreadyAttemptedIds: ReadonlySet<string> | readonly string[];
}): boolean {
  const {
    stagedBundleId,
    appLocked,
    currentlyEditing,
    hasPendingNative,
    alreadyAttemptedIds
  } = params;
  if (!stagedBundleId) return false;
  if (appLocked || currentlyEditing || hasPendingNative) return false;
  if (Array.isArray(alreadyAttemptedIds)) {
    return !alreadyAttemptedIds.includes(stagedBundleId);
  }
  return !(alreadyAttemptedIds as ReadonlySet<string>).has(stagedBundleId);
}
