#!/usr/bin/env node
/**
 * Build, package, sign, and optionally deploy Lume OTA bundles and manifests.
 * Zero external dependencies — runs on Node 20+.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

export const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
export const ALLOWED_CHANNELS = new Set(["stable", "canary"]);
export const ALLOWED_PLATFORMS = new Set([
  "android",
  "androidNext",
  "ios",
  "macos",
  "windows",
  "linux"
]);
export const MOBILE_PLATFORMS = new Set(["android", "androidNext", "ios"]);
export const DESKTOP_PLATFORMS = new Set(["macos", "windows", "linux"]);
export const KIND_TO_SHORT = {
  rnBundle: "rn",
  editorBundle: "editor",
  rendererBundle: "renderer"
};

export const BUNDLE_ID_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,95}$/;
export const BUNDLE_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[+-][0-9A-Za-z._-]+)?$/;
export const SEMVER_RE = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const BUNDLE_FILENAME_RE =
  /^lume-ota-(android|ios|mobile|macos|windows|linux|desktop)-(rn|editor|renderer)-([0-9A-Za-z._-]{1,64})-([0-9a-f]{12})\.zip$/;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * Deterministic JSON serialization matching Python's
 * `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
 * Rejects floating-point numbers, NaN, and Infinity.
 */
export function canonicalJson(value, fieldPath = "manifest") {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "string") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Non-integer or unsafe number not allowed at ${fieldPath}: ${value}`);
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return (
      "[" +
      value.map((item, idx) => canonicalJson(item, `${fieldPath}[${idx}]`)).join(",") +
      "]"
    );
  }
  if (t === "object") {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(JSON.stringify(key) + ":" + canonicalJson(item, `${fieldPath}.${key}`));
    }
    return "{" + parts.join(",") + "}";
  }
  throw new Error(`Unsupported value type at ${fieldPath}: ${t}`);
}

export function manifestSigningPayload(manifest) {
  return Buffer.from("lume-ota-manifest-v1\n" + canonicalJson(manifest), "utf8");
}

export function bundleSigningPayload({
  scope,
  kind,
  id,
  sha256,
  size,
  minNativeBuild = null,
  maxNativeBuild = null,
  hermesBytecodeVersion = null
}) {
  if (!scope || !kind || !id || !sha256 || !Number.isSafeInteger(size) || size < 1) {
    throw new Error(
      `Invalid bundleSigningPayload arguments: scope=${scope} kind=${kind} id=${id} size=${size}`
    );
  }
  const lines = [
    "lume-ota-bundle-v1",
    `scope=${scope}`,
    `kind=${kind}`,
    `id=${id}`,
    `sha256=${sha256}`,
    `size=${size}`,
    `minNativeBuild=${minNativeBuild ?? ""}`,
    `maxNativeBuild=${maxNativeBuild ?? ""}`,
    `hermesBytecodeVersion=${hermesBytecodeVersion ?? ""}`
  ];
  return Buffer.from(lines.join("\n"), "utf8");
}

export function signEd25519(payload, privateKeyPem) {
  const key = crypto.createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected Ed25519 private key, got ${key.asymmetricKeyType}`);
  }
  return crypto.sign(null, Buffer.from(payload), key).toString("base64");
}

export function verifyEd25519(payload, signatureB64, rawPubkeyB64) {
  if (typeof signatureB64 !== "string" || typeof rawPubkeyB64 !== "string") return false;
  const sig = Buffer.from(signatureB64, "base64");
  const rawPub = Buffer.from(rawPubkeyB64, "base64");
  if (sig.length !== 64 || rawPub.length !== 32) return false;
  // Reject non-canonical base64 padding/characters
  if (sig.toString("base64") !== signatureB64 || rawPub.toString("base64") !== rawPubkeyB64) {
    return false;
  }
  const spki = Buffer.concat([ED25519_SPKI_PREFIX, rawPub]);
  const pubKey = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  return crypto.verify(null, Buffer.from(payload), pubKey, sig);
}

export function rawPublicKeyFromPrivatePem(privateKeyPem) {
  const pub = crypto.createPublicKey(privateKeyPem);
  const der = pub.export({ type: "spki", format: "der" });
  if (der.length !== 44 || !der.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error("Unexpected Ed25519 SPKI DER structure");
  }
  return der.subarray(12).toString("base64");
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

// Standard IEEE 802.3 CRC-32 table (works on Node 20 without zlib.crc32 which landed in 22.2)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Create a deterministic ZIP archive (sorted POSIX entries, fixed 1980-01-01 00:00:00 DOS mtime,
 * UTF-8 filename flag 0x0800, deflate level 9 or store if smaller).
 * entries: Array<{ name: string, data: Buffer }>
 */
