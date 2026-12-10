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

import { net, protocol } from "electron";
import { isDevelopment } from "./index";
import { createReadStream, realpathSync, statSync } from "node:fs";
import path, { extname } from "node:path";
import { URL } from "node:url";

const fileMime: { getType(name: string): string | null } = require("mime/lite");

const BASE_PATH = isDevelopment() ? "../public" : "";
const HOSTNAME = "lume.localhost";
const SCHEME = "https";
const PROTOCOL_URL = `${SCHEME}://${HOSTNAME}/`;

const MIME_OVERRIDES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  js: "application/javascript; charset=utf-8",
  mjs: "application/javascript; charset=utf-8",
  cjs: "application/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  wasm: "application/wasm",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml"
};

const BLOCKED_FILENAMES = new Set([
  "electron.js",
  "preload.js",
  "package.json"
]);

const HASHED_ASSET_RE = /^\/assets\/.+-[0-9a-fA-F]{8,16}\.[0-9A-Za-z]+$/;

let activeRendererRoot: string | null = null;

export function setActiveRendererRoot(dir: string | null): void {
  activeRendererRoot = dir ? path.resolve(dir) : null;
}

export function getActiveRendererRoot(): string | null {
  return activeRendererRoot;
}

export function getMimeType(filePath: string): string {
  const ext = extname(filePath).replace(/^\./, "").toLowerCase();
  if (MIME_OVERRIDES[ext]) return MIME_OVERRIDES[ext];
  return fileMime.getType(filePath) || "application/octet-stream";
}

export interface ResolvedProtocolAsset {
  filePath: string;
  mimeType: string;
  cacheControl: string;
  isHtmlFallback: boolean;
}

/**
 * Pure, testable path resolver with traversal, symlink, and main-process file blocking.
 * Returns null if the request path is invalid, blocked, or missing.
 */
export function resolveProtocolAssetPath(
  rootDir: string,
  rawPathname: string
): ResolvedProtocolAsset | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }

  if (decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }

  const normalizedUrlPath = decoded.startsWith("/") ? decoded : `/${decoded}`;
  const rawSegments = normalizedUrlPath.split("/");
  if (rawSegments.some((seg) => seg === "..")) {
    return null;
  }

  const loadIndex =
    normalizedUrlPath === "/" || !extname(normalizedUrlPath);
  const relativeTarget = loadIndex ? "index.html" : normalizedUrlPath.slice(1);
  const baseName = path.basename(relativeTarget).toLowerCase();

  if (BLOCKED_FILENAMES.has(baseName) || baseName.endsWith(".map")) {
    return null;
  }

  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, relativeTarget);
  if (
    candidate !== resolvedRoot &&
    !candidate.startsWith(resolvedRoot + path.sep)
  ) {
    return null;
  }

  let st;
  try {
    st = statSync(candidate);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  // Defeat symlink escapes out of the active renderer root.
  // Skip realpath check inside Electron's virtual .asar archive where realpath
  // semantics are governed by Electron's asar fs wrapper.
  if (!resolvedRoot.includes(".asar")) {
    try {
      const realRoot = realpathSync(resolvedRoot);
      const realFile = realpathSync(candidate);
      if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
        return null;
      }
    } catch {
      return null;
    }
  }

  const cacheControl =
    !loadIndex && HASHED_ASSET_RE.test(normalizedUrlPath)
      ? "public, max-age=31536000, immutable"
      : "no-store";

  return {
    filePath: candidate,
    mimeType: getMimeType(candidate),
    cacheControl,
    isHtmlFallback: loadIndex
  };
}

function getEffectiveRootDir(): string {
  if (activeRendererRoot) return activeRendererRoot;
  return path.resolve(__dirname, BASE_PATH);
}

function registerProtocol(initialRendererRoot?: string | null) {
  if (initialRendererRoot !== undefined) {
    setActiveRendererRoot(initialRendererRoot);
  }
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    if (shouldInterceptRequest(url)) {
      const resolved = resolveProtocolAssetPath(
        getEffectiveRootDir(),
        url.pathname
      );
      if (!resolved) {
        return new Response(undefined, {
          status: 404,
          statusText: "FILE_NOT_FOUND",
          headers: { "Cache-Control": "no-store" }
        });
      }
      return new Response(createReadStream(resolved.filePath) as any, {
          headers: {
            "Content-Type": resolved.mimeType,
            "Cache-Control": resolved.cacheControl
          }
        }
      );
    } else {
      const requestHeaders = new Headers(request.headers);
      if (!requestHeaders.has("referer"))
        requestHeaders.set("referer", PROTOCOL_URL);
      return await net.fetch(
        new Request(request, {
          headers: requestHeaders
        }),
        {
          bypassCustomProtocolHandlers: true
        }
      );
    }
  });
  console.info(
    `${SCHEME} protocol interception registered (root=${
      activeRendererRoot ? "ota" : "builtin"
    })`
  );
}

const bypassedRoutes: string[] = [];
function shouldInterceptRequest(url: URL) {
  const shouldIntercept = url.hostname === HOSTNAME;
  return shouldIntercept && !bypassedRoutes.includes(url.pathname);
}

export { registerProtocol, PROTOCOL_URL };
