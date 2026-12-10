import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const electron = vi.hoisted(() => ({
  app: { isPackaged: true },
  net: { fetch: vi.fn() },
  protocol: { handle: vi.fn() }
}));
vi.mock("electron", () => electron);

let workDir: string;
let slotA: string;
let slotB: string;
let outsideFile: string;
let protocolMod: typeof import("../src/utils/protocol");

beforeEach(async () => {
  vi.resetModules();
  workDir = mkdtempSync(path.join(tmpdir(), "lume-protocol-test-"));
  slotA = path.join(workDir, "slot-a");
  slotB = path.join(workDir, "slot-b");
  mkdirSync(path.join(slotA, "assets"), { recursive: true });
  mkdirSync(path.join(slotB, "assets"), { recursive: true });

  writeFileSync(path.join(slotA, "index.html"), "<html>slot-a</html>");
  writeFileSync(path.join(slotA, "assets/index-abcdef123456.js"), "console.log('a')");
  writeFileSync(path.join(slotA, "assets/style-abcdef123456.css"), "body{}");
  writeFileSync(path.join(slotA, "assets/sqlite-abcdef123456.wasm"), Buffer.from([0, 97, 115, 109]));
  writeFileSync(path.join(slotA, "assets/font-abcdef123456.woff2"), Buffer.from([1, 2, 3]));
  writeFileSync(path.join(slotA, "electron.js"), "secret-main");
  writeFileSync(path.join(slotA, "preload.js"), "secret-preload");
  writeFileSync(path.join(slotA, "assets/app.js.map"), "{}");

  writeFileSync(path.join(slotB, "index.html"), "<html>slot-b</html>");

  outsideFile = path.join(workDir, "secret.txt");
  writeFileSync(outsideFile, "top-secret");
  symlinkSync(outsideFile, path.join(slotA, "assets/escape.txt"));

  protocolMod = await import("../src/utils/protocol");
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

test("resolves SPA extensionless routes to index.html with Cache-Control: no-store", () => {
  for (const route of ["/", "/login", "/notebooks/123"]) {
    const res = protocolMod.resolveProtocolAssetPath(slotA, route);
    expect(res).not.toBeNull();
    expect(res!.filePath).toBe(path.join(slotA, "index.html"));
    expect(res!.mimeType).toBe("text/html; charset=utf-8");
    expect(res!.cacheControl).toBe("no-store");
    expect(res!.isHtmlFallback).toBe(true);
  }
});

test("resolves hashed static assets with accurate MIME types and immutable caching", () => {
  const js = protocolMod.resolveProtocolAssetPath(
    slotA,
    "/assets/index-abcdef123456.js"
  );
  expect(js?.mimeType).toBe("application/javascript; charset=utf-8");
  expect(js?.cacheControl).toBe("public, max-age=31536000, immutable");

  const wasm = protocolMod.resolveProtocolAssetPath(
    slotA,
    "/assets/sqlite-abcdef123456.wasm"
  );
  expect(wasm?.mimeType).toBe("application/wasm");

  const woff2 = protocolMod.resolveProtocolAssetPath(
    slotA,
    "/assets/font-abcdef123456.woff2"
  );
  expect(woff2?.mimeType).toBe("font/woff2");
});

test("returns null (404) for missing static assets instead of falling back to HTML", () => {
  expect(
    protocolMod.resolveProtocolAssetPath(slotA, "/assets/missing-1234567890ab.js")
  ).toBeNull();
});

test("blocks path traversal, malformed URI encoding, symlink escapes, and main/preload files", () => {
  for (const bad of [
    "/../secret.txt",
    "/%2e%2e/secret.txt",
    "/assets/..%2f..%2fsecret.txt",
    "/assets/escape.txt",
    "/%E0%A4%A",
    "/electron.js",
    "/preload.js",
    "/assets/app.js.map",
    "/assets\\..\\secret.txt"
  ]) {
    expect(protocolMod.resolveProtocolAssetPath(slotA, bad), bad).toBeNull();
  }
});

test("supports live active renderer root switching", () => {
  expect(protocolMod.getActiveRendererRoot()).toBeNull();
  protocolMod.setActiveRendererRoot(slotA);
  expect(protocolMod.getActiveRendererRoot()).toBe(path.resolve(slotA));
  protocolMod.setActiveRendererRoot(slotB);
  expect(protocolMod.getActiveRendererRoot()).toBe(path.resolve(slotB));
  protocolMod.setActiveRendererRoot(null);
  expect(protocolMod.getActiveRendererRoot()).toBeNull();
});