export function createDeterministicZip(entries) {
  const normalized = entries
    .map(({ name, data }) => {
      const posix = name.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!posix || posix.includes("..") || posix.endsWith("/")) {
        throw new Error(`Invalid zip entry name: ${name}`);
      }
      return { name: posix, data: Buffer.isBuffer(data) ? data : Buffer.from(data) };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const seen = new Set();
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  // Fixed DOS time=0x0000 (00:00:00), date=0x0021 (1980-01-01)
  const DOS_TIME = 0x0000;
  const DOS_DATE = 0x0021;
  const UTF8_FLAG = 0x0800;

  for (const entry of normalized) {
    if (seen.has(entry.name)) {
      throw new Error(`Duplicate zip entry: ${entry.name}`);
    }
    seen.add(entry.name);

    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = entry.data;
    const checksum = crc32(raw);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DOS_TIME, 10);
    localHeader.writeUInt16LE(DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localChunks.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix, version 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DOS_TIME, 12);
    centralHeader.writeUInt16LE(DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs (-rw-r--r--)
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

export async function collectDirectoryEntries(
  rootDir,
  {
    excludePrefixes = [],
    excludeExtensions = [],
    excludeExact = [],
    includeOnlyTopLevel = null
  } = {}
) {
  const entries = [];
  const exactSet = new Set(excludeExact);

  async function walk(currentDir, relBase) {
    const dirEntries = await fsp.readdir(currentDir, { withFileTypes: true });
    dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirEntries) {
      const rel = relBase ? `${relBase}/${dirent.name}` : dirent.name;
      if (includeOnlyTopLevel && !relBase && !includeOnlyTopLevel(dirent.name, dirent.isDirectory())) {
        continue;
      }
      if (exactSet.has(rel) || exactSet.has(dirent.name)) continue;
      if (excludePrefixes.some((p) => rel === p.replace(/\/$/, "") || rel.startsWith(p))) {
        continue;
      }
      const full = path.join(currentDir, dirent.name);
      if (dirent.isDirectory()) {
        await walk(full, rel);
      } else if (dirent.isFile()) {
        if (excludeExtensions.some((ext) => dirent.name.endsWith(ext))) continue;
        entries.push({ name: rel, data: await fsp.readFile(full) });
      }
    }
  }

  await walk(rootDir, "");
  return entries;
}

export async function zipDirectoryDeterministic(rootDir, options = {}) {
  const entries = await collectDirectoryEntries(rootDir, options);
  if (entries.length === 0) {
    throw new Error(`No files matched when zipping ${rootDir}`);
  }
  return createDeterministicZip(entries);
}

export function formatBundleFilename(scope, kind, versionSlug, sha256) {
  const shortKind = KIND_TO_SHORT[kind];
  if (!shortKind) throw new Error(`Unknown bundle kind: ${kind}`);
  if (!SHA256_RE.test(sha256)) throw new Error(`Invalid sha256: ${sha256}`);
  const safeSlug = versionSlug.replace(/[^0-9A-Za-z._-]/g, "-").slice(0, 64);
  const filename = `lume-ota-${scope}-${shortKind}-${safeSlug}-${sha256.slice(0, 12)}.zip`;
  if (!BUNDLE_FILENAME_RE.test(filename)) {
    throw new Error(`Generated filename failed OTA grammar check: ${filename}`);
  }
  return filename;
}

export function buildBundleEntry({
  scope,
  kind,
  id,
  version,
  filename,
  sha256,
  size,
  minNativeBuild = null,
  maxNativeBuild = null,
  minAppVersion = null,
  maxAppVersion = null,
  nativeFingerprint = null,
  hermesBytecodeVersion = null,
  excludedPaths = undefined,
  mandatory = false,
  notes = "",
  rollbackTo = null,
  privateKeyPem
}) {
  const payload = bundleSigningPayload({
    scope,
    kind,
    id,
    sha256,
    size,
    minNativeBuild,
    maxNativeBuild,
    hermesBytecodeVersion
  });
  const signature = signEd25519(payload, privateKeyPem);
  const entry = {
    id,
    version,
    scope,
    path: `/downloads/ota/bundles/${filename}`,
    size,
    sha256,
    signature,
    minNativeBuild,
    maxNativeBuild,
    minAppVersion,
    maxAppVersion,
    nativeFingerprint,
    hermesBytecodeVersion,
    mandatory: Boolean(mandatory),
    notes,
    rollbackTo
  };
  if (excludedPaths !== undefined) {
    entry.excludedPaths = excludedPaths;
  }
  return entry;
}

export function signManifestEnvelope(manifest, { keyId, privateKeyPem }) {
  const signature = signEd25519(manifestSigningPayload(manifest), privateKeyPem);
  return {
    schemaVersion: 1,
    keyId,
    signature,
    manifest
  };
}

export function buildRollbackManifest(
  baseEnvelope,
  {
    disableIds = [],
    platform,
    platforms,
    kind,
    rollbackTo,
    restoreBundle = null,
    restoreBundlesByPlatform = null,
    publishedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    keyId,
    privateKeyPem
  }
) {
  if (!baseEnvelope || !baseEnvelope.manifest) {
    throw new Error("Base envelope with manifest is required for rollback");
  }
  if (!KIND_TO_SHORT[kind]) {
    throw new Error(`Invalid rollback kind: ${kind}`);
  }
  const nextManifest = structuredClone(baseEnvelope.manifest);
  nextManifest.revision = Number(nextManifest.revision) + 1;
  nextManifest.publishedAt = publishedAt;

  const disabled = new Set(nextManifest.disabledIds || []);
  for (const id of disableIds) {
    if (!BUNDLE_ID_RE.test(id)) throw new Error(`Invalid bundle ID to disable: ${id}`);
    disabled.add(id);
  }
  nextManifest.disabledIds = [...disabled].sort();
  nextManifest.platforms = nextManifest.platforms || {};

  let targetPlatforms;
  if (Array.isArray(platforms) && platforms.length > 0) {
    targetPlatforms = platforms;
  } else if (platform === "all") {
    targetPlatforms = Object.keys(nextManifest.platforms).filter((p) => {
      const b = nextManifest.platforms[p]?.[kind];
      return b && disabled.has(b.id);
    });
    if (targetPlatforms.length === 0) {
      throw new Error(`No platforms have a disabled ${kind} bundle matching --disable`);
    }
  } else if (typeof platform === "string") {
    targetPlatforms = platform.split(",").map((s) => s.trim()).filter(Boolean);
  } else {
    throw new Error("platform or platforms is required for rollback");
  }

  for (const p of targetPlatforms) {
    if (!ALLOWED_PLATFORMS.has(p)) {
      throw new Error(`Invalid rollback platform: ${p}`);
    }
    nextManifest.platforms[p] = nextManifest.platforms[p] || {};
    const platEntry = nextManifest.platforms[p];

    if (rollbackTo === "builtin") {
      platEntry[kind] = null;
      platEntry.rollbackTo = { ...(platEntry.rollbackTo || {}), [kind]: "builtin" };
    } else {
      const candidate = restoreBundlesByPlatform?.[p] ?? restoreBundle;
      if (!candidate || candidate.id !== rollbackTo) {
        throw new Error(
          `Rolling back ${p}.${kind} to bundle ${rollbackTo} requires supplying its signed restoreBundle entry`
        );
      }
      if (disabled.has(candidate.id)) {
        throw new Error(`Cannot roll back to disabled bundle ${candidate.id}`);
      }
      platEntry[kind] = { ...candidate, rollbackTo };
      if (platEntry.rollbackTo && kind in platEntry.rollbackTo) {
        delete platEntry.rollbackTo[kind];
        if (Object.keys(platEntry.rollbackTo).length === 0) {
          delete platEntry.rollbackTo;
        }
      }
    }
  }

  return signManifestEnvelope(nextManifest, { keyId, privateKeyPem });
}

export function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4] || "";
  const pb = mb[4] || "";
  if (pa === pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  return pa < pb ? -1 : 1;
}

/**
 * Reference client-side manifest verifier & compatibility evaluator (used in Node/deploy tests).
 */
export function evaluateOtaManifest(
  envelope,
  {
    platform,
    kind,
    nativeBuild,
    appVersion,
    nativeFingerprint = null,
    hermesBytecodeVersion = null,
    activeBundleId = null,
    lastSeenRevision = 0,
    publicKeys
  }
) {
  if (!envelope || typeof envelope !== "object" || envelope.schemaVersion !== 1) {
    throw new Error("Unsupported OTA manifest schemaVersion");
  }
  const pubkey = publicKeys?.[envelope.keyId];
  if (!pubkey) {
    throw new Error(`Unknown OTA signing keyId: ${envelope.keyId}`);
  }
  const manifest = envelope.manifest;
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Missing manifest body");
  }
  if (!verifyEd25519(manifestSigningPayload(manifest), envelope.signature, pubkey)) {
    throw new Error("Invalid OTA manifest Ed25519 signature");
  }
  if (!Number.isSafeInteger(manifest.revision) || manifest.revision < 1) {
    throw new Error("Invalid manifest revision");
  }
  if (manifest.revision < lastSeenRevision) {
    throw new Error(
      `Rejected stale manifest revision ${manifest.revision} < lastSeenRevision ${lastSeenRevision}`
    );
  }

  const disabledIds = new Set(manifest.disabledIds || []);
  const platformEntry =
    platform === "androidNext"
      ? manifest.platforms?.androidNext ?? manifest.platforms?.android
      : manifest.platforms?.[platform];

  const activeDisabled = Boolean(activeBundleId && disabledIds.has(activeBundleId));
  const explicitRollback = platformEntry?.rollbackTo?.[kind] ?? null;

  if (explicitRollback === "builtin") {
    return {
      action: activeBundleId ? "rollback-builtin" : "none",
      revision: manifest.revision,
      reason: "manifest-rollback-builtin"
    };
  }

  const bundle = platformEntry?.[kind] ?? null;
  if (!bundle) {
    return {
      action: activeDisabled ? "rollback-builtin" : "none",
      revision: manifest.revision,
      reason: activeDisabled ? "active-bundle-disabled" : "no-bundle"
    };
  }

  if (disabledIds.has(bundle.id)) {
    return {
      action: activeDisabled ? "rollback-builtin" : "none",
      revision: manifest.revision,
      reason: "target-bundle-disabled"
    };
  }

  // Verify bundle signature independently
  const bPayload = bundleSigningPayload({ ...bundle, kind });
  if (!verifyEd25519(bPayload, bundle.signature, pubkey)) {
    throw new Error(`Invalid Ed25519 signature for bundle ${bundle.id}`);
  }

  // Native compatibility gating
  const compatible =
    (bundle.minNativeBuild == null || nativeBuild >= bundle.minNativeBuild) &&
    (bundle.maxNativeBuild == null || nativeBuild <= bundle.maxNativeBuild) &&
    (bundle.minAppVersion == null || compareSemver(appVersion, bundle.minAppVersion) >= 0) &&
    (bundle.maxAppVersion == null || compareSemver(appVersion, bundle.maxAppVersion) <= 0) &&
    (bundle.nativeFingerprint == null ||
      nativeFingerprint == null ||
      bundle.nativeFingerprint === nativeFingerprint) &&
    (bundle.hermesBytecodeVersion == null ||
      bundle.hermesBytecodeVersion === hermesBytecodeVersion);

  if (!compatible) {
    return {
      action: activeDisabled ? "rollback-builtin" : "none",
      revision: manifest.revision,
      reason: "incompatible-native-runtime"
    };
  }

  if (bundle.id === activeBundleId) {
    return { action: "none", revision: manifest.revision, reason: "already-active" };
  }

  return {
    action: activeDisabled || bundle.rollbackTo ? "rollback-bundle" : "update",
    revision: manifest.revision,
    bundle
  };
}

