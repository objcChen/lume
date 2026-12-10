import { afterEach, beforeEach, expect, test } from "vitest";
import crypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DESKTOP_NATIVE_FINGERPRINT,
  OTA_PUBLIC_KEYS,
  buildBundleSignaturePayload,
  buildManifestSignaturePayload,
  canonicalJson,
  compareSemver,
  evaluateDesktopOta,
  parseAndVerifyOtaEnvelope,
  rawPublicKeyToKeyObject,
  resolveOtaDownloadUrl,
  verifyEd25519,
  verifyFileSha256AndSize
} from "../src/utils/ota-verify";

function createTestKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32).toString("base64");
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  return {
    keyId: "test-k1",
    privateKeyPem,
    publicKeys: { "test-k1": rawPub },
    sign: (payloadUtf8: string) =>
      crypto.sign(null, Buffer.from(payloadUtf8, "utf8"), privateKey).toString("base64")
  };
}

function makeSignedEnvelope(
  kp: ReturnType<typeof createTestKeyPair>,
  overrides: {
    revision?: number;
    disabledIds?: string[];
    bundleOverrides?: Record<string, unknown>;
    extraPlatform?: Record<string, unknown>;
  } = {}
) {
  const sha256 = "a1b2c3d4e5f6" + "0".repeat(52);
  const bundle: Record<string, unknown> = {
    id: "desktop-renderer-3.4.16-web.1",
    version: "3.4.16+web.1",
    scope: "desktop",
    path: `/downloads/ota/bundles/lume-ota-desktop-renderer-3.4.16-web.1-${sha256.slice(0, 12)}.zip`,
    size: 4096,
    sha256,
    minNativeBuild: 241,
    maxNativeBuild: null,
    minAppVersion: "3.4.16",
    maxAppVersion: null,
    nativeFingerprint: DESKTOP_NATIVE_FINGERPRINT,
    hermesBytecodeVersion: null,
    mandatory: false,
    notes: "桌面端编辑器与 AI 助手优化",
    rollbackTo: null,
    ...overrides.bundleOverrides
  };
  bundle.signature = kp.sign(
    buildBundleSignaturePayload(bundle as any, "rendererBundle")
  );

  const manifest = {
    channel: "stable",
    revision: overrides.revision ?? 5,
    publishedAt: "2026-12-10T12:00:00Z",
    disabledIds: overrides.disabledIds ?? [],
    platforms: {
      android: { rnBundle: null, editorBundle: null },
      macos: {
        nativeRelease: {
          version: "3.4.16",
          build: 241,
          versionCode: 241,
          path: "/downloads/releases/Lume-241-macOS-arm64.dmg",
          size: 115000000,
          sha256: "f".repeat(64)
        },
        rendererBundle: bundle
      },
      windows: {
        nativeRelease: null,
        rendererBundle: bundle
      },
      ...overrides.extraPlatform
    }
  };

  return {
    schemaVersion: 1,
    keyId: kp.keyId,
    signature: kp.sign(buildManifestSignaturePayload(manifest)),
    manifest
  };
}

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "lume-ota-verify-test-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

test("pinned k1 public key matches expected SPKI DER hex and verifies deploy-infra golden vectors", () => {
  const keyObj = rawPublicKeyToKeyObject(OTA_PUBLIC_KEYS.k1);
  const derHex = keyObj.export({ format: "der", type: "spki" }).toString("hex");
  expect(derHex).toBe(
    "302a300506032b657003210044f4543ae5460ed9c7100215f0aa0591381619f0d4c7defaf4642515b23b9a7f"
  );

  // Cross-check exact k1 golden vectors published by deploy-infra (#17)
  const goldenBundlePayload = [
    "lume-ota-bundle-v1",
    "scope=android",
    "kind=rnBundle",
    "id=android-rn-3.4.16-ota.1",
    "sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "size=123456",
    "minNativeBuild=3148858",
    "maxNativeBuild=",
    "hermesBytecodeVersion=96"
  ].join("\n");
  expect(
    verifyEd25519(
      goldenBundlePayload,
      "iS9e5KbkVBp6XHC/cwkvpoLcmbjpQUw0re4Re0P1G+RwgIZ5F1+5ZocqNHV5nkfCwhKYH/C+a+z1jd4ABqS5AA==",
      "k1"
    )
  ).toBe(true);

  const goldenEnvelope = {
    schemaVersion: 1,
    keyId: "k1",
    signature:
      "Gww4rMjt9vhWzoYYKrJMilGgAhlZYzR5SMGdfbdx3tzx0GiLOAAn8u5GZ9FfbMDyEg3amaZ6ptrxxlcqUwK8BQ==",
    manifest: {
      channel: "stable",
      disabledIds: [],
      platforms: {},
      publishedAt: "2026-12-10T12:00:00Z",
      revision: 1
    }
  };
  const verifiedGolden = parseAndVerifyOtaEnvelope(goldenEnvelope);
  expect(verifiedGolden.manifest.revision).toBe(1);
});

