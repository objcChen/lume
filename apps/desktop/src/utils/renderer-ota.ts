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

import crypto from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BrowserWindow } from "electron";
import { z } from "zod";
import {
  DESKTOP_NATIVE_FINGERPRINT,
  EvaluateDesktopOtaDecision,
  LUME_OTA_ORIGIN,
  OTA_PUBLIC_KEYS,
  OtaEnvelope,
  OtaRendererBundle,
  evaluateDesktopOta,
  parseAndVerifyOtaEnvelope,
  resolveOtaDownloadUrl,
  verifyFileSha256AndSize
} from "./ota-verify";
import { extractZipSafely } from "./ota-zip";

export const OTA_BOOT_TIMEOUT_MS = 15_000;
const MAX_FAILED_IDS = 20;

const SlotNameSchema = z.enum(["a", "b"]);
export type SlotName = z.infer<typeof SlotNameSchema>;

const SlotMetaSchema = z.object({
  slot: SlotNameSchema,
  otaId: z.string().min(1),
  version: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  installedAt: z.string().min(1),
  nativeVersion: z.string().min(1),
  nativeBuild: z.number().int().nonnegative(),
  notes: z.string().optional().default("")
});
export type SlotMeta = z.infer<typeof SlotMetaSchema>;

const ActiveSlotSchema = SlotMetaSchema.extend({
  status: z.enum(["pending", "verified"]),
  bootAttempts: z.number().int().nonnegative()
});
export type ActiveSlotMeta = z.infer<typeof ActiveSlotSchema>;

const RendererOtaStateSchema = z.object({
  schemaVersion: z.literal(1),
  nativeVersion: z.string().min(1),
  nativeBuild: z.number().int().nonnegative(),
  lastSeenRevision: z.number().int().nonnegative().default(0),
  active: ActiveSlotSchema.nullable().default(null),
  previous: SlotMetaSchema.nullable().default(null),
  staged: SlotMetaSchema.nullable().default(null),
  failedIds: z.array(z.string()).default([]),
  lastRollbackReason: z.string().optional(),
  lastCheckedAt: z.string().optional()
});
export type RendererOtaState = z.infer<typeof RendererOtaStateSchema>;

export interface RendererOtaPublicStatus {
  nativeVersion: string;
  nativeBuild: number;
  nativeFingerprint: string;
  activeOtaId: string | null;
  activeVersion: string | null;
  activeStatus: "builtin" | "pending" | "verified";
  stagedOtaId: string | null;
  stagedVersion: string | null;
  stagedNotes: string | null;
  lastRollbackReason: string | null;
  lastCheckedAt: string | null;
  lastSeenRevision: number;
}

export interface RendererOtaManagerOptions {
  userDataDir: string;
  nativeVersion: string;
  nativeBuild: number;
  platform?: NodeJS.Platform;
  nativeFingerprint?: string;
  channel?: "stable" | "canary";
  manifestUrl?: string;
  publicKeys?: Readonly<Record<string, string>>;
  fetchImpl?: typeof globalThis.fetch;
  bootTimeoutMs?: number;
}

export interface OtaCheckOutcome {
  decision: EvaluateDesktopOtaDecision;
  rolledBack: boolean;
  activeRoot: string | null;
}

export class RendererOtaManager {
  private readonly rootDir: string;
  private readonly slotsDir: string;
  private readonly stagingDir: string;
  private readonly statePath: string;
  private readonly nativeVersion: string;
  private readonly nativeBuild: number;
  private readonly platform: NodeJS.Platform;
  private readonly nativeFingerprint: string;
  private readonly manifestUrl: string;
  private readonly publicKeys: Readonly<Record<string, string>>;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly bootTimeoutMs: number;

  private state: RendererOtaState;
  private watchdogCleanup: (() => void) | null = null;
  private pendingBundle: OtaRendererBundle | null = null;
  private downloading = false;

