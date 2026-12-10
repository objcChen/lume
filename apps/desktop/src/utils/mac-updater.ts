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

import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import {
  LUME_OTA_ORIGIN,
  compareSemver,
  verifyFileSha256AndSize
} from "./ota-verify";

const MAC_DMG_PATH_RE =
  /^\/downloads\/releases\/Lume-([1-9][0-9]*)-macOS-arm64\.dmg$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export const MacNativeReleaseSchema = z
  .object({
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    build: z.number().int().positive(),
    versionCode: z.number().int().positive().optional(),
    path: z.string().regex(MAC_DMG_PATH_RE),
    size: z.number().int().positive(),
    sha256: z.string().regex(SHA256_RE)
  })
  .superRefine((release, ctx) => {
    const match = MAC_DMG_PATH_RE.exec(release.path);
    if (!match || Number(match[1]) !== release.build) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "macOS DMG filename build number does not match release.build.",
        path: ["path"]
      });
    }
  });

export type MacNativeRelease = z.infer<typeof MacNativeReleaseSchema>;

export function isMacReleaseNewer(
  release: Pick<MacNativeRelease, "version" | "build">,
  currentVersion: string,
  currentBuild: number
): boolean {
  const cmp = compareSemver(release.version, currentVersion);
  if (cmp > 0) return true;
  if (cmp < 0) return false;
  return release.build > currentBuild;
}

export function parseMacNativeRelease(
  rawLatestJson: unknown
): MacNativeRelease | null {
  if (
    !rawLatestJson ||
    typeof rawLatestJson !== "object" ||
    Array.isArray(rawLatestJson)
  ) {
    throw new Error("Invalid Lume release manifest.");
  }
  const macos = (rawLatestJson as Record<string, unknown>).macos;
  if (macos === undefined || macos === null) return null;
  return MacNativeReleaseSchema.parse(macos);
}

export async function checkMacNativeRelease(options: {
  currentVersion: string;
  currentBuild: number;
  manifestUrl?: string;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<MacNativeRelease | null> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const manifestUrl =
    options.manifestUrl ?? `${LUME_OTA_ORIGIN}/downloads/latest.json`;

  const response = await fetchImpl(manifestUrl, {
    redirect: "error",
    headers: { "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(8_000)
  });
  if (!response.ok) {
    throw new Error(
      `Cannot load Lume macOS release manifest (HTTP ${response.status}).`
    );
  }
  const release = parseMacNativeRelease(await response.json());
  if (!release) return null;
  return isMacReleaseNewer(
    release,
    options.currentVersion,
    options.currentBuild
  )
    ? release
    : null;
}

export async function downloadMacDmg(options: {
  release: MacNativeRelease;
  tempDir: string;
  onProgress?: (percent: number) => void;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<string> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const { release, tempDir, onProgress } = options;
  const updatesDir = path.join(tempDir, "lume-updates");
  mkdirSync(updatesDir, { recursive: true });

  const fileName = path.basename(release.path);
  const targetPath = path.join(updatesDir, fileName);

  // Reuse cached DMG if already intact.
  if (
    existsSync(targetPath) &&
    (await verifyFileSha256AndSize(targetPath, release.sha256, release.size))
  ) {
    onProgress?.(100);
    return targetPath;
  }

  const tmpPath = `${targetPath}.part`;
  rmSync(tmpPath, { force: true });

  const url = `${LUME_OTA_ORIGIN}${release.path}`;
  try {
    const response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(600_000)
    });
    if (!response.ok || !response.body) {
      throw new Error(`DMG download failed with HTTP ${response.status}.`);
    }

    onProgress?.(0);
    let received = 0;
    const bodyStream = Readable.fromWeb(
      response.body as unknown as import("node:stream/web").ReadableStream
    );
    bodyStream.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (release.size > 0) {
        onProgress?.(Math.min(99, Math.round((received / release.size) * 100)));
      }
    });

    await pipeline(bodyStream, createWriteStream(tmpPath));

    const valid = await verifyFileSha256AndSize(
      tmpPath,
      release.sha256,
      release.size
    );
    if (!valid) {
      rmSync(tmpPath, { force: true });
      throw new Error("Downloaded macOS DMG failed SHA-256/size verification.");
    }

    rmSync(targetPath, { force: true });
    const { renameSync } = await import("node:fs");
    renameSync(tmpPath, targetPath);
    onProgress?.(100);
    return targetPath;
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}
