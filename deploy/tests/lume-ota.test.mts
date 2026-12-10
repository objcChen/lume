import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { test } from "node:test";
import {
  buildBundleSignaturePayload,
  buildManifestSignaturePayload,
  canonicalJson,
  compareSemver,
  LUME_OTA_PUBLIC_KEYS,
  parseOtaEnvelope,
  planOtaActions,
  shouldAutoCheckOta,
  canAutoApplyStagedRnOta,
  type LumeOtaStatus,
  type OtaBundleEntry,
  type OtaEnvelope,
  type TrackStatus
} from "../../apps/mobile/app/utils/lume-ota.ts";
import { readLumeRelease } from "../../apps/mobile/app/utils/lume-release.ts";

function makeTrack(overrides: Partial<TrackStatus> = {}): TrackStatus {
  return {
    activeSlot: null,
    activeBundleId: null,
    activeVersion: null,
    activeDir: null,
    activeIndexUri: null,
    readAccessDir: null,
    stagedSlot: null,
    stagedBundleId: null,
    stagedVersion: null,
    previousSlot: null,
    status: "embedded",
    bootAttempts: 0,
    failedBundleIds: [],
    lastRollbackReason: null,
    ...overrides
  };
}

function makeDevice(overrides: Partial<LumeOtaStatus> = {}): LumeOtaStatus {
  return {
    platform: "android",
    appVersion: "3.4.16",
    versionCode: 3148858,
    baseBuild: 3130,
    runtimeFingerprint: "rn82-hbc96-v1",
    hermesBytecodeVersion: 96,
    rootDir: "/data/user/0/cn.objchen.lume.android/files/lume-ota",
    lastSeenRevision: 5,
    rn: makeTrack(),
    editor: makeTrack(),
    ...overrides
  };
}

const RN_SHA = "a1b2c3d4e5f6" + "0".repeat(52);
const ED_SHA = "112233445566" + "f".repeat(52);
const IOS_RN_SHA = "9f8e7d6c5b4a" + "1".repeat(52);
const DUMMY_SIG = Buffer.alloc(64, 7).toString("base64");

function makeRnBundle(overrides: Partial<OtaBundleEntry> = {}): OtaBundleEntry {
  return {
    id: "android-rn-3.4.16-ota.2",
    version: "3.4.16+ota.2",
    scope: "android",
    path: `/downloads/ota/bundles/lume-ota-android-rn-3.4.16-ota.2-${RN_SHA.slice(0, 12)}.zip`,
    size: 5242880,
    sha256: RN_SHA,
    signature: DUMMY_SIG,
    minNativeBuild: 3148858,
    maxNativeBuild: null,
    minAppVersion: "3.4.16",
    maxAppVersion: null,
    nativeFingerprint: "rn82-hbc96-v1",
    hermesBytecodeVersion: 96,
    excludedPaths: [],
    mandatory: false,
    notes: "修复笔记列表同步刷新",
    rollbackTo: null,
    ...overrides
  };
}

function makeEditorBundle(
  overrides: Partial<OtaBundleEntry> = {}
): OtaBundleEntry {
  return {
    id: "mobile-editor-3.4.16-ed.1",
    version: "3.4.16+ed.1",
    scope: "mobile",
    path: `/downloads/ota/bundles/lume-ota-mobile-editor-3.4.16-ed.1-${ED_SHA.slice(0, 12)}.zip`,
    size: 2516582,
    sha256: ED_SHA,
    signature: DUMMY_SIG,
    minNativeBuild: 3148858,
    maxNativeBuild: null,
    minAppVersion: "3.4.16",
    maxAppVersion: null,
    nativeFingerprint: null,
    hermesBytecodeVersion: null,
    excludedPaths: ["fonts/", "static/media/"],
    mandatory: false,
    notes: "优化编辑器工具栏与表格交互",
    rollbackTo: null,
    ...overrides
  };
}

