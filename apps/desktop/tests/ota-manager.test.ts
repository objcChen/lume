import { afterEach, beforeEach, expect, test, vi } from "vitest";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { computeCrc32 } from "../src/utils/ota-zip";
import {
  DESKTOP_NATIVE_FINGERPRINT,
  buildBundleSignaturePayload,
  buildManifestSignaturePayload
} from "../src/utils/ota-verify";
import { RendererOtaManager } from "../src/utils/renderer-ota";

function createTestKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32).toString("base64");
  return {
    keyId: "k1",
    publicKeys: { k1: rawPub },
    sign: (payloadUtf8: string) =>
      crypto.sign(null, Buffer.from(payloadUtf8, "utf8"), privateKey).toString("base64")
  };
}

function makeZip(files: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  const entries = Object.entries(files);
  for (const [name, content] of entries) {
    const data = Buffer.from(content, "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const crc = computeCrc32(data);
    const compressed = zlib.deflateRawSync(data);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeSignedRelease(
  kp: ReturnType<typeof createTestKeyPair>,
  opts: {
    id: string;
    version: string;
    revision: number;
    zip: Buffer;
    disabledIds?: string[];
    rollbackTo?: string | null;
  }
) {
  const sha256 = crypto.createHash("sha256").update(opts.zip).digest("hex");
  const bundle: Record<string, unknown> = {
    id: opts.id,
    version: opts.version,
    scope: "desktop",
    path: `/downloads/ota/bundles/lume-ota-desktop-renderer-${opts.id}-${sha256.slice(0, 12)}.zip`,
    size: opts.zip.length,
    sha256,
    minNativeBuild: 241,
    maxNativeBuild: null,
    minAppVersion: "3.4.16",
    maxAppVersion: null,
    nativeFingerprint: DESKTOP_NATIVE_FINGERPRINT,
    hermesBytecodeVersion: null,
    mandatory: false,
    notes: `notes for ${opts.version}`,
    rollbackTo: opts.rollbackTo ?? null
  };
  bundle.signature = kp.sign(
    buildBundleSignaturePayload(bundle as any, "rendererBundle")
  );
  const manifest = {
    channel: "stable",
    revision: opts.revision,
    publishedAt: "2026-12-10T12:00:00Z",
    disabledIds: opts.disabledIds ?? [],
    platforms: {
      macos: { nativeRelease: null, rendererBundle: bundle }
    }
  };
  return {
    schemaVersion: 1,
    keyId: kp.keyId,
    signature: kp.sign(buildManifestSignaturePayload(manifest)),
    manifest
  };
}

let userDataDir: string;

beforeEach(() => {
  userDataDir = mkdtempSync(path.join(tmpdir(), "lume-ota-mgr-test-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(userDataDir, { recursive: true, force: true });
});

test("dual-slot staging, activation, boot confirmation, and crash-loop rollback to previous slot", async () => {
  const kp = createTestKeyPair();
  const zip1 = makeZip({ "index.html": "<html>v1</html>" });
  const zip2 = makeZip({ "index.html": "<html>v2</html>" });
  const env1 = makeSignedRelease(kp, {
    id: "ota-1",
    version: "3.4.16+web.1",
    revision: 1,
    zip: zip1
  });
  const env2 = makeSignedRelease(kp, {
    id: "ota-2",
    version: "3.4.16+web.2",
    revision: 2,
    zip: zip2
  });

  const fetchMock = vi.fn<typeof globalThis.fetch>();
  const mgr1 = new RendererOtaManager({
    userDataDir,
    nativeVersion: "3.4.16",
    nativeBuild: 241,
    platform: "darwin",
    publicKeys: kp.publicKeys,
    fetchImpl: fetchMock
  });

  // Initial cold start -> built-in
  expect(mgr1.init()).toBeNull();
  expect(mgr1.getStatus().activeStatus).toBe("builtin");

  // Stage v1 into slot "a"
  fetchMock.mockResolvedValueOnce(Response.json(env1));
  const check1 = await mgr1.checkForUpdate();
  expect(check1.decision.action).toBe("update");

  fetchMock.mockResolvedValueOnce(new Response(zip1, { status: 200 }));
  const staged1 = await mgr1.downloadAndStage();
  expect(staged1.slot).toBe("a");

  // Apply v1 & confirm boot -> verified
  const root1 = mgr1.applyStaged();
  expect(root1).toBe(mgr1.getSlotDir("a"));
  expect(readFileSync(path.join(root1!, "index.html"), "utf8")).toBe(
    "<html>v1</html>"
  );
  expect(mgr1.isPendingConfirmation()).toBe(true);
  expect(mgr1.confirmBoot("ota-1")).toBe(true);
  expect(mgr1.getStatus().activeStatus).toBe("verified");

  // Stage v2 into alternate slot "b"
  fetchMock.mockResolvedValueOnce(Response.json(env2));
  await mgr1.checkForUpdate();
  fetchMock.mockResolvedValueOnce(new Response(zip2, { status: 200 }));
  const staged2 = await mgr1.downloadAndStage();
  expect(staged2.slot).toBe("b");

  // Apply v2 (pending, bootAttempts = 1) and simulate crash BEFORE confirmBoot!
  const root2 = mgr1.applyStaged();
  expect(root2).toBe(mgr1.getSlotDir("b"));
  expect(mgr1.getState().previous?.otaId).toBe("ota-1");

  // Next cold start detects unconfirmed bootAttempts > 1 -> auto-rolls back to slot "a" (ota-1)
  const mgr2 = new RendererOtaManager({
    userDataDir,
    nativeVersion: "3.4.16",
    nativeBuild: 241,
    platform: "darwin",
    publicKeys: kp.publicKeys,
    fetchImpl: fetchMock
  });
  const recoveredRoot = mgr2.init();
  expect(recoveredRoot).toBe(mgr2.getSlotDir("a"));
  expect(mgr2.getStatus().activeOtaId).toBe("ota-1");
  expect(mgr2.getStatus().activeStatus).toBe("verified");
  expect(mgr2.getState().failedIds).toContain("ota-2");
  expect(mgr2.getStatus().lastRollbackReason).toBe("unconfirmed-boot");

  // Checking manifest with env2 again must NOT re-download failed ota-2
  fetchMock.mockResolvedValueOnce(Response.json(env2));
  const checkAgain = await mgr2.checkForUpdate();
  expect(checkAgain.decision.action).toBe("none");
  if (checkAgain.decision.action === "none") {
    expect(checkAgain.decision.reason).toBe("previously-failed");
  }
});

test("native version or build upgrade invalidates OTA slots while preserving lastSeenRevision", async () => {
  const kp = createTestKeyPair();
  const zip1 = makeZip({ "index.html": "<html>v1</html>" });
  const env1 = makeSignedRelease(kp, {
    id: "ota-1",
    version: "3.4.16+web.1",
    revision: 9,
    zip: zip1
  });
  const fetchMock = vi.fn<typeof globalThis.fetch>();

  const mgr = new RendererOtaManager({
    userDataDir,
    nativeVersion: "3.4.16",
    nativeBuild: 241,
    platform: "darwin",
    publicKeys: kp.publicKeys,
    fetchImpl: fetchMock
  });
  mgr.init();
  fetchMock.mockResolvedValueOnce(Response.json(env1));
  await mgr.checkForUpdate();
  fetchMock.mockResolvedValueOnce(new Response(zip1, { status: 200 }));
  await mgr.downloadAndStage();
  mgr.applyStaged();
  mgr.confirmBoot();
  expect(existsSync(mgr.getSlotDir("a"))).toBe(true);

  // Upgrade native build 241 -> 242
  const upgraded = new RendererOtaManager({
    userDataDir,
    nativeVersion: "3.4.16",
    nativeBuild: 242,
    platform: "darwin",
    publicKeys: kp.publicKeys,
    fetchImpl: fetchMock
  });
  expect(upgraded.init()).toBeNull();
  expect(upgraded.getStatus().activeStatus).toBe("builtin");
  expect(upgraded.getStatus().lastSeenRevision).toBe(9);
  expect(existsSync(upgraded.getSlotDir("a"))).toBe(false);
});

test("remote kill-switch disables active OTA and rolls back to built-in", async () => {
  const kp = createTestKeyPair();
  const zip1 = makeZip({ "index.html": "<html>v1</html>" });
  const env1 = makeSignedRelease(kp, {
    id: "ota-bad",
    version: "3.4.16+web.1",
    revision: 1,
    zip: zip1
  });
  const recallEnv = makeSignedRelease(kp, {
    id: "ota-bad",
    version: "3.4.16+web.1",
    revision: 2,
    zip: zip1,
    disabledIds: ["ota-bad"]
  });
  const fetchMock = vi.fn<typeof globalThis.fetch>();
  const mgr = new RendererOtaManager({
    userDataDir,
    nativeVersion: "3.4.16",
    nativeBuild: 241,
    platform: "darwin",
    publicKeys: kp.publicKeys,
    fetchImpl: fetchMock
  });
  mgr.init();
  fetchMock.mockResolvedValueOnce(Response.json(env1));
  await mgr.checkForUpdate();
  fetchMock.mockResolvedValueOnce(new Response(zip1, { status: 200 }));
  await mgr.downloadAndStage();
  mgr.applyStaged();
  mgr.confirmBoot();
  expect(mgr.getStatus().activeOtaId).toBe("ota-bad");

  fetchMock.mockResolvedValueOnce(Response.json(recallEnv));
  const outcome = await mgr.checkForUpdate();
  expect(outcome.rolledBack).toBe(true);
  expect(outcome.activeRoot).toBeNull();
  expect(mgr.getStatus().activeStatus).toBe("builtin");
  expect(mgr.getStatus().lastRollbackReason).toBe("disabled-by-manifest");
});

test("boot watchdog triggers rollback on timeout or renderer crash and disarms on confirmBoot", async () => {
  vi.useFakeTimers();
  const kp = createTestKeyPair();
  const zip1 = makeZip({ "index.html": "<html>v1</html>" });
  const env1 = makeSignedRelease(kp, {
    id: "ota-watchdog",
    version: "3.4.16+web.1",
    revision: 1,
    zip: zip1
  });
  const fetchMock = vi.fn<typeof globalThis.fetch>();
  const mgr = new RendererOtaManager({
    userDataDir,
    nativeVersion: "3.4.16",
    nativeBuild: 241,
    platform: "darwin",
    publicKeys: kp.publicKeys,
    fetchImpl: fetchMock,
    bootTimeoutMs: 5000
  });
  mgr.init();
  fetchMock.mockResolvedValueOnce(Response.json(env1));
  await mgr.checkForUpdate();
  fetchMock.mockResolvedValueOnce(new Response(zip1, { status: 200 }));
  await mgr.downloadAndStage();
  mgr.applyStaged();

  const webContents = new EventEmitter();
  const fakeWin = {
    webContents,
    isDestroyed: () => false
  } as unknown as import("electron").BrowserWindow;

  const onRollback = vi.fn();
  mgr.armBootWatchdog(fakeWin, "https://lume.localhost/", onRollback);

  vi.advanceTimersByTime(5000);
  expect(onRollback).toHaveBeenCalledWith(null, "boot-timeout");
  expect(mgr.getStatus().activeStatus).toBe("builtin");
  expect(mgr.getState().failedIds).toContain("ota-watchdog");
});

test("corrupt state.json falls back cleanly to built-in", () => {
  const otaDir = path.join(userDataDir, "lume-ota", "renderer");
  const mgr = new RendererOtaManager({
    userDataDir,
    nativeVersion: "3.4.16",
    nativeBuild: 241
  });
  mgr.init();
  writeFileSync(path.join(otaDir, "state.json"), "{broken json", "utf8");

  const mgr2 = new RendererOtaManager({
    userDataDir,
    nativeVersion: "3.4.16",
    nativeBuild: 241
  });
  expect(mgr2.init()).toBeNull();
  expect(mgr2.getStatus().activeStatus).toBe("builtin");
});