// ---------- Build & Packaging Pipeline Helpers ----------

function detectHermescPath() {
  const base = path.join(REPO_ROOT, "apps/mobile/node_modules/react-native/sdks/hermesc");
  const subdir =
    process.platform === "darwin"
      ? "osx-bin"
      : process.platform === "win32"
        ? "win64-bin"
        : "linux64-bin";
  const bin = process.platform === "win32" ? "hermesc.exe" : "hermesc";
  const full = path.join(base, subdir, bin);
  if (!fs.existsSync(full)) {
    throw new Error(`hermesc not found at ${full}`);
  }
  return full;
}

function detectHermesBytecodeVersion(hermescPath) {
  const out = execFileSync(hermescPath, ["--version"], { encoding: "utf8" });
  const match = /HBC bytecode version:\s*(\d+)/i.exec(out);
  if (!match) {
    throw new Error(`Unable to parse HBC bytecode version from hermesc --version:\n${out}`);
  }
  return Number(match[1]);
}

function runCommand(cmd, args, { cwd = REPO_ROOT, env = process.env } = {}) {
  console.error(`[build-ota] $ ${cmd} ${args.join(" ")} (cwd=${cwd})`);
  const res = spawnSync(cmd, args, { cwd, env, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

async function compileHermesFile(hermescPath, inputJs, outputHbc, sourcemapDest) {
  const args = ["-emit-binary", "-O", "-out", outputHbc, inputJs];
  if (sourcemapDest) {
    args.splice(2, 0, "-output-source-map");
  }
  runCommand(hermescPath, args, { cwd: path.dirname(inputJs) });
  if (sourcemapDest && fs.existsSync(`${outputHbc}.map`)) {
    await fsp.mkdir(path.dirname(sourcemapDest), { recursive: true });
    await fsp.rename(`${outputHbc}.map`, sourcemapDest);
  }
}

async function buildMobileRnZip({
  platform,
  bundleId,
  sourcemapsDir,
  skipBuild = false
}) {
  const mobileDir = path.join(REPO_ROOT, "apps/mobile");
  const hermescPath = detectHermescPath();
  const hbcVersion = detectHermesBytecodeVersion(hermescPath);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `lume-ota-${platform}-rn-`));
  try {
    const bundleFilename = platform === "android" ? "index.android.bundle" : "main.jsbundle";
    const stageDir = path.join(tmpDir, "stage");
    await fsp.mkdir(stageDir, { recursive: true });

    let rawBundlePath;
    let assetsRoot;
    let extraChunksDir;

    if (skipBuild) {
      const generatedDir = path.join(mobileDir, "build/generated", platform);
      rawBundlePath = path.join(generatedDir, "index.bundle");
      if (!fs.existsSync(rawBundlePath)) {
        throw new Error(`--skip-build requested but ${rawBundlePath} does not exist`);
      }
      assetsRoot = generatedDir;
      extraChunksDir = generatedDir;
    } else {
      const rawDir = path.join(tmpDir, "raw");
      const rawAssetsDir = path.join(tmpDir, "assets");
      await fsp.mkdir(rawDir, { recursive: true });
      await fsp.mkdir(rawAssetsDir, { recursive: true });
      rawBundlePath = path.join(rawDir, bundleFilename);
      const rawMapPath = path.join(rawDir, `${bundleFilename}.map`);

      runCommand(
        "npx",
        [
          "react-native",
          "webpack-bundle",
          "--platform",
          platform,
          "--dev",
          "false",
          "--entry-file",
          "index.js",
          "--bundle-output",
          rawBundlePath,
          "--assets-dest",
          rawAssetsDir,
          "--sourcemap-output",
          rawMapPath
        ],
        { cwd: mobileDir }
      );

      if (sourcemapsDir && fs.existsSync(rawMapPath)) {
        const dest = path.join(sourcemapsDir, bundleId, `${bundleFilename}.repack.map`);
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.copyFile(rawMapPath, dest);
      }
      assetsRoot = rawAssetsDir;
      extraChunksDir = rawDir;
    }

    // Compile main bundle with hermesc
    const outHbc = path.join(stageDir, bundleFilename);
    const hbcMapDest = sourcemapsDir
      ? path.join(sourcemapsDir, bundleId, `${bundleFilename}.hbc.map`)
      : null;
    await compileHermesFile(hermescPath, rawBundlePath, outHbc, hbcMapDest);

    // Compile any extra Re.Pack *.chunk.bundle files alongside the main bundle
    for (const dirent of await fsp.readdir(extraChunksDir, { withFileTypes: true })) {
      if (dirent.isFile() && dirent.name.endsWith(".chunk.bundle")) {
        const chunkSrc = path.join(extraChunksDir, dirent.name);
        const chunkOut = path.join(stageDir, dirent.name);
        const chunkMap = sourcemapsDir
          ? path.join(sourcemapsDir, bundleId, `${dirent.name}.hbc.map`)
          : null;
        await compileHermesFile(hermescPath, chunkSrc, chunkOut, chunkMap);
      }
    }

    // Copy platform assets (Android drawable-*, iOS assets/)
    if (fs.existsSync(assetsRoot)) {
      for (const dirent of await fsp.readdir(assetsRoot, { withFileTypes: true })) {
        if (!dirent.isDirectory()) continue;
        const isAndroidDrawable = platform === "android" && dirent.name.startsWith("drawable-");
        const isIosAssets = platform === "ios" && dirent.name === "assets";
        if (isAndroidDrawable || isIosAssets) {
          await fsp.cp(path.join(assetsRoot, dirent.name), path.join(stageDir, dirent.name), {
            recursive: true
          });
        }
      }
    }

    const zipBuffer = await zipDirectoryDeterministic(stageDir, {
      excludeExtensions: [".map"]
    });
    return { zipBuffer, hbcVersion };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

async function buildEditorZip({ includeFonts = false, skipBuild = false } = {}) {
  const editorPkgDir = path.join(REPO_ROOT, "packages/editor-mobile");
  if (!skipBuild) {
    runCommand("npm", ["--prefix", "packages/editor-mobile", "run", "build"], { cwd: REPO_ROOT });
  }

  const packScript = path.join(editorPkgDir, "scripts/pack-ota.mjs");
  const excludedPaths = includeFonts ? [] : ["fonts/", "static/media/"];

  if (fs.existsSync(packScript)) {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lume-ota-editor-"));
    try {
      const outZip = path.join(tmpDir, "editor.zip");
      const args = [packScript, "--out", outZip];
      if (includeFonts) args.push("--include-fonts");
      runCommand(process.execPath, args, { cwd: editorPkgDir });
      return { zipBuffer: await fsp.readFile(outZip), excludedPaths };
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }

  const bundleDir = path.join(editorPkgDir, "build.bundle");
  if (!fs.existsSync(bundleDir)) {
    throw new Error(`editor-mobile build.bundle not found at ${bundleDir}`);
  }
  const zipBuffer = await zipDirectoryDeterministic(bundleDir, {
    excludePrefixes: excludedPaths,
    excludeExtensions: [".map", ".LICENSE.txt"],
    excludeExact: ["asset-manifest.json", "robots.txt"]
  });
  return { zipBuffer, excludedPaths };
}

async function buildDesktopRendererZip({ skipBuild = false } = {}) {
  if (!skipBuild) {
    runCommand("npm", ["--prefix", "apps/web", "run", "build:desktop"], { cwd: REPO_ROOT });
  }
  const webBuildDir = path.join(REPO_ROOT, "apps/web/build");
  if (!fs.existsSync(webBuildDir)) {
    throw new Error(`Desktop web build not found at ${webBuildDir}`);
  }
  const zipBuffer = await zipDirectoryDeterministic(webBuildDir, {
    excludePrefixes: ["screenshots/"],
    excludeExtensions: [".map", ".ico"],
    excludeExact: ["banner.jpg"]
  });
  return { zipBuffer };
}

async function loadBaseManifest(source, channel) {
  if (!source) {
    return {
      schemaVersion: 1,
      keyId: "",
      signature: "",
      manifest: {
        channel,
        revision: 0,
        publishedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        disabledIds: [],
        platforms: {}
      }
    };
  }
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source, { headers: { "Cache-Control": "no-cache" } });
    if (res.status === 404) {
      return loadBaseManifest(null, channel);
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch base manifest ${source}: HTTP ${res.status}`);
    }
    return await res.json();
  }
  return JSON.parse(await fsp.readFile(source, "utf8"));
}

function parseCliArgs(argv) {
  const args = { _: [], disable: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (key === "disable") {
      if (!next || next.startsWith("--")) throw new Error("--disable requires a value");
      args.disable.push(next);
      i++;
    } else if (
      key === "mandatory" ||
      key === "include-fonts" ||
      key === "skip-build" ||
      key === "help"
    ) {
      args[key] = true;
    } else {
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Flag --${key} requires a value`);
      }
      args[key] = next;
      i++;
    }
  }
  return args;
}

