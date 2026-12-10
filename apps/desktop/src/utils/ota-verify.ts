/*
This file is part of the Notesnook project (https://notesnook.com/)

Copyright (C) 2023 Streetwriters (Private) Limited

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

import crypto from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { z } from "zod";

export const LUME_OTA_ORIGIN = "https://lume.objchen.cn";
export const DESKTOP_NATIVE_FINGERPRINT = "electron37-ipc-v1";

/**
 * 12-byte ASN.1 SPKI DER prefix for an Ed25519 public key.
 * Combined with a 32-byte raw Ed25519 key -> valid SPKI DER key for node:crypto.
 */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Pinned Ed25519 public keys (keyId -> base64 raw 32-byte public key).
 * Matches deploy/site/ota-keys.json.
 */
export const OTA_PUBLIC_KEYS: Readonly<Record<string, string>> = {
  k1: "RPRUOuVGDtnHEAIV8KoFkTgWGfDUx9769GQlFbI7mn8="
};

const BUNDLE_PATH_RE =
  /^\/downloads\/ota\/bundles\/lume-ota-(?:android|ios|mobile|macos|windows|linux|desktop)-(?:rn|editor|renderer)-[0-9A-Za-z._-]{1,64}-([0-9a-f]{12})\.zip$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export const OtaNativeReleaseSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  build: z.number().int().positive(),
  versionCode: z.number().int().positive().optional(),
  path: z.string().regex(/^\/downloads\/releases\/[0-9A-Za-z._-]+$/),
  size: z.number().int().positive(),
  sha256: z.string().regex(SHA256_RE)
});

export const OtaRendererBundleSchema = z
  .object({
    id: z.string().min(1).max(128),
    version: z.string().min(1).max(64),
    scope: z.enum(["desktop", "macos", "windows", "linux"]),
    path: z.string().regex(BUNDLE_PATH_RE),
    size: z.number().int().positive(),
    sha256: z.string().regex(SHA256_RE),
    signature: z.string().min(1),
    minNativeBuild: z.number().int().nonnegative().nullable().optional(),
    maxNativeBuild: z.number().int().nonnegative().nullable().optional(),
    minAppVersion: z.string().regex(SEMVER_RE).nullable().optional(),
    maxAppVersion: z.string().regex(SEMVER_RE).nullable().optional(),
    nativeFingerprint: z.string().min(1).nullable().optional(),
    hermesBytecodeVersion: z.number().int().nullable().optional(),
    mandatory: z.boolean().optional().default(false),
    notes: z.string().optional().default(""),
    rollbackTo: z.string().min(1).nullable().optional()
  })
  .passthrough()
  .superRefine((bundle, ctx) => {
    const match = BUNDLE_PATH_RE.exec(bundle.path);
    if (!match || match[1] !== bundle.sha256.slice(0, 12)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Bundle filename hash suffix does not match sha256 prefix.",
        path: ["path"]
      });
    }
  });

const OtaPlatformRollbackSchema = z.union([
  z.string().min(1),
  z
    .object({
      rendererBundle: z.string().min(1).nullable().optional()
    })
    .passthrough()
]);

export const OtaDesktopPlatformSchema = z
  .object({
    nativeRelease: OtaNativeReleaseSchema.nullable().optional(),
    rendererBundle: OtaRendererBundleSchema.nullable().optional(),
    rollbackTo: OtaPlatformRollbackSchema.nullable().optional()
  })
  .passthrough();

export const OtaManifestSchema = z
  .object({
    channel: z.enum(["stable", "canary"]),
    revision: z.number().int().nonnegative(),
    publishedAt: z.string().min(1),
    disabledIds: z.array(z.string()).default([]),
    platforms: z
      .object({
        macos: OtaDesktopPlatformSchema.nullable().optional(),
        windows: OtaDesktopPlatformSchema.nullable().optional(),
        linux: OtaDesktopPlatformSchema.nullable().optional(),
        desktop: OtaDesktopPlatformSchema.nullable().optional()
      })
      .passthrough()
  })
  .passthrough();

export const OtaEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  keyId: z.string().min(1).max(32),
  signature: z.string().min(1),
  manifest: OtaManifestSchema
});

export type OtaNativeRelease = z.infer<typeof OtaNativeReleaseSchema>;
export type OtaRendererBundle = z.infer<typeof OtaRendererBundleSchema>;
export type OtaDesktopPlatform = z.infer<typeof OtaDesktopPlatformSchema>;
export type OtaManifest = z.infer<typeof OtaManifestSchema>;
export type OtaEnvelope = z.infer<typeof OtaEnvelopeSchema>;

