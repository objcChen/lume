import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  buildBundleEntry,
  buildRollbackManifest,
  bundleSigningPayload,
  canonicalJson,
  createDeterministicZip,
  ED25519_SPKI_PREFIX,
  evaluateOtaManifest,
  formatBundleFilename,
  manifestSigningPayload,
  rawPublicKeyFromPrivatePem,
  sha256Buffer,
  signEd25519,
  signManifestEnvelope,
  verifyEd25519,
  zipDirectoryDeterministic
} from "../../scripts/build-ota.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

// Deterministic RFC 8032 test vector #1 seed (32 bytes) for reproducible golden vectors
const GOLDEN_SEED_HEX = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function makeGoldenKeyPair() {
  const der = Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(GOLDEN_SEED_HEX, "hex")]);
  const privKey = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const privPem = privKey.export({ type: "pkcs8", format: "pem" });
  const rawPubB64 = rawPublicKeyFromPrivatePem(privPem);
  return { privPem, rawPubB64 };
}

test("repo ota-keys.json matches expected k1 public key & SPKI DER", () => {
  const keys = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "deploy/site/ota-keys.json"), "utf8")
  );
  assert.equal(keys.k1, "RPRUOuVGDtnHEAIV8KoFkTgWGfDUx9769GQlFbI7mn8=");
  const spkiHex = Buffer.concat([
    ED25519_SPKI_PREFIX,
    Buffer.from(keys.k1, "base64")
  ]).toString("hex");
  assert.equal(
    spkiHex,
    "302a300506032b657003210044f4543ae5460ed9c7100215f0aa0591381619f0d4c7defaf4642515b23b9a7f"
  );
});

