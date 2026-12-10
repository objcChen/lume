import { afterEach, beforeEach, expect, test, vi } from "vitest";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkMacNativeRelease,
  downloadMacDmg,
  isMacReleaseNewer,
  parseMacNativeRelease
} from "../src/utils/mac-updater";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "lume-mac-updater-test-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

test("detects newer macOS release by semver or build number", () => {
  expect(isMacReleaseNewer({ version: "3.4.17", build: 241 }, "3.4.16", 241)).toBe(true);
  expect(isMacReleaseNewer({ version: "3.4.16", build: 242 }, "3.4.16", 241)).toBe(true);
  expect(isMacReleaseNewer({ version: "3.4.16", build: 241 }, "3.4.16", 241)).toBe(false);
  expect(isMacReleaseNewer({ version: "3.4.15", build: 999 }, "3.4.16", 241)).toBe(false);
});

test("rejects malformed macOS release entries or mismatched filename build numbers", () => {
  const valid = {
    version: "3.4.16",
    build: 242,
    path: "/downloads/releases/Lume-242-macOS-arm64.dmg",
    size: 1234,
    sha256: "a".repeat(64)
  };
  expect(parseMacNativeRelease({ macos: valid })).toEqual(valid);
  expect(parseMacNativeRelease({})).toBeNull();

  for (const bad of [
    { ...valid, path: "/downloads/releases/Lume-243-macOS-arm64.dmg" },
    { ...valid, path: "https://evil.example/Lume-242-macOS-arm64.dmg" },
    { ...valid, sha256: "short" },
    { ...valid, size: 0 }
  ]) {
    expect(() => parseMacNativeRelease({ macos: bad })).toThrow();
  }
});

test("checkMacNativeRelease fetches latest.json and returns release when build increases", async () => {
  const payload = Buffer.from("fake-dmg-bytes-v242");
  const sha256 = crypto.createHash("sha256").update(payload).digest("hex");
  const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
    Response.json({
      macos: {
        version: "3.4.16",
        build: 242,
        path: "/downloads/releases/Lume-242-macOS-arm64.dmg",
        size: payload.length,
        sha256
      }
    })
  );

  const release = await checkMacNativeRelease({
    currentVersion: "3.4.16",
    currentBuild: 241,
    fetchImpl: fetchMock
  });
  expect(release?.build).toBe(242);
});

test("downloadMacDmg verifies SHA-256, reuses valid cache, and deletes corrupt files", async () => {
  const dmgBytes = Buffer.from("valid-macos-dmg-content");
  const sha256 = crypto.createHash("sha256").update(dmgBytes).digest("hex");
  const release = {
    version: "3.4.16",
    build: 242,
    path: "/downloads/releases/Lume-242-macOS-arm64.dmg",
    size: dmgBytes.length,
    sha256
  };

  // Corrupt payload rejected and cleaned up
  const badFetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(Buffer.from("corrupted"), { status: 200 }));
  await expect(
    downloadMacDmg({ release, tempDir: workDir, fetchImpl: badFetch })
  ).rejects.toThrow(/verification/);
  expect(
    existsSync(path.join(workDir, "lume-updates", "Lume-242-macOS-arm64.dmg"))
  ).toBe(false);

  // Valid payload succeeds and reports progress
  const progress: number[] = [];
  const goodFetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(dmgBytes, { status: 200 }));
  const dmgPath = await downloadMacDmg({
    release,
    tempDir: workDir,
    onProgress: (p) => progress.push(p),
    fetchImpl: goodFetch
  });
  expect(readFileSync(dmgPath)).toEqual(dmgBytes);
  expect(progress.at(-1)).toBe(100);

  // Second call reuses verified cached DMG without fetching
  const cachedFetch = vi.fn<typeof globalThis.fetch>();
  const reused = await downloadMacDmg({
    release,
    tempDir: workDir,
    fetchImpl: cachedFetch
  });
  expect(reused).toBe(dmgPath);
  expect(cachedFetch).not.toHaveBeenCalled();
});