function deployToRemote({
  sshHost,
  outDir,
  remoteOtaDir,
  remoteScript,
  remoteKeys
}) {
  const stagingDir = `/tmp/lume-ota-stage-${Date.now()}`;
  runCommand("ssh", [sshHost, `mkdir -p ${stagingDir}/bundles`]);
  runCommand("scp", [path.join(outDir, "latest.json"), `${sshHost}:${stagingDir}/latest.json`]);
  const bundlesDir = path.join(outDir, "bundles");
  if (fs.existsSync(bundlesDir)) {
    const files = fs.readdirSync(bundlesDir).filter((f) => f.endsWith(".zip"));
    for (const file of files) {
      runCommand("scp", [
        path.join(bundlesDir, file),
        `${sshHost}:${stagingDir}/bundles/${file}`
      ]);
    }
  }
  const publishCmd = [
    "python3",
    remoteScript,
    "publish",
    "--directory",
    remoteOtaDir,
    "--manifest",
    `${stagingDir}/latest.json`,
    "--bundles-dir",
    `${stagingDir}/bundles`,
    "--keys",
    remoteKeys
  ].join(" ");
  try {
    runCommand("ssh", [sshHost, publishCmd]);
  } finally {
    spawnSync("ssh", [sshHost, `rm -rf ${stagingDir}`], { stdio: "inherit" });
  }
}