test("Node <-> Python golden vector: canonical JSON, 9-line bundle payload, and Ed25519 signatures", async () => {
  const { privPem, rawPubB64 } = makeGoldenKeyPair();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lume-ota-golden-"));
  try {
    const bundleBytes = createDeterministicZip([
      { name: "index.android.bundle", data: Buffer.from("HBC-TEST-BYTES") },
      { name: "drawable-mdpi/logo.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }
    ]);
    const sha256 = sha256Buffer(bundleBytes);
    const filename = formatBundleFilename("android", "rnBundle", "3.4.16-ota.1", sha256);
    const bundlesDir = path.join(tmpDir, "bundles");
    await fsp.mkdir(bundlesDir, { recursive: true });
    await fsp.writeFile(path.join(bundlesDir, filename), bundleBytes);

    const rnBundle = buildBundleEntry({
      scope: "android",
      kind: "rnBundle",
      id: "android-rn-3.4.16-ota.1",
      version: "3.4.16+ota.1",
      filename,
      sha256,
      size: bundleBytes.length,
      minNativeBuild: 3148858,
      maxNativeBuild: null,
      minAppVersion: "3.4.16",
      maxAppVersion: null,
      nativeFingerprint: "rn82-hbc96-v1",
      hermesBytecodeVersion: 96,
      mandatory: false,
      notes: "黄金向量测试：中文注释",
      rollbackTo: null,
      privateKeyPem: privPem
    });

    const manifest = {
      channel: "stable",
      revision: 1,
      publishedAt: "2026-12-10T12:00:00Z",
      disabledIds: [],
      platforms: {
        android: {
          nativeRelease: null,
          rnBundle,
          editorBundle: null
        },
        androidNext: null,
        ios: null,
        macos: null,
        windows: null,
        linux: null
      }
    };
    const envelope = signManifestEnvelope(manifest, { keyId: "k1", privateKeyPem: privPem });

    // Self-check in Node
    assert.equal(verifyEd25519(manifestSigningPayload(manifest), envelope.signature, rawPubB64), true);
    assert.equal(
      verifyEd25519(bundleSigningPayload({ ...rnBundle, kind: "rnBundle" }), rnBundle.signature, rawPubB64),
      true
    );

    // Cross-check in Python (canonical_json, bundle_signing_payload, openssl + cryptography verify, and publish_ota.py CLI)
    const manifestPath = path.join(tmpDir, "latest.json");
    const keysPath = path.join(tmpDir, "keys.json");
    const privPath = path.join(tmpDir, "priv.pem");
    const otaDir = path.join(tmpDir, "ota");
    await fsp.writeFile(manifestPath, JSON.stringify(envelope, null, 2), "utf8");
    await fsp.writeFile(keysPath, JSON.stringify({ k1: rawPubB64 }), "utf8");
    await fsp.writeFile(privPath, privPem, { mode: 0o600 });

    const pyCode = `
import json, sys, zipfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, "deploy/site"))})
import publish_ota

env = json.loads(Path(${JSON.stringify(manifestPath)}).read_text(encoding="utf-8"))
keys = publish_ota.load_public_keys(Path(${JSON.stringify(keysPath)}))
py_canon = publish_ota.canonical_json(env["manifest"])
rn = env["manifest"]["platforms"]["android"]["rnBundle"]
py_bundle_payload = publish_ota.bundle_signing_payload(
    scope=rn["scope"], kind="rnBundle", bundle_id=rn["id"],
    sha256=rn["sha256"], size=rn["size"],
    min_native_build=rn["minNativeBuild"], max_native_build=rn["maxNativeBuild"],
    hermes_bytecode_version=rn["hermesBytecodeVersion"]
).decode("utf-8")

# Verify with openssl backend
publish_ota.validate_envelope(env, keys, backend="openssl")
# Sign in Python (openssl) and compare bit-for-bit with Node signature
py_manifest_sig = publish_ota.sign_ed25519(
    publish_ota.manifest_signing_payload(env["manifest"]),
    Path(${JSON.stringify(privPath)}),
    backend="openssl"
)
py_bundle_sig = publish_ota.sign_ed25519(
    py_bundle_payload.encode("utf-8"),
    Path(${JSON.stringify(privPath)}),
    backend="openssl"
)
# Also verify deterministic zip is readable & CRC-valid in Python zipfile
with zipfile.ZipFile(Path(${JSON.stringify(path.join(bundlesDir, filename))})) as zf:
    assert zf.testzip() is None
    names = zf.namelist()
    assert zf.read("index.android.bundle") == b"HBC-TEST-BYTES"

res = publish_ota.publish_ota(
    Path(${JSON.stringify(otaDir)}),
    Path(${JSON.stringify(manifestPath)}),
    Path(${JSON.stringify(keysPath)}),
    Path(${JSON.stringify(bundlesDir)}),
    backend="openssl"
)
print(json.dumps({
    "pyCanon": py_canon,
    "pyBundlePayload": py_bundle_payload,
    "pyManifestSig": py_manifest_sig,
    "pyBundleSig": py_bundle_sig,
    "zipNames": names,
    "publishStatus": res["status"]
}, ensure_ascii=False))
`;
    const pyOut = JSON.parse(execFileSync("python3", ["-c", pyCode], { encoding: "utf8" }));
    assert.equal(pyOut.pyCanon, canonicalJson(manifest));
    assert.equal(
      pyOut.pyBundlePayload,
      bundleSigningPayload({ ...rnBundle, kind: "rnBundle" }).toString("utf8")
    );
    assert.equal(pyOut.pyManifestSig, envelope.signature);
    assert.equal(pyOut.pyBundleSig, rnBundle.signature);
    assert.deepEqual(pyOut.zipNames, ["drawable-mdpi/logo.png", "index.android.bundle"]);
    assert.equal(pyOut.publishStatus, "published");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("deterministic zip produces identical bytes across runs and respects slim editor exclusions", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lume-ota-zip-"));
  try {
    await fsp.mkdir(path.join(tmpDir, "fonts"), { recursive: true });
    await fsp.mkdir(path.join(tmpDir, "static/media"), { recursive: true });
    await fsp.mkdir(path.join(tmpDir, "static/js"), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, "index.html"), "<html>ok</html>");
    await fsp.writeFile(path.join(tmpDir, "fonts/Inter-Regular.ttf"), "font-data");
    await fsp.writeFile(path.join(tmpDir, "static/media/KaTeX.ttf"), "katex-font");
    await fsp.writeFile(path.join(tmpDir, "static/js/main.js"), "console.log('hi');");
    await fsp.writeFile(path.join(tmpDir, "static/js/main.js.map"), "sourcemap");
    await fsp.writeFile(path.join(tmpDir, "static/js/main.js.LICENSE.txt"), "license");
    await fsp.writeFile(path.join(tmpDir, "robots.txt"), "User-agent: *");

    const opts = {
      excludePrefixes: ["fonts/", "static/media/"],
      excludeExtensions: [".map", ".LICENSE.txt"],
      excludeExact: ["asset-manifest.json", "robots.txt"]
    };
    const z1 = await zipDirectoryDeterministic(tmpDir, opts);
    const z2 = await zipDirectoryDeterministic(tmpDir, opts);
    assert.equal(sha256Buffer(z1), sha256Buffer(z2));

    const zipPath = path.join(tmpDir, "out.zip");
    await fsp.writeFile(zipPath, z1);
    const names = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          `import json, zipfile; z=zipfile.ZipFile(${JSON.stringify(zipPath)}); assert z.testzip() is None; print(json.dumps(z.namelist()))`
        ],
        { encoding: "utf8" }
      )
    );
    assert.deepEqual(names, ["index.html", "static/js/main.js"]);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("evaluateOtaManifest enforces gating, androidNext fallback, anti-replay, and rollback", () => {
  const { privPem, rawPubB64 } = makeGoldenKeyPair();
  const publicKeys = { k1: rawPubB64 };

  const zipBytes = createDeterministicZip([{ name: "index.html", data: Buffer.from("v1") }]);
  const sha = sha256Buffer(zipBytes);
  const rnFilename = formatBundleFilename("android", "rnBundle", "3.4.16-ota.1", sha);
  const rnBundle = buildBundleEntry({
    scope: "android",
    kind: "rnBundle",
    id: "android-rn-3.4.16-ota.1",
    version: "3.4.16+ota.1",
    filename: rnFilename,
    sha256: sha,
    size: zipBytes.length,
    minNativeBuild: 3148858,
    maxNativeBuild: 3148900,
    minAppVersion: "3.4.16",
    maxAppVersion: "3.4.99",
    nativeFingerprint: "rn82-hbc96-v1",
    hermesBytecodeVersion: 96,
    mandatory: false,
    notes: "test",
    rollbackTo: null,
    privateKeyPem: privPem
  });

  const env1 = signManifestEnvelope(
    {
      channel: "stable",
      revision: 5,
      publishedAt: "2026-12-10T12:00:00Z",
      disabledIds: [],
      platforms: {
        android: { rnBundle },
        androidNext: null
      }
    },
    { keyId: "k1", privateKeyPem: privPem }
  );

  // Eligible androidNext client falls back to platforms.android
  const ok = evaluateOtaManifest(env1, {
    platform: "androidNext",
    kind: "rnBundle",
    nativeBuild: 3148858,
    appVersion: "3.4.16",
    nativeFingerprint: "rn82-hbc96-v1",
    hermesBytecodeVersion: 96,
    lastSeenRevision: 4,
    publicKeys
  });
  assert.equal(ok.action, "update");
  assert.equal(ok.bundle.id, "android-rn-3.4.16-ota.1");

  // Incompatible nativeBuild, HBC version, fingerprint, or appVersion -> none
  for (const overrides of [
    { nativeBuild: 3148857 },
    { nativeBuild: 3148901 },
    { hermesBytecodeVersion: 95 },
    { nativeFingerprint: "rn83-hbc97-v1" },
    { appVersion: "3.4.15" },
    { appVersion: "3.5.0" }
  ]) {
    const res = evaluateOtaManifest(env1, {
      platform: "android",
      kind: "rnBundle",
      nativeBuild: 3148858,
      appVersion: "3.4.16",
      nativeFingerprint: "rn82-hbc96-v1",
      hermesBytecodeVersion: 96,
      publicKeys,
      ...overrides
    });
    assert.equal(res.action, "none");
    assert.equal(res.reason, "incompatible-native-runtime");
  }

  // Anti-replay rejects older revision
  assert.throws(
    () =>
      evaluateOtaManifest(env1, {
        platform: "android",
        kind: "rnBundle",
        nativeBuild: 3148858,
        appVersion: "3.4.16",
        hermesBytecodeVersion: 96,
        lastSeenRevision: 6,
        publicKeys
      }),
    /stale manifest revision/
  );

  // Rollback to builtin recalls active bundle
  const rbEnv = buildRollbackManifest(env1, {
    disableIds: ["android-rn-3.4.16-ota.1"],
    platform: "android",
    kind: "rnBundle",
    rollbackTo: "builtin",
    keyId: "k1",
    privateKeyPem: privPem
  });
  assert.equal(rbEnv.manifest.revision, 6);
  const rbRes = evaluateOtaManifest(rbEnv, {
    platform: "android",
    kind: "rnBundle",
    nativeBuild: 3148858,
    appVersion: "3.4.16",
    nativeFingerprint: "rn82-hbc96-v1",
    hermesBytecodeVersion: 96,
    activeBundleId: "android-rn-3.4.16-ota.1",
    lastSeenRevision: 5,
    publicKeys
  });
  assert.equal(rbRes.action, "rollback-builtin");
});

test("qqg.nginx.conf routes OTA manifests (no-store) and bundles (immutable) before 404 fallback", () => {
  const conf = fs.readFileSync(path.join(REPO_ROOT, "deploy/server/qqg.nginx.conf"), "utf8");
  const idxLatest = conf.indexOf("location = /downloads/ota/latest.json");
  const idxChannel = conf.indexOf("location ~ ^/downloads/ota/(stable|canary)/latest\\.json$");
  const idxBundles = conf.indexOf('location ~ "^/downloads/ota/bundles/');
  const idxFallback = conf.indexOf("location /downloads/ { return 404; }");

  assert.ok(idxLatest > 0, "Missing /downloads/ota/latest.json location");
  assert.ok(idxChannel > idxLatest, "Missing channel latest.json location");
  assert.ok(idxBundles > idxChannel, "Missing /downloads/ota/bundles/ location");
  assert.ok(idxFallback > idxBundles, "OTA locations must precede location /downloads/ { return 404; }");

  const manifestBlock = conf.slice(idxLatest, idxBundles);
  assert.match(manifestBlock, /Cache-Control "no-cache, no-store, must-revalidate" always;/);
  assert.match(manifestBlock, /alias \/var\/www\/lume\/ota\/channels\/stable\/current\/latest\.json;/);
  assert.match(manifestBlock, /alias \/var\/www\/lume\/ota\/channels\/\$1\/current\/latest\.json;/);

  const bundleBlock = conf.slice(idxBundles, idxFallback);
  assert.match(bundleBlock, /Cache-Control "public, max-age=31536000, immutable";/);
  assert.match(bundleBlock, /alias \/var\/www\/lume\/ota\/bundles\/\$1;/);
  assert.match(bundleBlock, /sendfile on;/);
});

test("service-worker-prefix.js bypasses /downloads/ota/ manifests and bundles", () => {
  const swSource = fs.readFileSync(
    path.join(REPO_ROOT, "deploy/site/service-worker-prefix.js"),
    "utf8"
  );
  let fetchHandler = null;
  const fetched = [];
  const sandbox = {
    URL,
    fetch: (req) => {
      fetched.push(req.url);
      return Promise.resolve({ ok: true });
    },
    self: {
      location: { origin: "https://lume.objchen.cn" },
      addEventListener(name, cb) {
        if (name === "fetch") fetchHandler = cb;
      }
    }
  };
  vm.runInNewContext(swSource, sandbox);
  assert.equal(typeof fetchHandler, "function");

  for (const p of [
    "/downloads/ota/latest.json",
    "/downloads/ota/stable/latest.json",
    "/downloads/ota/canary/latest.json",
    "/downloads/ota/bundles/lume-ota-mobile-editor-3.4.16-ed.1-0123456789ab.zip"
  ]) {
    let stopped = false;
    let responded = false;
    fetchHandler({
      request: { url: `https://lume.objchen.cn${p}` },
      stopImmediatePropagation() {
        stopped = true;
      },
      respondWith() {
        responded = true;
      }
    });
    assert.equal(stopped, true, `Expected SW bypass for ${p}`);
    assert.equal(responded, true, `Expected direct fetch respondWith for ${p}`);
  }
  assert.equal(fetched.length, 4);
});
