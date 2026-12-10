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

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;

export const DEFAULT_MAX_ZIP_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 150 * 1024 * 1024;
export const DEFAULT_MAX_ENTRY_COUNT = 2_000;

export interface ExtractZipOptions {
  maxZipBytes?: number;
  maxUncompressedBytes?: number;
  maxEntries?: number;
  requireIndexHtml?: boolean;
}

export interface ExtractZipResult {
  fileCount: number;
  totalBytes: number;
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(data: Uint8Array): number {
  const nativeCrc32 = (zlib as unknown as { crc32?: (buf: Uint8Array) => number })
    .crc32;
  if (typeof nativeCrc32 === "function") {
    return nativeCrc32(data) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateEntryPath(rawName: string): string {
  if (!rawName || rawName.includes("\0") || rawName.includes("\\")) {
    throw new Error(`Invalid ZIP entry path: ${JSON.stringify(rawName)}`);
  }
  if (rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Absolute ZIP entry path not allowed: ${rawName}`);
  }
  const trimmed = rawName.endsWith("/") ? rawName.slice(0, -1) : rawName;
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Unsafe ZIP entry path segment: ${rawName}`);
    }
  }
  return trimmed;
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let offset = buf.length - 22; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buf.length) {
        return offset;
      }
    }
  }
  return -1;
}

export function extractZipBufferSafely(
  buf: Buffer,
  destDir: string,
  options: ExtractZipOptions = {}
): ExtractZipResult {
  const maxZipBytes = options.maxZipBytes ?? DEFAULT_MAX_ZIP_BYTES;
  const maxUncompressedBytes =
    options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRY_COUNT;
  const requireIndexHtml = options.requireIndexHtml ?? true;

  if (buf.length < 22 || buf.length > maxZipBytes) {
    throw new Error(`Invalid ZIP archive size: ${buf.length}`);
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: EOCD record not found.");
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    entriesOnDisk !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("Unsupported multi-disk or ZIP64 archive.");
  }

  if (totalEntries > maxEntries) {
    throw new Error(
      `ZIP archive exceeds maximum entry count (${totalEntries} > ${maxEntries}).`
    );
  }

  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Corrupted ZIP central directory bounds.");
  }

  const resolvedDest = path.resolve(destDir);
  mkdirSync(resolvedDest, { recursive: true });

  let cursor = cdOffset;
  let fileCount = 0;
  let totalBytes = 0;
  const seenFiles = new Set<string>();

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error("Truncated ZIP central directory entry.");
    }
    if (buf.readUInt32LE(cursor) !== CD_SIGNATURE) {
      throw new Error("Invalid ZIP central directory signature.");
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdOffset + cdSize) {
      throw new Error("Truncated ZIP central directory entry metadata.");
    }

    if ((flags & 0x1) !== 0) {
      throw new Error("Encrypted ZIP entries are not supported.");
    }

    const unixMode = (externalAttr >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE) {
      throw new Error("Symlink entries are not allowed in OTA ZIP archives.");
    }

    const rawName = buf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
    cursor = entryEnd;

    const isDirectory = rawName.endsWith("/");
    if (isDirectory) {
      if (rawName !== "/") {
        const cleanDir = validateEntryPath(rawName);
        const dirPath = path.resolve(resolvedDest, cleanDir);
        if (!dirPath.startsWith(resolvedDest + path.sep)) {
          throw new Error(`ZIP directory escapes destination: ${rawName}`);
        }
        mkdirSync(dirPath, { recursive: true });
      }
      continue;
    }

    const cleanName = validateEntryPath(rawName);
    if (seenFiles.has(cleanName)) {
      throw new Error(`Duplicate ZIP entry not allowed: ${cleanName}`);
    }
    seenFiles.add(cleanName);

    if (totalBytes + uncompressedSize > maxUncompressedBytes) {
      throw new Error(
        `ZIP uncompressed size exceeds limit (${maxUncompressedBytes} bytes).`
      );
    }

    if (localHeaderOffset + 30 > buf.length) {
      throw new Error("Truncated ZIP local file header.");
    }
    if (buf.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE) {
      throw new Error("Invalid ZIP local file header signature.");
    }

    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length || dataEnd > cdOffset) {
      throw new Error(`Truncated ZIP data for entry: ${cleanName}`);
    }

    const compressedData = buf.subarray(dataStart, dataEnd);
    let extracted: Buffer;
    if (method === 0) {
      if (compressedSize !== uncompressedSize) {
        throw new Error(`Stored ZIP entry size mismatch: ${cleanName}`);
      }
      extracted = compressedData;
    } else if (method === 8) {
      const remainingBudget = maxUncompressedBytes - totalBytes;
      extracted = zlib.inflateRawSync(compressedData, {
        maxOutputLength: remainingBudget + 1
      });
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${method} for entry: ${cleanName}`
      );
    }

    if (extracted.length !== uncompressedSize) {
      throw new Error(
        `Decompressed size mismatch for ${cleanName} (${extracted.length} !== ${uncompressedSize}).`
      );
    }

    const actualCrc = computeCrc32(extracted);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC-32 mismatch for ${cleanName} (${actualCrc.toString(16)} !== ${expectedCrc.toString(16)}).`
      );
    }

    totalBytes += extracted.length;
    if (totalBytes > maxUncompressedBytes) {
      throw new Error(
        `ZIP uncompressed size exceeds limit (${maxUncompressedBytes} bytes).`
      );
    }

    const targetPath = path.resolve(resolvedDest, cleanName);
    if (!targetPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`ZIP entry escapes destination: ${cleanName}`);
    }

    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, extracted);
    fileCount += 1;
  }

  if (requireIndexHtml) {
    const indexPath = path.join(resolvedDest, "index.html");
    let st;
    try {
      st = statSync(indexPath);
    } catch {
      throw new Error("OTA bundle archive is missing required index.html.");
    }
    if (!st.isFile() || st.size === 0) {
      throw new Error("OTA bundle index.html is empty or not a file.");
    }
  }

  return { fileCount, totalBytes };
}

export function extractZipSafely(
  zipPath: string,
  destDir: string,
  options: ExtractZipOptions = {}
): ExtractZipResult {
  const maxZipBytes = options.maxZipBytes ?? DEFAULT_MAX_ZIP_BYTES;
  const st = statSync(zipPath);
  if (!st.isFile() || st.size < 22 || st.size > maxZipBytes) {
    throw new Error(`Invalid ZIP file size at ${zipPath}: ${st.size}`);
  }
  const buf = readFileSync(zipPath);
  return extractZipBufferSafely(buf, destDir, options);
}
