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

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

export const DEFAULT_EXCLUDED_DIRS = ["fonts/", "static/media/"];
const ALWAYS_EXCLUDED_FILES = new Set([
  "asset-manifest.json",
  "robots.txt"
]);

function normalizeZipPath(relPath) {
  return relPath.split(path.sep).join("/");
}

export function shouldIncludeEditorOtaFile(relPath, { includeFonts = false } = {}) {
  const normalized = normalizeZipPath(relPath).replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) return false;
  if (ALWAYS_EXCLUDED_FILES.has(normalized)) return false;
  if (normalized.endsWith(".map") || normalized.endsWith(".LICENSE.txt")) {
    return false;
  }
  if (!includeFonts) {
    for (const prefix of DEFAULT_EXCLUDED_DIRS) {
      if (normalized.startsWith(prefix)) return false;
    }
  }
  return true;
}

async function collectFiles(rootDir, currentDir = rootDir, results = []) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(rootDir, fullPath, results);
    } else if (entry.isFile()) {
      results.push({
        fullPath,
        relPath: normalizeZipPath(path.relative(rootDir, fullPath))
      });
    }
  }
  return results;
}

/**
 * Deterministic ZIP writer (DEFLATE level 9, sorted entries, fixed DOS timestamp 1980-01-01).
 */
export function buildDeterministicZip(entries) {
  const sorted = [...entries].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS time (00:00:00) and date (1980-01-01)
  const dosTime = 0;
  const dosDate = (1 << 5) | 1;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = entry.data;
    const compressed = deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const body = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header sig
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir sig
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix + version 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export async function packEditorOta({
  sourceDir,
  outFile,
  includeFonts = false
}) {
  const srcStat = await stat(sourceDir);
  if (!srcStat.isDirectory()) {
    throw new Error(`Editor bundle directory not found: ${sourceDir}`);
  }

  const allFiles = await collectFiles(sourceDir);
  const selected = allFiles.filter((f) =>
    shouldIncludeEditorOtaFile(f.relPath, { includeFonts })
  );

  const hasIndexHtml = selected.some((f) => f.relPath === "index.html");
  const hasMainJs = selected.some(
    (f) => f.relPath.startsWith("static/js/main.") && f.relPath.endsWith(".js")
  );
  if (!hasIndexHtml || !hasMainJs) {
    throw new Error(
      `Editor bundle in ${sourceDir} is missing required entry files (index.html / static/js/main.*.js)`
    );
  }

  const entries = await Promise.all(
    selected.map(async (f) => ({
      name: f.relPath,
      data: await readFile(f.fullPath)
    }))
  );

  const zipBuffer = buildDeterministicZip(entries);
  const sha256 = createHash("sha256").update(zipBuffer).digest("hex");
  const excludedPaths = includeFonts ? [] : [...DEFAULT_EXCLUDED_DIRS];

  if (outFile) {
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, zipBuffer);
  }

  return {
    outFile: outFile ?? null,
    size: zipBuffer.length,
    sha256,
    fileCount: entries.length,
    excludedPaths,
    files: entries.map((e) => e.name)
  };
}

function parseCliArgs(argv) {
  const pkgRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    ".."
  );
  const opts = {
    sourceDir: path.join(pkgRoot, "build.bundle"),
    outFile: path.join(pkgRoot, "editor-ota.zip"),
    includeFonts: false,
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--source" && argv[i + 1]) {
      opts.sourceDir = path.resolve(argv[++i]);
    } else if (arg === "--out" && argv[i + 1]) {
      opts.outFile = path.resolve(argv[++i]);
    } else if (arg === "--include-fonts") {
      opts.includeFonts = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/pack-ota.mjs [--source build.bundle] [--out editor-ota.zip] [--include-fonts] [--json]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = await packEditorOta(opts);
  if (opts.json) {
    console.log(
      JSON.stringify({
        outFile: result.outFile,
        size: result.size,
        sha256: result.sha256,
        fileCount: result.fileCount,
        excludedPaths: result.excludedPaths
      })
    );
  } else {
    console.log(
      `Packed editor OTA: ${result.outFile} (${(result.size / 1024 / 1024).toFixed(2)} MiB, ${result.fileCount} files, sha256=${result.sha256})`
    );
  }
}
