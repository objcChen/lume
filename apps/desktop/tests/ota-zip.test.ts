import { afterEach, beforeEach, expect, test } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  computeCrc32,
  extractZipBufferSafely,
  extractZipSafely
} from "../src/utils/ota-zip";

interface ZipEntrySpec {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  externalAttr?: number;
  corruptCrc?: boolean;
}

function buildTestZip(entries: ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 8;
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = entry.corruptCrc
      ? (computeCrc32(entry.data) ^ 0xffffffff) >>> 0
      : computeCrc32(entry.data);
    const compressed =
      method === 8 ? zlib.deflateRawSync(entry.data) : entry.data;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // Unix creator
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((entry.externalAttr ?? (0o100644 << 16)) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "lume-ota-zip-test-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

test("extracts valid stored and deflated renderer bundle entries cleanly", () => {
  const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const zipBuf = buildTestZip([
    { name: "index.html", data: Buffer.from("<html><body>Lume</body></html>"), method: 8 },
    { name: "assets/app-1234567890ab.js", data: Buffer.from("console.log('ok');"), method: 8 },
    { name: "assets/sqlite.wasm", data: wasmBytes, method: 0 }
  ]);
  const zipPath = path.join(workDir, "bundle.zip");
  const outDir = path.join(workDir, "out");
  writeFileSync(zipPath, zipBuf);

  const res = extractZipSafely(zipPath, outDir);
  expect(res.fileCount).toBe(3);
  expect(readFileSync(path.join(outDir, "index.html"), "utf8")).toContain("Lume");
  expect(readFileSync(path.join(outDir, "assets/app-1234567890ab.js"), "utf8")).toBe(
    "console.log('ok');"
  );
  expect(readFileSync(path.join(outDir, "assets/sqlite.wasm"))).toEqual(wasmBytes);
});

test("rejects zip-slip path traversal, absolute paths, backslashes, and NUL bytes", () => {
  for (const badName of [
    "../evil.js",
    "assets/../../evil.js",
    "/etc/passwd",
    "C:/Windows/evil.dll",
    "assets\\..\\evil.js",
    "index.html\0.txt"
  ]) {
    const zipBuf = buildTestZip([
      { name: "index.html", data: Buffer.from("<html></html>") },
      { name: badName, data: Buffer.from("evil") }
    ]);
    expect(() =>
      extractZipBufferSafely(zipBuf, path.join(workDir, "dest"))
    ).toThrow();
  }
});

test("rejects symlink entries inside zip archives", () => {
  const zipBuf = buildTestZip([
    { name: "index.html", data: Buffer.from("<html></html>") },
    {
      name: "assets/link.js",
      data: Buffer.from("/etc/passwd"),
      externalAttr: (0o120777 << 16) >>> 0
    }
  ]);
  expect(() =>
    extractZipBufferSafely(zipBuf, path.join(workDir, "dest"))
  ).toThrow(/Symlink/);
});

test("rejects corrupted CRC-32 checksums", () => {
  const zipBuf = buildTestZip([
    {
      name: "index.html",
      data: Buffer.from("<html></html>"),
      corruptCrc: true
    }
  ]);
  expect(() =>
    extractZipBufferSafely(zipBuf, path.join(workDir, "dest"))
  ).toThrow(/CRC-32/);
});

test("enforces max entry count and max uncompressed byte zip-bomb caps", () => {
  const many = buildTestZip([
    { name: "index.html", data: Buffer.from("<html></html>") },
    { name: "a.js", data: Buffer.from("a") },
    { name: "b.js", data: Buffer.from("b") }
  ]);
  expect(() =>
    extractZipBufferSafely(many, path.join(workDir, "dest1"), { maxEntries: 2 })
  ).toThrow(/maximum entry count/);

  const big = buildTestZip([
    { name: "index.html", data: Buffer.from("<html></html>") },
    { name: "bomb.txt", data: Buffer.alloc(64 * 1024, 0x41), method: 8 }
  ]);
  expect(() =>
    extractZipBufferSafely(big, path.join(workDir, "dest2"), {
      maxUncompressedBytes: 1024
    })
  ).toThrow(/uncompressed size exceeds limit/);
});

test("rejects bundles missing index.html", () => {
  const zipBuf = buildTestZip([
    { name: "assets/app.js", data: Buffer.from("console.log(1)") }
  ]);
  expect(() =>
    extractZipBufferSafely(zipBuf, path.join(workDir, "dest"))
  ).toThrow(/missing required index\.html/);
});