/**
 * Deterministic canonical JSON (RFC 8785 subset matching Python's
 * `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value as number)) {
      throw new Error("Non-finite numbers are not allowed in canonical JSON.");
    }
    return JSON.stringify(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of keys) {
      const val = record[key];
      if (val === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
    }
    return "{" + parts.join(",") + "}";
  }
  throw new Error(`Unsupported value type in canonical JSON: ${type}`);
}

export function buildManifestSignaturePayload(manifest: unknown): string {
  return `lume-ota-manifest-v1\n${canonicalJson(manifest)}`;
}

export function buildBundleSignaturePayload(
  bundle: Pick<
    OtaRendererBundle,
    | "scope"
    | "id"
    | "sha256"
    | "size"
    | "minNativeBuild"
    | "maxNativeBuild"
    | "hermesBytecodeVersion"
  >,
  kind: "rnBundle" | "editorBundle" | "rendererBundle" = "rendererBundle"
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

export function rawPublicKeyToKeyObject(rawBase64: string): crypto.KeyObject {
  const raw = Buffer.from(rawBase64, "base64");
  if (raw.length !== 32) {
    throw new Error(`Invalid Ed25519 public key length: ${raw.length}`);
  }
  const spki = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  return crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
}

export function verifyEd25519(
  payloadUtf8: string,
  signatureBase64: string,
  keyId: string,
  publicKeys: Readonly<Record<string, string>> = OTA_PUBLIC_KEYS
): boolean {
  const rawPubKey = publicKeys[keyId];
  if (!rawPubKey) return false;
  try {
    const sig = Buffer.from(signatureBase64, "base64");
    if (sig.length !== 64) return false;
    const keyObject = rawPublicKeyToKeyObject(rawPubKey);
    return crypto.verify(null, Buffer.from(payloadUtf8, "utf8"), keyObject, sig);
  } catch {
    return false;
  }
}

export function parseAndVerifyOtaEnvelope(
  rawJson: unknown,
  publicKeys: Readonly<Record<string, string>> = OTA_PUBLIC_KEYS
): OtaEnvelope {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    throw new Error("OTA manifest envelope must be a JSON object.");
  }
  const rawRecord = rawJson as Record<string, unknown>;
  if (
    rawRecord.schemaVersion !== 1 ||
    typeof rawRecord.keyId !== "string" ||
    typeof rawRecord.signature !== "string" ||
    !rawRecord.manifest ||
    typeof rawRecord.manifest !== "object" ||
    Array.isArray(rawRecord.manifest)
  ) {
    throw new Error("Malformed OTA manifest envelope.");
  }

  // Verify signature over the exact raw manifest object BEFORE Zod defaults/transforms.
  const manifestPayload = buildManifestSignaturePayload(rawRecord.manifest);
  if (
    !verifyEd25519(
      manifestPayload,
      rawRecord.signature,
      rawRecord.keyId,
      publicKeys
    )
  ) {
    throw new Error("OTA manifest Ed25519 signature verification failed.");
  }

  return OtaEnvelopeSchema.parse(rawJson);
}

export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) {
    throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  }
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function resolveOtaDownloadUrl(bundlePath: string): string {
  if (!BUNDLE_PATH_RE.test(bundlePath)) {
    throw new Error(`Disallowed OTA bundle path: ${bundlePath}`);
  }
  return `${LUME_OTA_ORIGIN}${bundlePath}`;
}

export async function verifyFileSha256AndSize(
  filePath: string,
  expectedSha256: string,
  expectedSize: number
): Promise<boolean> {
  if (!SHA256_RE.test(expectedSha256) || expectedSize <= 0) return false;
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size !== expectedSize) return false;

  const actualSha = await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
  return actualSha === expectedSha256;
}

export interface EvaluateDesktopOtaInput {
  envelope: OtaEnvelope;
  platform: NodeJS.Platform;
  currentAppVersion: string;
  currentNativeBuild: number;
  currentFingerprint?: string;
  lastSeenRevision: number;
  activeOtaId: string | null;
  stagedOtaId: string | null;
  failedIds: string[];
  publicKeys?: Readonly<Record<string, string>>;
}

export type EvaluateDesktopOtaDecision =
  | {
      action: "reject";
      reason: "replay-revision" | "invalid-bundle-signature";
    }
  | {
      action: "rollback";
      reason: "disabled-by-manifest" | "manifest-rollback-builtin";
      target: "builtin";
      revision: number;
    }
  | {
      action: "incompatible";
      reason:
        | "native-fingerprint-mismatch"
        | "min-app-version"
        | "max-app-version"
        | "min-native-build"
        | "max-native-build";
      revision: number;
      nativeRelease: OtaNativeRelease | null;
    }
  | {
      action: "none";
      reason:
        | "no-platform-entry"
        | "no-bundle"
        | "bundle-disabled"
        | "previously-failed"
        | "already-installed";
      revision: number;
      nativeRelease: OtaNativeRelease | null;
    }
  | {
      action: "update";
      bundle: OtaRendererBundle;
      revision: number;
      nativeRelease: OtaNativeRelease | null;
    };

export function getPlatformManifestEntry(
  manifest: OtaManifest,
  platform: NodeJS.Platform
): OtaDesktopPlatform | null {
  const key =
    platform === "darwin"
      ? "macos"
      : platform === "win32"
      ? "windows"
      : "linux";
  return manifest.platforms[key] ?? manifest.platforms.desktop ?? null;
}

export function evaluateDesktopOta(
  input: EvaluateDesktopOtaInput
): EvaluateDesktopOtaDecision {
  const {
    envelope,
    platform,
    currentAppVersion,
    currentNativeBuild,
    currentFingerprint = DESKTOP_NATIVE_FINGERPRINT,
    lastSeenRevision,
    activeOtaId,
    stagedOtaId,
    failedIds,
    publicKeys = OTA_PUBLIC_KEYS
  } = input;
  const { manifest, keyId } = envelope;

  if (manifest.revision < lastSeenRevision) {
    return { action: "reject", reason: "replay-revision" };
  }

  const entry = getPlatformManifestEntry(manifest, platform);
  const bundle = entry?.rendererBundle ?? null;
  const nativeRelease = entry?.nativeRelease ?? null;
  const disabledSet = new Set(manifest.disabledIds);

  // Remote kill-switch / rollback check takes precedence over everything else.
  if (activeOtaId && disabledSet.has(activeOtaId)) {
    return {
      action: "rollback",
      reason: "disabled-by-manifest",
      target: "builtin",
      revision: manifest.revision
    };
  }

  const platformRollback =
    typeof entry?.rollbackTo === "string"
      ? entry.rollbackTo
      : entry?.rollbackTo?.rendererBundle ?? null;
  const rollbackTarget = bundle?.rollbackTo ?? platformRollback;
  if (rollbackTarget === "builtin") {
    if (activeOtaId !== null || stagedOtaId !== null) {
      return {
        action: "rollback",
        reason: "manifest-rollback-builtin",
        target: "builtin",
        revision: manifest.revision
      };
    }
    return {
      action: "none",
      reason: "no-bundle",
      revision: manifest.revision,
      nativeRelease
    };
  }

  if (!entry) {
    return {
      action: "none",
      reason: "no-platform-entry",
      revision: manifest.revision,
      nativeRelease: null
    };
  }

  if (!bundle) {
    return {
      action: "none",
      reason: "no-bundle",
      revision: manifest.revision,
      nativeRelease
    };
  }

  const bundlePayload = buildBundleSignaturePayload(bundle, "rendererBundle");
  if (!verifyEd25519(bundlePayload, bundle.signature, keyId, publicKeys)) {
    return { action: "reject", reason: "invalid-bundle-signature" };
  }

  if (disabledSet.has(bundle.id)) {
    return {
      action: "none",
      reason: "bundle-disabled",
      revision: manifest.revision,
      nativeRelease
    };
  }

  if (failedIds.includes(bundle.id)) {
    return {
      action: "none",
      reason: "previously-failed",
      revision: manifest.revision,
      nativeRelease
    };
  }

  if (activeOtaId === bundle.id || stagedOtaId === bundle.id) {
    return {
      action: "none",
      reason: "already-installed",
      revision: manifest.revision,
      nativeRelease
    };
  }

  // Native runtime compatibility gating
  if (
    bundle.nativeFingerprint &&
    bundle.nativeFingerprint !== currentFingerprint
  ) {
    return {
      action: "incompatible",
      reason: "native-fingerprint-mismatch",
      revision: manifest.revision,
      nativeRelease
    };
  }

  if (
    bundle.minAppVersion &&
    compareSemver(currentAppVersion, bundle.minAppVersion) < 0
  ) {
    return {
      action: "incompatible",
      reason: "min-app-version",
      revision: manifest.revision,
      nativeRelease
    };
  }

  if (
    bundle.maxAppVersion &&
    compareSemver(currentAppVersion, bundle.maxAppVersion) > 0
  ) {
    return {
      action: "incompatible",
      reason: "max-app-version",
      revision: manifest.revision,
      nativeRelease
    };
  }

  if (
    typeof bundle.minNativeBuild === "number" &&
    currentNativeBuild < bundle.minNativeBuild
  ) {
    return {
      action: "incompatible",
      reason: "min-native-build",
      revision: manifest.revision,
      nativeRelease
    };
  }

  if (
    typeof bundle.maxNativeBuild === "number" &&
    currentNativeBuild > bundle.maxNativeBuild
  ) {
    return {
      action: "incompatible",
      reason: "max-native-build",
      revision: manifest.revision,
      nativeRelease
    };
  }

  return {
    action: "update",
    bundle,
    revision: manifest.revision,
    nativeRelease
  };
}