  constructor(options: RendererOtaManagerOptions) {
    this.rootDir = path.join(options.userDataDir, "lume-ota", "renderer");
    this.slotsDir = path.join(this.rootDir, "slots");
    this.stagingDir = path.join(this.rootDir, "staging");
    this.statePath = path.join(this.rootDir, "state.json");
    this.nativeVersion = options.nativeVersion;
    this.nativeBuild = options.nativeBuild;
    this.platform = options.platform ?? process.platform;
    this.nativeFingerprint =
      options.nativeFingerprint ?? DESKTOP_NATIVE_FINGERPRINT;
    const channel = options.channel ?? "stable";
    this.manifestUrl =
      options.manifestUrl ??
      (channel === "stable"
        ? `${LUME_OTA_ORIGIN}/downloads/ota/latest.json`
        : `${LUME_OTA_ORIGIN}/downloads/ota/${channel}/latest.json`);
    this.publicKeys = options.publicKeys ?? OTA_PUBLIC_KEYS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.bootTimeoutMs = options.bootTimeoutMs ?? OTA_BOOT_TIMEOUT_MS;
    this.state = this.createEmptyState(0);
  }

  private createEmptyState(lastSeenRevision: number): RendererOtaState {
    return {
      schemaVersion: 1,
      nativeVersion: this.nativeVersion,
      nativeBuild: this.nativeBuild,
      lastSeenRevision,
      active: null,
      previous: null,
      staged: null,
      failedIds: []
    };
  }

  getSlotDir(slot: SlotName): string {
    return path.join(this.slotsDir, slot);
  }

