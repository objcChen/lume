export const LUME_RELEASE_ORIGIN = "https://lume.objchen.cn";

export type LumePlatform = "android" | "androidNext" | "ios";

export type LumeRelease = {
  version: string;
  build: number;
  versionCode: number;
  path: string;
  size: number;
  sha256: string;
};

export function readLumeRelease(
  manifest: unknown,
  platform: LumePlatform,
  installedBuild: string
): LumeRelease | undefined {
  const current = Number(installedBuild);
  if (!/^\d+$/.test(installedBuild) || !Number.isSafeInteger(current))
    throw new Error("Invalid installed build number");
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    throw new Error("Invalid release manifest");

  const release = (manifest as Partial<Record<LumePlatform, LumeRelease>>)[
    platform
  ];
  if (release === undefined) return;
  const suffix = platform === "ios" ? "Unsigned.ipa" : "arm64.apk";
  if (
    !release ||
    typeof release.version !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(release.version) ||
    !Number.isSafeInteger(release.build) ||
    release.build < 1 ||
    !Number.isSafeInteger(release.versionCode) ||
    release.versionCode < 1 ||
    (platform === "ios" && release.versionCode !== release.build) ||
    !Number.isSafeInteger(release.size) ||
    release.size < 1 ||
    typeof release.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(release.sha256) ||
    release.path !== `/downloads/releases/Lume-${release.build}-${suffix}`
  )
    throw new Error("Invalid Lume release");

  return release.versionCode > current ? release : undefined;
}