function makeEnvelope(overrides: {
  revision?: number;
  disabledIds?: string[];
  android?: Record<string, unknown>;
  androidNext?: Record<string, unknown> | null;
  ios?: Record<string, unknown>;
} = {}): OtaEnvelope {
  return parseOtaEnvelope({
    schemaVersion: 1,
    keyId: "k1",
    signature: DUMMY_SIG,
    manifest: {
      channel: "stable",
      revision: overrides.revision ?? 12,
      publishedAt: "2026-12-10T12:00:00Z",
      disabledIds: overrides.disabledIds ?? [],
      platforms: {
        android: overrides.android ?? {
          nativeRelease: null,
          rnBundle: makeRnBundle(),
          editorBundle: makeEditorBundle()
        },
        ...(overrides.androidNext !== undefined
          ? { androidNext: overrides.androidNext }
          : {}),
        ios: overrides.ios ?? {
          nativeRelease: null,
          rnBundle: makeRnBundle({
            id: "ios-rn-3.4.16-ota.2",
            scope: "ios",
            path: `/downloads/ota/bundles/lume-ota-ios-rn-3.4.16-ota.2-${IOS_RN_SHA.slice(0, 12)}.zip`,
            sha256: IOS_RN_SHA,
            minNativeBuild: 2211
          }),
          editorBundle: makeEditorBundle({ minNativeBuild: 2211 })
        }
      }
    }
  });
}

test("canonicalJson sorts keys deterministically and preserves raw UTF-8", () => {
  const result = canonicalJson({
    z: 1,
    a: { d: "中文说明", b: [true, null, -0] },
    skip: undefined
  });
  assert.equal(result, '{"a":{"b":[true,null,0],"d":"中文说明"},"z":1}');
  assert.throws(() => canonicalJson({ x: Number.NaN }));
  assert.throws(() => canonicalJson({ x: Number.POSITIVE_INFINITY }));
});

test("manifest and bundle signature payloads match v1 contract and verify with Ed25519", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const envelope = makeEnvelope();
  const manifestPayload = buildManifestSignaturePayload(envelope.manifest);
  assert.ok(manifestPayload.startsWith("lume-ota-manifest-v1\n{"));

  const sig = sign(null, Buffer.from(manifestPayload, "utf8"), privateKey);
  assert.equal(
    verify(null, Buffer.from(manifestPayload, "utf8"), publicKey, sig),
    true
  );

  const bundlePayload = buildBundleSignaturePayload(
    "rnBundle",
    makeRnBundle()
  );
  assert.equal(
    bundlePayload,
    [
      "lume-ota-bundle-v1",
      "scope=android",
      "kind=rnBundle",
      "id=android-rn-3.4.16-ota.2",
      `sha256=${RN_SHA}`,
      "size=5242880",
      "minNativeBuild=3148858",
      "maxNativeBuild=",
      "hermesBytecodeVersion=96"
    ].join("\n")
  );
  assert.equal(bundlePayload.endsWith("\n"), false);

  // Embedded k1 public key is a valid 32-byte Ed25519 key & verifies real k1 golden vectors
  const rawPub = Buffer.from(LUME_OTA_PUBLIC_KEYS.k1, "base64");
  assert.equal(rawPub.length, 32);
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const parsedKey = createPublicKey({
    key: Buffer.concat([spkiPrefix, rawPub]),
    format: "der",
    type: "spki"
  });
  assert.equal(parsedKey.asymmetricKeyType, "ed25519");

  const goldenBundlePayload = buildBundleSignaturePayload("rnBundle", {
    scope: "android",
    id: "android-rn-3.4.16-ota.1",
    sha256: "a".repeat(64),
    size: 123456,
    minNativeBuild: 3148858,
    maxNativeBuild: null,
    hermesBytecodeVersion: 96
  });
  const goldenBundleSig = Buffer.from(
    "iS9e5KbkVBp6XHC/cwkvpoLcmbjpQUw0re4Re0P1G+RwgIZ5F1+5ZocqNHV5nkfCwhKYH/C+a+z1jd4ABqS5AA==",
    "base64"
  );
  assert.equal(
    verify(null, Buffer.from(goldenBundlePayload, "utf8"), parsedKey, goldenBundleSig),
    true
  );

  const goldenManifestPayload = buildManifestSignaturePayload({
    channel: "stable",
    revision: 1,
    publishedAt: "2026-12-10T12:00:00Z",
    disabledIds: [],
    platforms: {}
  });
  const goldenManifestSig = Buffer.from(
    "Gww4rMjt9vhWzoYYKrJMilGgAhlZYzR5SMGdfbdx3tzx0GiLOAAn8u5GZ9FfbMDyEg3amaZ6ptrxxlcqUwK8BQ==",
    "base64"
  );
  assert.equal(
    verify(null, Buffer.from(goldenManifestPayload, "utf8"), parsedKey, goldenManifestSig),
    true
  );
});