  private slotIsValid(slot: SlotName): boolean {
    const indexPath = path.join(this.getSlotDir(slot), "index.html");
    try {
      const st = statSync(indexPath);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  private persistState(): void {
    mkdirSync(this.rootDir, { recursive: true });
    const tmp = `${this.statePath}.${process.pid}.${crypto
      .randomBytes(4)
      .toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    renameSync(tmp, this.statePath);
  }

  private loadStateFromDisk(): RendererOtaState | null {
    if (!existsSync(this.statePath)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8"));
      return RendererOtaStateSchema.parse(raw);
    } catch (err) {
      console.error("[RendererOTA] Failed to parse state.json, resetting:", err);
      return null;
    }
  }

  private recordFailedId(id: string): void {
    if (!this.state.failedIds.includes(id)) {
      this.state.failedIds.push(id);
      if (this.state.failedIds.length > MAX_FAILED_IDS) {
        this.state.failedIds = this.state.failedIds.slice(-MAX_FAILED_IDS);
      }
    }
  }

  private stripActiveMeta(active: ActiveSlotMeta): SlotMeta {
    return {
      slot: active.slot,
      otaId: active.otaId,
      version: active.version,
      sha256: active.sha256,
      installedAt: active.installedAt,
      nativeVersion: active.nativeVersion,
      nativeBuild: active.nativeBuild,
      notes: active.notes
    };
  }

  /**
   * Must be called during app startup BEFORE registerProtocol() and createWindow().
   * Returns the active OTA renderer directory, or null to serve built-in app.asar.
   */
  init(): string | null {
    mkdirSync(this.rootDir, { recursive: true });
    rmSync(this.stagingDir, { recursive: true, force: true });

    const loaded = this.loadStateFromDisk();
    if (!loaded) {
      this.state = this.createEmptyState(0);
      rmSync(this.slotsDir, { recursive: true, force: true });
      this.persistState();
      return null;
    }

    // Native app upgraded or downgraded -> built-in app.asar takes precedence.
    if (
      loaded.nativeVersion !== this.nativeVersion ||
      loaded.nativeBuild !== this.nativeBuild
    ) {
      console.info(
        `[RendererOTA] Native shell changed (${loaded.nativeVersion}#${loaded.nativeBuild} -> ${this.nativeVersion}#${this.nativeBuild}); purging OTA slots.`
      );
      rmSync(this.slotsDir, { recursive: true, force: true });
      this.state = this.createEmptyState(loaded.lastSeenRevision);
      this.persistState();
      return null;
    }

    this.state = loaded;

    // Promote staged OTA on cold start.
    if (this.state.staged) {
      if (this.slotIsValid(this.state.staged.slot)) {
        if (this.state.active?.status === "verified") {
          this.state.previous = this.stripActiveMeta(this.state.active);
        }
        this.state.active = {
          ...this.state.staged,
          status: "pending",
          bootAttempts: 0
        };
      }
      this.state.staged = null;
    }

    // Validate active slot & detect unconfirmed boot / crash-loop.
    if (this.state.active) {
      if (!this.slotIsValid(this.state.active.slot)) {
        this.rollbackInternal("missing-slot-files", "previous");
      } else if (this.state.active.status === "pending") {
        this.state.active.bootAttempts += 1;
        if (this.state.active.bootAttempts > 1) {
          console.warn(
            `[RendererOTA] Unconfirmed boot detected for ${this.state.active.otaId} (attempt ${this.state.active.bootAttempts}); rolling back.`
          );
          this.rollbackInternal("unconfirmed-boot", "previous");
        }
      }
    }

    this.persistState();
    return this.getActiveRoot();
  }

  getActiveRoot(): string | null {
    if (!this.state.active) return null;
    return this.slotIsValid(this.state.active.slot)
      ? this.getSlotDir(this.state.active.slot)
      : null;
  }

  getState(): Readonly<RendererOtaState> {
    return this.state;
  }

  getPendingBundle(): OtaRendererBundle | null {
    return this.pendingBundle;
  }

  getStatus(): RendererOtaPublicStatus {
    return {
      nativeVersion: this.nativeVersion,
      nativeBuild: this.nativeBuild,
      nativeFingerprint: this.nativeFingerprint,
      activeOtaId: this.state.active?.otaId ?? null,
      activeVersion: this.state.active?.version ?? null,
      activeStatus: this.state.active ? this.state.active.status : "builtin",
      stagedOtaId: this.state.staged?.otaId ?? null,
      stagedVersion: this.state.staged?.version ?? null,
      stagedNotes: this.state.staged?.notes ?? null,
      lastRollbackReason: this.state.lastRollbackReason ?? null,
      lastCheckedAt: this.state.lastCheckedAt ?? null,
      lastSeenRevision: this.state.lastSeenRevision
    };
  }

  isPendingConfirmation(): boolean {
    return this.state.active?.status === "pending";
  }

  async fetchAndVerifyManifest(): Promise<OtaEnvelope> {
    const response = await this.fetchImpl(this.manifestUrl, {
      redirect: "error",
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(12_000)
    });
    if (!response.ok) {
      throw new Error(`OTA manifest request failed with HTTP ${response.status}.`);
    }
    const raw = await response.json();
    return parseAndVerifyOtaEnvelope(raw, this.publicKeys);
  }

  async checkForUpdate(): Promise<OtaCheckOutcome> {
    const envelope = await this.fetchAndVerifyManifest();
    return this.evaluateManifest(envelope);
  }

  evaluateManifest(envelope: OtaEnvelope): OtaCheckOutcome {
    const decision = evaluateDesktopOta({
      envelope,
      platform: this.platform,
      currentAppVersion: this.nativeVersion,
      currentNativeBuild: this.nativeBuild,
      currentFingerprint: this.nativeFingerprint,
      lastSeenRevision: this.state.lastSeenRevision,
      activeOtaId: this.state.active?.otaId ?? null,
      stagedOtaId: this.state.staged?.otaId ?? null,
      failedIds: this.state.failedIds,
      publicKeys: this.publicKeys
    });

    this.state.lastCheckedAt = new Date().toISOString();

    if (decision.action === "reject") {
      this.persistState();
      return {
        decision,
        rolledBack: false,
        activeRoot: this.getActiveRoot()
      };
    }

    if (decision.revision > this.state.lastSeenRevision) {
      this.state.lastSeenRevision = decision.revision;
    }

    let rolledBack = false;
    if (decision.action === "rollback") {
      this.pendingBundle = null;
      this.rollbackInternal(decision.reason, "builtin");
      rolledBack = true;
    } else if (decision.action === "update") {
      this.pendingBundle = decision.bundle;
    } else {
      this.pendingBundle = null;
    }

    this.persistState();
    return {
      decision,
      rolledBack,
      activeRoot: this.getActiveRoot()
    };
  }

  async downloadAndStage(
    bundle?: OtaRendererBundle,
    onProgress?: (percent: number) => void
  ): Promise<SlotMeta> {
    const target = bundle ?? this.pendingBundle;
    if (!target) {
      throw new Error("No renderer OTA bundle is available to download.");
    }
    if (this.downloading) {
      throw new Error("An OTA download is already in progress.");
    }

    this.downloading = true;
    mkdirSync(this.stagingDir, { recursive: true });
    mkdirSync(this.slotsDir, { recursive: true });

    const token = crypto.randomBytes(6).toString("hex");
    const zipPath = path.join(this.stagingDir, `bundle-${token}.zip`);
    const extractDir = path.join(this.stagingDir, `extract-${token}`);

    try {
      const url = resolveOtaDownloadUrl(target.path);
      const response = await this.fetchImpl(url, {
        redirect: "error",
        signal: AbortSignal.timeout(120_000)
      });
      if (!response.ok || !response.body) {
        throw new Error(
          `OTA bundle download failed with HTTP ${response.status}.`
        );
      }

      onProgress?.(0);
      let received = 0;
      const bodyStream = Readable.fromWeb(
        response.body as unknown as import("node:stream/web").ReadableStream
      );
      bodyStream.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (target.size > 0) {
          onProgress?.(Math.min(99, Math.round((received / target.size) * 100)));
        }
      });

      await pipeline(bodyStream, createWriteStream(zipPath));

      const valid = await verifyFileSha256AndSize(
        zipPath,
        target.sha256,
        target.size
      );
      if (!valid) {
        throw new Error("Downloaded OTA bundle failed SHA-256/size verification.");
      }

      extractZipSafely(zipPath, extractDir, { requireIndexHtml: true });

      const targetSlot: SlotName = this.state.active?.slot === "a" ? "b" : "a";
      const slotDest = this.getSlotDir(targetSlot);
      rmSync(slotDest, { recursive: true, force: true });
      renameSync(extractDir, slotDest);

      const meta: SlotMeta = {
        slot: targetSlot,
        otaId: target.id,
        version: target.version,
        sha256: target.sha256,
        installedAt: new Date().toISOString(),
        nativeVersion: this.nativeVersion,
        nativeBuild: this.nativeBuild,
        notes: target.notes ?? ""
      };

      this.state.staged = meta;
      this.pendingBundle = null;
      this.persistState();
      onProgress?.(100);
      return meta;
    } finally {
      this.downloading = false;
      rmSync(zipPath, { force: true });
      rmSync(extractDir, { recursive: true, force: true });
    }
  }

  /**
   * Promotes a staged OTA slot into active (status: "pending", bootAttempts: 1)
   * so the caller can swap protocol root, clear cache, arm watchdog, and reload.
   */
  applyStaged(): string | null {
    if (!this.state.staged) return null;
    if (!this.slotIsValid(this.state.staged.slot)) {
      this.state.staged = null;
      this.persistState();
      return null;
    }
    if (this.state.active?.status === "verified") {
      this.state.previous = this.stripActiveMeta(this.state.active);
    }
    this.state.active = {
      ...this.state.staged,
      status: "pending",
      bootAttempts: 1
    };
    this.state.staged = null;
    this.persistState();
    return this.getActiveRoot();
  }

  confirmBoot(otaId?: string): boolean {
    if (!this.state.active) {
      this.disarmBootWatchdog();
      return false;
    }
    if (otaId && this.state.active.otaId !== otaId) {
      return false;
    }
    if (this.state.active.status === "pending") {
      this.state.active.status = "verified";
      this.state.active.bootAttempts = 0;
      this.persistState();
    }
    this.disarmBootWatchdog();
    return true;
  }

  rollback(
    reason: string,
    target: "previous" | "builtin" = "previous"
  ): string | null {
    this.disarmBootWatchdog();
    this.rollbackInternal(reason, target);
    this.persistState();
    return this.getActiveRoot();
  }

  private rollbackInternal(
    reason: string,
    target: "previous" | "builtin"
  ): void {
    if (this.state.active) {
      this.recordFailedId(this.state.active.otaId);
    }
    if (
      target === "previous" &&
      this.state.previous &&
      this.slotIsValid(this.state.previous.slot)
    ) {
      this.state.active = {
        ...this.state.previous,
        status: "verified",
        bootAttempts: 0
      };
      this.state.previous = null;
    } else {
      this.state.active = null;
      this.state.previous = null;
      this.state.staged = null;
    }
    this.state.lastRollbackReason = reason;
  }

  disarmBootWatchdog(): void {
    if (this.watchdogCleanup) {
      this.watchdogCleanup();
      this.watchdogCleanup = null;
    }
  }

  armBootWatchdog(
    win: BrowserWindow,
    protocolUrl: string,
    onRollback: (newRoot: string | null, reason: string) => void
  ): void {
    this.disarmBootWatchdog();
    if (!this.isPendingConfirmation()) return;

    let settled = false;
    const trigger = (reason: string) => {
      if (settled || !this.isPendingConfirmation()) return;
      settled = true;
      this.disarmBootWatchdog();
      console.warn(`[RendererOTA] Boot watchdog triggered (${reason}); rolling back.`);
      const newRoot = this.rollback(reason, "previous");
      onRollback(newRoot, reason);
    };

    const timer = setTimeout(() => trigger("boot-timeout"), this.bootTimeoutMs);

    const onDidFailLoad = (
      _event: Electron.Event,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean
    ) => {
      // -3 is ERR_ABORTED (harmless navigation cancel)
      if (!isMainFrame || errorCode === -3) return;
      if (!validatedURL.startsWith(protocolUrl)) return;
      trigger(`did-fail-load:${errorDescription || errorCode}`);
    };

    const onRenderProcessGone = (
      _event: Electron.Event,
      details: Electron.RenderProcessGoneDetails
    ) => {
      if (details.reason === "clean-exit") return;
      trigger(`render-process-gone:${details.reason}`);
    };

    win.webContents.on("did-fail-load", onDidFailLoad);
    win.webContents.on("render-process-gone", onRenderProcessGone);

    this.watchdogCleanup = () => {
      clearTimeout(timer);
      if (!win.isDestroyed()) {
        win.webContents.removeListener("did-fail-load", onDidFailLoad);
        win.webContents.removeListener(
          "render-process-gone",
          onRenderProcessGone
        );
      }
    };
  }
}

export function getDesktopBuildNumber(): number {
  return typeof DESKTOP_BUILD_NUMBER === "number" &&
    Number.isFinite(DESKTOP_BUILD_NUMBER)
    ? DESKTOP_BUILD_NUMBER
    : 241;
}

let singleton: RendererOtaManager | null = null;

export function getRendererOtaManager(options?: {
  userDataDir: string;
  nativeVersion: string;
  nativeBuild?: number;
  channel?: "stable" | "canary";
}): RendererOtaManager {
  if (!singleton) {
    if (!options) {
      throw new Error("RendererOtaManager has not been initialized.");
    }
    singleton = new RendererOtaManager({
      userDataDir: options.userDataDir,
      nativeVersion: options.nativeVersion,
      nativeBuild: options.nativeBuild ?? getDesktopBuildNumber(),
      channel: options.channel
    });
  }
  return singleton;
}