test("canonicalJson sorts keys deterministically and preserves raw UTF-8", () => {
  const out = canonicalJson({ b: 2, a: "中文", c: { z: true, a: [3, null] } });
  expect(out).toBe('{"a":"中文","b":2,"c":{"a":[3,null],"z":true}}');
});

test("verifies valid signed envelope and rejects tampered manifest or signature", () => {
  const kp = createTestKeyPair();
  const envelope = makeSignedEnvelope(kp);

  const parsed = parseAndVerifyOtaEnvelope(envelope, kp.publicKeys);
  expect(parsed.manifest.revision).toBe(5);
  expect(parsed.manifest.platforms.macos?.rendererBundle?.id).toBe(
    "desktop-renderer-3.4.16-web.1"
  );

  // Tamper manifest notes
  const tampered = structuredClone(envelope);
  (tampered.manifest.platforms.macos.rendererBundle as any).notes = "tampered";
  expect(() => parseAndVerifyOtaEnvelope(tampered, kp.publicKeys)).toThrow(
    /signature verification failed/
  );

  // Unknown keyId
  expect(
    verifyEd25519("hello", kp.sign("hello"), "unknown-key", kp.publicKeys)
  ).toBe(false);
});

test("rejects mismatched bundle filename sha256 suffix or external paths", () => {
  const kp = createTestKeyPair();
  const badPathEnv = makeSignedEnvelope(kp, {
    bundleOverrides: {
      path: "/downloads/ota/bundles/lume-ota-desktop-renderer-3.4.16-web.1-ffffffffffff.zip"
    }
  });
  expect(() => parseAndVerifyOtaEnvelope(badPathEnv, kp.publicKeys)).toThrow();

  expect(() =>
    resolveOtaDownloadUrl("https://evil.example/a.zip")
  ).toThrow();
  expect(() =>
    resolveOtaDownloadUrl("/downloads/ota/bundles/../evil.zip")
  ).toThrow();
});

test("verifies file SHA-256 and exact byte length", async () => {
  const data = Buffer.from("lume-renderer-bundle-bytes");
  const filePath = path.join(workDir, "bundle.zip");
  writeFileSync(filePath, data);
  const sha = crypto.createHash("sha256").update(data).digest("hex");

  expect(await verifyFileSha256AndSize(filePath, sha, data.length)).toBe(true);
  expect(await verifyFileSha256AndSize(filePath, sha, data.length + 1)).toBe(
    false
  );
  expect(
    await verifyFileSha256AndSize(filePath, "0".repeat(64), data.length)
  ).toBe(false);
});