test("rejects malformed envelopes and unsafe bundle paths", () => {
  assert.throws(() => parseOtaEnvelope(null));
  assert.throws(() => parseOtaEnvelope({ schemaVersion: 2 }));

  const badBundles = [
    { sha256: "1234" },
    { size: 0 },
    {
      path: `https://evil.example/downloads/ota/bundles/lume-ota-android-rn-a-${RN_SHA.slice(0, 12)}.zip`
    },
    {
      path: `/downloads/ota/bundles/lume-ota-android-rn-a-${RN_SHA.slice(0, 12)}.zip?x=1`
    },
    {
      path: "/downloads/ota/bundles/lume-ota-android-rn-a-000000000000.zip"
    },
    {
      path: `/downloads/ota/bundles/lume-ota-ios-rn-a-${RN_SHA.slice(0, 12)}.zip`
    },
    { minNativeBuild: 5000, maxNativeBuild: 4000 },
    { minAppVersion: "3.5.0", maxAppVersion: "3.4.0" },
    { rollbackTo: "../bad" }
  ];

  for (const patch of badBundles) {
    const env = makeEnvelope({
      android: {
        nativeRelease: null,
        rnBundle: makeRnBundle(patch as Partial<OtaBundleEntry>),
        editorBundle: null
      }
    });
    assert.throws(() => planOtaActions(env, "android", makeDevice()));
  }
});

test("supports independent rnBundle and editorBundle updates and androidNext fallback", () => {
  // Editor-only update when RN is already active
  const env = makeEnvelope();
  const device = makeDevice({
    rn: makeTrack({
      activeBundleId: "android-rn-3.4.16-ota.2",
      activeVersion: "3.4.16+ota.2",
      status: "verified"
    })
  });
  const plan = planOtaActions(env, "androidNext", device);
  assert.equal(plan.rn.type, "noop");
  assert.equal(plan.editor.type, "install");
  if (plan.editor.type === "install") {
    assert.equal(plan.editor.bundle.id, "mobile-editor-3.4.16-ed.1");
  }

  // RN runtimeFingerprint mismatch blocks RN while still allowing editor OTA
  const mismatchedDevice = makeDevice({
    runtimeFingerprint: "rn83-hbc97-v1"
  });
  const plan2 = planOtaActions(env, "android", mismatchedDevice);
  assert.deepEqual(plan2.rn, {
    type: "noop",
    reason: "runtime-fingerprint-mismatch"
  });
  assert.equal(plan2.editor.type, "install");
});

test("enforces minNativeBuild, maxNativeBuild, semver, HBC version, and anti-replay revision", () => {
  const env = makeEnvelope({ revision: 4 });
  assert.throws(
    () => planOtaActions(env, "android", makeDevice({ lastSeenRevision: 5 })),
    /Stale OTA manifest revision/
  );

  const envBounded = makeEnvelope({
    revision: 6,
    android: {
      nativeRelease: null,
      rnBundle: makeRnBundle({
        minNativeBuild: 3148858,
        maxNativeBuild: 3148860,
        minAppVersion: "3.4.16",
        maxAppVersion: "3.4.20",
        hermesBytecodeVersion: 96
      }),
      editorBundle: null
    }
  });

  assert.equal(
    planOtaActions(envBounded, "android", makeDevice({ versionCode: 3148857 }))
      .rn.type,
    "noop"
  );
  assert.equal(
    planOtaActions(envBounded, "android", makeDevice({ versionCode: 3148861 }))
      .rn.type,
    "noop"
  );
  assert.equal(
    planOtaActions(envBounded, "android", makeDevice({ appVersion: "3.4.15" }))
      .rn.type,
    "noop"
  );
  assert.equal(
    planOtaActions(
      envBounded,
      "android",
      makeDevice({ hermesBytecodeVersion: 95 })
    ).rn.type,
    "noop"
  );
  assert.equal(
    planOtaActions(envBounded, "android", makeDevice({ versionCode: 3148860 }))
      .rn.type,
    "install"
  );
  assert.equal(compareSemver("3.4.16", "3.4.16"), 0);
  assert.equal(compareSemver("3.4.17", "3.4.16"), 1);
  assert.equal(compareSemver("3.4.15", "3.4.16"), -1);
});

