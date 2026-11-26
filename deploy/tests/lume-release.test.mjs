import { test } from "node:test";
import assert from "node:assert/strict";
import { readLumeRelease } from "../../apps/mobile/app/utils/lume-release.ts";

const android = {
  version: "3.4.16",
  build: 3130,
  versionCode: 3148858,
  path: "/downloads/releases/Lume-3130-arm64.apk",
  size: 123,
  sha256: "f".repeat(64)
};
const ios = {
  ...android,
  build: 2211,
  versionCode: 2211,
  path: "/downloads/releases/Lume-2211-Unsigned.ipa"
};

test("selects a newer build for the current platform", () => {
  assert.deepEqual(
    readLumeRelease({ android, ios }, "android", "3148857"),
    android
  );
  assert.deepEqual(readLumeRelease({ android, ios }, "ios", "2210"), ios);
  assert.equal(readLumeRelease({ android }, "android", "3148858"), undefined);
  assert.equal(readLumeRelease({ android }, "android", "3148859"), undefined);
});

test("rejects malformed releases and external or ambiguous paths", () => {
  for (const change of [
    { sha256: "12" },
    { size: 0 },
    { versionCode: "3148858" },
    { build: 3131 },
    { path: "https://unexpected.example/test.apk" },
    { path: "/downloads/releases/Lume-3130-arm64.apk?x=1" },
    { path: ios.path }
  ]) {
    assert.throws(() =>
      readLumeRelease({ android: { ...android, ...change } }, "android", "3148857")
    );
  }
  assert.throws(() => readLumeRelease(null, "android", "3148857"));
  assert.throws(() => readLumeRelease({ android }, "android", "3129beta"));
});