async function cmdKeygen(args) {
  const outPath = path.resolve(
    args.out || path.join(os.homedir(), ".config/lume-ota/ed25519.pem")
  );
  if (fs.existsSync(outPath)) {
    throw new Error(`Refusing to overwrite existing private key: ${outPath}`);
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPubB64 = spkiDer.subarray(12).toString("base64");

  await fsp.mkdir(path.dirname(outPath), { recursive: true, mode: 0o700 });
  await fsp.writeFile(outPath, privPem, { mode: 0o600 });
  await fsp.chmod(outPath, 0o600);

  console.log(
    JSON.stringify(
      {
        privateKeyPath: outPath,
        keyId: args["key-id"] || "k1",
        rawPublicKeyBase64: rawPubB64,
        spkiDerHex: spkiDer.toString("hex")
      },
      null,
      2
    )
  );
}

async function cmdBuild(args) {
  const channel = args.channel || "stable";
  if (!ALLOWED_CHANNELS.has(channel)) throw new Error(`Invalid channel: ${channel}`);

  const targets = (args.targets || "android-rn,ios-rn,editor,desktop")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const otaVersion = args["ota-version"];
  if (!otaVersion) throw new Error("--ota-version is required (e.g. 3.4.16-ota.1)");

  const keyPath = path.resolve(
    args.key || path.join(os.homedir(), ".config/lume-ota/ed25519.pem")
  );
  const privateKeyPem = await fsp.readFile(keyPath, "utf8");
  const keyId = args["key-id"] || "k1";
  const outDir = path.resolve(
    args["out-dir"] || args.out || path.join(os.tmpdir(), `lume-ota-${otaVersion}`)
  );
  const bundlesOutDir = path.join(outDir, "bundles");
  const sourcemapsDir = path.resolve(
    args["sourcemaps-dir"] || path.join(REPO_ROOT, "ota-sourcemaps")
  );
  await fsp.mkdir(bundlesOutDir, { recursive: true });

  const baseEnvelope = await loadBaseManifest(args["base-manifest"], channel);
  const manifest = structuredClone(baseEnvelope.manifest);
  manifest.channel = channel;
  manifest.revision = Number(manifest.revision || 0) + 1;
  manifest.publishedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  manifest.disabledIds = manifest.disabledIds || [];
  manifest.platforms = manifest.platforms || {};

  const minAppVersion = args["min-app-version"] || "3.4.16";
  const minAndroidBuild = Number(args["min-android-build"] || 3148858);
  const minIosBuild = Number(args["min-ios-build"] || 2211);
  const minMacosBuild = Number(args["min-macos-build"] || 241);
  const mobileFingerprint = args["mobile-fingerprint"] || "rn82-hbc96-v1";
  const desktopFingerprint = args["desktop-fingerprint"] || "electron37-ipc-v1";
  const notes = args.notes || "";
  const mandatory = Boolean(args.mandatory);
  const skipBuild = Boolean(args["skip-build"]);
  const versionDisplay = otaVersion.replace(/-([^-.]+(?:\.[^-]+)*)$/, "+$1");

  const ensurePlatform = (p) => {
    manifest.platforms[p] = manifest.platforms[p] || {};
    return manifest.platforms[p];
  };

  for (const target of targets) {
    if (target === "android-rn" || target === "ios-rn") {
      const plat = target === "android-rn" ? "android" : "ios";
      const id = `${plat}-rn-${otaVersion}`;
      const { zipBuffer, hbcVersion } = await buildMobileRnZip({
        platform: plat,
        bundleId: id,
        sourcemapsDir,
        skipBuild
      });
      const sha256 = sha256Buffer(zipBuffer);
      const filename = formatBundleFilename(plat, "rnBundle", otaVersion, sha256);
      await fsp.writeFile(path.join(bundlesOutDir, filename), zipBuffer);

      const entry = buildBundleEntry({
        scope: plat,
        kind: "rnBundle",
        id,
        version: versionDisplay,
        filename,
        sha256,
        size: zipBuffer.length,
        minNativeBuild: plat === "android" ? minAndroidBuild : minIosBuild,
        maxNativeBuild: null,
        minAppVersion,
        maxAppVersion: null,
        nativeFingerprint: mobileFingerprint,
        hermesBytecodeVersion: hbcVersion,
        mandatory,
        notes,
        rollbackTo: null,
        privateKeyPem
      });
      ensurePlatform(plat).rnBundle = entry;
    } else if (target === "editor") {
      const id = `mobile-editor-${otaVersion}`;
      const { zipBuffer, excludedPaths } = await buildEditorZip({
        includeFonts: Boolean(args["include-fonts"]),
        skipBuild
      });
      const sha256 = sha256Buffer(zipBuffer);
      const filename = formatBundleFilename("mobile", "editorBundle", otaVersion, sha256);
      await fsp.writeFile(path.join(bundlesOutDir, filename), zipBuffer);

      for (const [plat, minBuild] of [
        ["android", minAndroidBuild],
        ["ios", minIosBuild]
      ]) {
        const entry = buildBundleEntry({
          scope: "mobile",
          kind: "editorBundle",
          id,
          version: versionDisplay,
          filename,
          sha256,
          size: zipBuffer.length,
          minNativeBuild: minBuild,
          maxNativeBuild: null,
          minAppVersion,
          maxAppVersion: null,
          nativeFingerprint: null,
          hermesBytecodeVersion: null,
          excludedPaths,
          mandatory,
          notes,
          rollbackTo: null,
          privateKeyPem
        });
        ensurePlatform(plat).editorBundle = entry;
      }
    } else if (target === "desktop" || target === "macos-renderer") {
      const id = `desktop-renderer-${otaVersion}`;
      const { zipBuffer } = await buildDesktopRendererZip({ skipBuild });
      const sha256 = sha256Buffer(zipBuffer);
      const filename = formatBundleFilename("desktop", "rendererBundle", otaVersion, sha256);
      await fsp.writeFile(path.join(bundlesOutDir, filename), zipBuffer);

      for (const [plat, minBuild] of [
        ["macos", minMacosBuild],
        ["windows", null],
        ["linux", null]
      ]) {
        if (target === "macos-renderer" && plat !== "macos") continue;
        const entry = buildBundleEntry({
          scope: "desktop",
          kind: "rendererBundle",
          id,
          version: versionDisplay,
          filename,
          sha256,
          size: zipBuffer.length,
          minNativeBuild: minBuild,
          maxNativeBuild: null,
          minAppVersion,
          maxAppVersion: null,
          nativeFingerprint: desktopFingerprint,
          hermesBytecodeVersion: null,
          mandatory,
          notes,
          rollbackTo: null,
          privateKeyPem
        });
        ensurePlatform(plat).rendererBundle = entry;
      }
    } else {
      throw new Error(`Unknown OTA target: ${target}`);
    }
  }

  const envelope = signManifestEnvelope(manifest, { keyId, privateKeyPem });
  const manifestPath = path.join(outDir, "latest.json");
  await fsp.writeFile(manifestPath, JSON.stringify(envelope, null, 2) + "\n", "utf8");

  if (args.deploy) {
    deployToRemote({
      sshHost: args.deploy,
      outDir,
      remoteOtaDir: args["remote-ota-dir"] || "/data/lume/downloads/ota",
      remoteScript: args["remote-script"] || "/opt/lume/site/publish_ota.py",
      remoteKeys: args["remote-keys"] || "/opt/lume/site/ota-keys.json"
    });
  }

  console.log(
    JSON.stringify(
      {
        outDir,
        manifestPath,
        channel: manifest.channel,
        revision: manifest.revision,
        targets
      },
      null,
      2
    )
  );
}

async function cmdRollback(args) {
  const channel = args.channel || "stable";
  if (!args["base-manifest"]) throw new Error("--base-manifest is required for rollback");
  if (!args.platform || !args.kind || !args["rollback-to"]) {
    throw new Error("--platform, --kind, and --rollback-to are required");
  }
  const keyPath = path.resolve(
    args.key || path.join(os.homedir(), ".config/lume-ota/ed25519.pem")
  );
  const privateKeyPem = await fsp.readFile(keyPath, "utf8");
  const keyId = args["key-id"] || "k1";
  const baseEnvelope = await loadBaseManifest(args["base-manifest"], channel);

  let restoreBundlesByPlatform = null;
  if (args["rollback-to"] !== "builtin") {
    if (!args["restore-manifest"]) {
      throw new Error("--restore-manifest is required when --rollback-to is a previous bundle ID");
    }
    const prevEnv = await loadBaseManifest(args["restore-manifest"], channel);
    restoreBundlesByPlatform = {};
    for (const [p, entry] of Object.entries(prevEnv.manifest?.platforms || {})) {
      if (entry?.[args.kind]) restoreBundlesByPlatform[p] = entry[args.kind];
    }
  }

  const envelope = buildRollbackManifest(baseEnvelope, {
    disableIds: args.disable,
    platform: args.platform,
    kind: args.kind,
    rollbackTo: args["rollback-to"],
    restoreBundlesByPlatform,
    keyId,
    privateKeyPem
  });

  const outDir = path.resolve(
    args["out-dir"] ||
      args.out ||
      path.join(os.tmpdir(), `lume-ota-rollback-r${envelope.manifest.revision}`)
  );
  await fsp.mkdir(outDir, { recursive: true });
  const manifestPath = path.join(outDir, "latest.json");
  await fsp.writeFile(manifestPath, JSON.stringify(envelope, null, 2) + "\n", "utf8");

  if (args.deploy) {
    deployToRemote({
      sshHost: args.deploy,
      outDir,
      remoteOtaDir: args["remote-ota-dir"] || "/data/lume/downloads/ota",
      remoteScript: args["remote-script"] || "/opt/lume/site/publish_ota.py",
      remoteKeys: args["remote-keys"] || "/opt/lume/site/ota-keys.json"
    });
  }

  console.log(
    JSON.stringify(
      {
        outDir,
        manifestPath,
        channel: envelope.manifest.channel,
        revision: envelope.manifest.revision,
        disabledIds: envelope.manifest.disabledIds
      },
      null,
      2
    )
  );
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help) {
    console.log(
      [
        "Usage:",
        "  node scripts/build-ota.mjs keygen [--out ~/.config/lume-ota/ed25519.pem]",
        "  node scripts/build-ota.mjs build --ota-version 3.4.16-ota.1 [--targets android-rn,ios-rn,editor,desktop] [--channel stable] [--base-manifest <url|file>] [--key <pem>] [--deploy qqg]",
        "  node scripts/build-ota.mjs rollback --base-manifest <url|file> --platform <p> --kind <k> --rollback-to <builtin|id> --disable <badId> [--restore-manifest <file>] [--key <pem>] [--deploy qqg]"
      ].join("\n")
    );
    return;
  }
  if (cmd === "keygen") return cmdKeygen(args);
  if (cmd === "build") return cmdBuild(args);
  if (cmd === "rollback") return cmdRollback(args);
  throw new Error(`Unknown command: ${cmd}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`[build-ota] ERROR: ${err.message}`);
    process.exit(1);
  });
}