test("handles kill-switch disabledIds, rollbackTo builtin, and failedBundleIds loop prevention", () => {
  // 1. Active RN bundle is disabled & replacement bundle is published
  const envRecallWithReplacement = makeEnvelope({
    revision: 13,
    disabledIds: ["android-rn-3.4.16-ota.1"]
  });
  const recallPlan = planOtaActions(
    envRecallWithReplacement,
    "android",
    makeDevice({
      rn: makeTrack({
        activeBundleId: "android-rn-3.4.16-ota.1",
        status: "verified"
      })
    })
  );
  assert.equal(recallPlan.rn.type, "rollback");
  if (recallPlan.rn.type === "rollback") {
    assert.equal(recallPlan.rn.reason, "disabled-by-manifest");
    assert.equal(recallPlan.rn.replaceWith?.id, "android-rn-3.4.16-ota.2");
  }

  // 2. rollbackTo: "builtin" on bundle OR platform-level rollbackTo map with bundle: null forces revert back to embedded
  const envBuiltin = makeEnvelope({
    revision: 14,
    android: {
      nativeRelease: null,
      rnBundle: makeRnBundle({ rollbackTo: "builtin" }),
      editorBundle: makeEditorBundle({ rollbackTo: "builtin" })
    }
  });
  const builtinPlan = planOtaActions(
    envBuiltin,
    "android",
    makeDevice({
      rn: makeTrack({ activeBundleId: "android-rn-3.4.16-ota.2" }),
      editor: makeTrack({ activeBundleId: "mobile-editor-3.4.16-ed.1" })
    })
  );
  assert.deepEqual(builtinPlan.rn, {
    type: "rollback",
    track: "rn",
    reason: "rollback-to-builtin"
  });
  assert.deepEqual(builtinPlan.editor, {
    type: "rollback",
    track: "editor",
    reason: "rollback-to-builtin"
  });

  // 2b. Real rollback manifest shape emitted by build-ota.mjs / publish_ota.py:
  // rnBundle: null + platforms.android.rollbackTo: { rnBundle: "builtin", editorBundle: "builtin" }
  const envPlatformRollback = makeEnvelope({
    revision: 15,
    android: {
      nativeRelease: null,
      rnBundle: null,
      editorBundle: null,
      rollbackTo: { rnBundle: "builtin", editorBundle: "builtin" }
    }
  });
  const platformRollbackPlan = planOtaActions(
    envPlatformRollback,
    "android",
    makeDevice({
      rn: makeTrack({ activeBundleId: "android-rn-3.4.16-ota.2" }),
      editor: makeTrack({ activeBundleId: "mobile-editor-3.4.16-ed.1" })
    })
  );
  assert.deepEqual(platformRollbackPlan.rn, {
    type: "rollback",
    track: "rn",
    reason: "rollback-to-builtin"
  });
  assert.deepEqual(platformRollbackPlan.editor, {
    type: "rollback",
    track: "editor",
    reason: "rollback-to-builtin"
  });

  // Invalid platform rollbackTo rejected
  assert.throws(() =>
    planOtaActions(
      makeEnvelope({
        revision: 15,
        android: {
          nativeRelease: null,
          rnBundle: null,
          editorBundle: null,
          rollbackTo: { rnBundle: "../invalid" }
        }
      }),
      "android",
      makeDevice()
    )
  );

  // Coerced numeric string versionCode works, invalid versionCode rejected
  const stringVersionPlan = planOtaActions(
    makeEnvelope({ revision: 15 }),
    "android",
    makeDevice({ versionCode: "3148858" as unknown as number })
  );
  assert.equal(stringVersionPlan.rn.type, "install");
  const badVersionPlan = planOtaActions(
    makeEnvelope({ revision: 15 }),
    "android",
    makeDevice({ versionCode: Number.NaN })
  );
  assert.deepEqual(badVersionPlan.rn, {
    type: "noop",
    reason: "invalid-native-build"
  });

  // 3. failedBundleIds prevents re-downloading a crashed OTA in a loop
  const failedPlan = planOtaActions(
    makeEnvelope({ revision: 15 }),
    "android",
    makeDevice({
      rn: makeTrack({ failedBundleIds: ["android-rn-3.4.16-ota.2"] }),
      editor: makeTrack({ failedBundleIds: ["mobile-editor-3.4.16-ed.1"] })
    })
  );
  assert.deepEqual(failedPlan.rn, {
    type: "noop",
    reason: "bundle-previously-failed"
  });
  assert.deepEqual(failedPlan.editor, {
    type: "noop",
    reason: "bundle-previously-failed"
  });
});