test("evaluateDesktopOta enforces anti-replay, compatibility gating, kill-switch, and failedIds", () => {
  const kp = createTestKeyPair();
  const env = parseAndVerifyOtaEnvelope(makeSignedEnvelope(kp), kp.publicKeys);

  // 1. Happy path update
  const ok = evaluateDesktopOta({
    envelope: env,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 241,
    lastSeenRevision: 4,
    activeOtaId: null,
    stagedOtaId: null,
    failedIds: [],
    publicKeys: kp.publicKeys
  });
  expect(ok.action).toBe("update");

  // 2. Anti-replay rejection
  const replay = evaluateDesktopOta({
    envelope: env,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 241,
    lastSeenRevision: 6,
    activeOtaId: null,
    stagedOtaId: null,
    failedIds: [],
    publicKeys: kp.publicKeys
  });
  expect(replay).toEqual({ action: "reject", reason: "replay-revision" });

  // 3. Previously failed ID skipped
  const failed = evaluateDesktopOta({
    envelope: env,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 241,
    lastSeenRevision: 0,
    activeOtaId: null,
    stagedOtaId: null,
    failedIds: ["desktop-renderer-3.4.16-web.1"],
    publicKeys: kp.publicKeys
  });
  expect(failed.action).toBe("none");
  if (failed.action === "none") expect(failed.reason).toBe("previously-failed");

  // 4. Native build too old -> incompatible
  const oldBuild = evaluateDesktopOta({
    envelope: env,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 240,
    lastSeenRevision: 0,
    activeOtaId: null,
    stagedOtaId: null,
    failedIds: [],
    publicKeys: kp.publicKeys
  });
  expect(oldBuild.action).toBe("incompatible");
  if (oldBuild.action === "incompatible") {
    expect(oldBuild.reason).toBe("min-native-build");
  }

  // 5. Native fingerprint mismatch -> incompatible
  const fpMismatch = evaluateDesktopOta({
    envelope: env,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 241,
    currentFingerprint: "electron36-ipc-v0",
    lastSeenRevision: 0,
    activeOtaId: null,
    stagedOtaId: null,
    failedIds: [],
    publicKeys: kp.publicKeys
  });
  expect(fpMismatch.action).toBe("incompatible");

  // 6. Remote kill-switch via disabledIds
  const recallEnv = parseAndVerifyOtaEnvelope(
    makeSignedEnvelope(kp, {
      revision: 6,
      disabledIds: ["desktop-renderer-3.4.16-web.1"]
    }),
    kp.publicKeys
  );
  const recall = evaluateDesktopOta({
    envelope: recallEnv,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 241,
    lastSeenRevision: 5,
    activeOtaId: "desktop-renderer-3.4.16-web.1",
    stagedOtaId: null,
    failedIds: [],
    publicKeys: kp.publicKeys
  });
  expect(recall).toEqual({
    action: "rollback",
    reason: "disabled-by-manifest",
    target: "builtin",
    revision: 6
  });

  // 7. Explicit rollbackTo: "builtin"
  const rbBuiltinEnv = parseAndVerifyOtaEnvelope(
    makeSignedEnvelope(kp, {
      revision: 7,
      bundleOverrides: { rollbackTo: "builtin" }
    }),
    kp.publicKeys
  );
  const rbBuiltin = evaluateDesktopOta({
    envelope: rbBuiltinEnv,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 241,
    lastSeenRevision: 6,
    activeOtaId: "desktop-renderer-3.4.16-web.1",
    stagedOtaId: null,
    failedIds: [],
    publicKeys: kp.publicKeys
  });
  expect(rbBuiltin).toEqual({
    action: "rollback",
    reason: "manifest-rollback-builtin",
    target: "builtin",
    revision: 7
  });

  expect(compareSemver("3.4.17", "3.4.16")).toBe(1);
  expect(compareSemver("3.4.16", "3.4.16")).toBe(0);
  expect(compareSemver("3.4.15", "3.4.16")).toBe(-1);
});

test("accepts and enforces object-shaped platform rollbackTo from buildRollbackManifest", async () => {
  const { buildRollbackManifest } = await import("../../../scripts/build-ota.mjs");
  const kp = createTestKeyPair();
  const baseEnv = makeSignedEnvelope(kp, { revision: 10 });
  const rollbackEnv = buildRollbackManifest(baseEnv, {
    platform: "macos",
    kind: "rendererBundle",
    disableIds: ["desktop-renderer-3.4.16-web.1"],
    rollbackTo: "builtin",
    keyId: kp.keyId,
    privateKeyPem: kp.privateKeyPem
  });

  // Verify the shape emitted by build-ota.mjs (rendererBundle: null, rollbackTo: { rendererBundle: "builtin" })
  expect(rollbackEnv.manifest.platforms.macos.rendererBundle).toBeNull();
  expect(rollbackEnv.manifest.platforms.macos.rollbackTo).toEqual({
    rendererBundle: "builtin"
  });

  const parsed = parseAndVerifyOtaEnvelope(rollbackEnv, kp.publicKeys);
  expect(parsed.manifest.revision).toBe(11);

  // Active non-disabled older OTA still rolls back because platform rollbackTo.rendererBundle === "builtin"
  const rbDecision = evaluateDesktopOta({
    envelope: parsed,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 241,
    lastSeenRevision: 10,
    activeOtaId: "desktop-renderer-3.4.16-web.0",
    stagedOtaId: null,
    failedIds: [],
    publicKeys: kp.publicKeys
  });
  expect(rbDecision).toEqual({
    action: "rollback",
    reason: "manifest-rollback-builtin",
    target: "builtin",
    revision: 11
  });

  // Already on built-in -> noop
  const alreadyBuiltin = evaluateDesktopOta({
    envelope: parsed,
    platform: "darwin",
    currentAppVersion: "3.4.16",
    currentNativeBuild: 241,
    lastSeenRevision: 10,
    activeOtaId: null,
    stagedOtaId: null,
    failedIds: [],
    publicKeys: kp.publicKeys
  });
  expect(alreadyBuiltin.action).toBe("none");
});
