import { NativeModules, Platform } from "react-native";
import RNRestart from "react-native-restart";
import type { LumeOtaStatus, OtaTrackName } from "./lume-ota";

export type InstallOtaUpdateParams = {
  track: OtaTrackName;
  bundleId: string;
  version: string;
  zipPath: string;
  expectedSha256: string;
  expectedSize: number;
  signaturePayload: string;
  signatureBase64: string;
  keyId: string;
  minNativeBuild: number | null;
  maxNativeBuild: number | null;
  expectedHbcVersion: number | null;
  hydrateEmbeddedFonts: boolean;
};

export interface LumeOtaNativeModule {
  getStatus(): Promise<LumeOtaStatus>;
  verifySignature(
    payloadUtf8: string,
    signatureBase64: string,
    keyId: string
  ): Promise<boolean>;
  installUpdate(params: InstallOtaUpdateParams): Promise<LumeOtaStatus>;
  confirmBoot(track: OtaTrackName): Promise<LumeOtaStatus>;
  rollback(track: OtaTrackName, reason: string): Promise<LumeOtaStatus>;
  clearTrack(track: OtaTrackName, reason: string): Promise<LumeOtaStatus>;
  clearFailedIds(track: OtaTrackName): Promise<LumeOtaStatus>;
  setLastSeenRevision(revision: number): Promise<void>;
  reloadApp(mode: "process" | "host"): Promise<void>;
}

const rawNative = NativeModules.LumeOta as LumeOtaNativeModule | undefined;

export const isLumeOtaSupported = Boolean(
  rawNative &&
    typeof rawNative.getStatus === "function" &&
    typeof rawNative.installUpdate === "function" &&
    typeof rawNative.verifySignature === "function"
);

function requireNative(): LumeOtaNativeModule {
  if (!rawNative || !isLumeOtaSupported) {
    throw new Error("LumeOta native module is not available in this build");
  }
  return rawNative;
}

export const LumeOtaNative: LumeOtaNativeModule = {
  getStatus: () => requireNative().getStatus(),
  verifySignature: (payloadUtf8, signatureBase64, keyId) =>
    requireNative().verifySignature(payloadUtf8, signatureBase64, keyId),
  installUpdate: (params) => requireNative().installUpdate(params),
  confirmBoot: (track) => requireNative().confirmBoot(track),
  rollback: (track, reason) => requireNative().rollback(track, reason),
  clearTrack: (track, reason) => requireNative().clearTrack(track, reason),
  clearFailedIds: (track) => requireNative().clearFailedIds(track),
  setLastSeenRevision: (revision) =>
    requireNative().setLastSeenRevision(revision),
  reloadApp: async (mode) => {
    if (rawNative && typeof rawNative.reloadApp === "function") {
      await rawNative.reloadApp(mode);
      return;
    }
    RNRestart.restart();
  }
};

export function defaultReloadMode(): "process" | "host" {
  return Platform.OS === "android" ? "process" : "host";
}