test("enforces coordinated requiresRnId and native-first release precedence", () => {
  const envCoordinated = makeEnvelope({
    revision: 16,
    android: {
      nativeRelease: null,
      rnBundle: null,
      editorBundle: makeEditorBundle({
        requiresRnId: "android-rn-3.4.16-ota.9"
      })
    }
  });
  const blocked = planOtaActions(envCoordinated, "android", makeDevice());
  assert.deepEqual(blocked.editor, {
    type: "noop",
    reason: "missing-required-rn-bundle"
  });

  const allowed = planOtaActions(
    envCoordinated,
    "android",
    makeDevice({
      rn: makeTrack({ activeBundleId: "android-rn-3.4.16-ota.9" })
    })
  );
  assert.equal(allowed.editor.type, "install");

  // Verify native release precedence still works via readLumeRelease
  const nativeManifest = {
    android: {
      version: "3.4.17",
      build: 3131,
      versionCode: 3148859,
      path: "/downloads/releases/Lume-3131-arm64.apk",
      size: 70000000,
      sha256: "a".repeat(64)
    }
  };
  assert.equal(
    readLumeRelease(nativeManifest, "android", "3148858")?.build,
    3131
  );
  assert.equal(readLumeRelease(nativeManifest, "android", "3148859"), undefined);
});

test("auto-check debounce and staged RN auto-apply gating for cold/warm starts", () => {
  assert.equal(shouldAutoCheckOta(1000, 0), true);
  assert.equal(shouldAutoCheckOta(4000, 1000, 5000), false);
  assert.equal(shouldAutoCheckOta(6000, 1000, 5000), true);

  assert.equal(
    canAutoApplyStagedRnOta({
      stagedBundleId: "android-rn-3.4.16-ota.5",
      appLocked: false,
      currentlyEditing: false,
      hasPendingNative: false,
      alreadyAttemptedIds: new Set()
    }),
    true
  );
  assert.equal(
    canAutoApplyStagedRnOta({
      stagedBundleId: null,
      appLocked: false,
      currentlyEditing: false,
      hasPendingNative: false,
      alreadyAttemptedIds: new Set()
    }),
    false
  );
  assert.equal(
    canAutoApplyStagedRnOta({
      stagedBundleId: "android-rn-3.4.16-ota.5",
      appLocked: true,
      currentlyEditing: false,
      hasPendingNative: false,
      alreadyAttemptedIds: new Set()
    }),
    false
  );
  assert.equal(
    canAutoApplyStagedRnOta({
      stagedBundleId: "android-rn-3.4.16-ota.5",
      appLocked: false,
      currentlyEditing: true,
      hasPendingNative: false,
      alreadyAttemptedIds: new Set()
    }),
    false
  );
  assert.equal(
    canAutoApplyStagedRnOta({
      stagedBundleId: "android-rn-3.4.16-ota.5",
      appLocked: false,
      currentlyEditing: false,
      hasPendingNative: true,
      alreadyAttemptedIds: new Set()
    }),
    false
  );
  assert.equal(
    canAutoApplyStagedRnOta({
      stagedBundleId: "android-rn-3.4.16-ota.5",
      appLocked: false,
      currentlyEditing: false,
      hasPendingNative: false,
      alreadyAttemptedIds: new Set(["android-rn-3.4.16-ota.5"])
    }),
    false
  );
});
