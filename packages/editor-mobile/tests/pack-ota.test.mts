import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  packEditorOta,
  shouldIncludeEditorOtaFile
} from "../scripts/pack-ota.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

async function createFixtureBundle(rootDir: string) {
  await mkdir(path.join(rootDir, "fonts"), { recursive: true });
  await mkdir(path.join(rootDir, "static", "js"), { recursive: true });
  await mkdir(path.join(rootDir, "static", "css"), { recursive: true });
  await mkdir(path.join(rootDir, "static", "media"), { recursive: true });

  await writeFile(path.join(rootDir, "index.html"), "<!doctype html><div id='root'></div>");
  await writeFile(path.join(rootDir, "fonts.css"), "@font-face{font-family:Inter;}");
  await writeFile(path.join(rootDir, "manifest.json"), "{}");
  await writeFile(path.join(rootDir, "placeholder.svg"), "<svg/>");
  await writeFile(path.join(rootDir, "asset-manifest.json"), "{}");
  await writeFile(path.join(rootDir, "robots.txt"), "User-agent: *");
  await writeFile(path.join(rootDir, "fonts", "Inter-Regular.ttf"), "FAKE_TTF_INTER");
  await writeFile(path.join(rootDir, "static", "js", "main.abc123.js"), "console.log('ok');");
  await writeFile(path.join(rootDir, "static", "js", "main.abc123.js.map"), "{}");
  await writeFile(path.join(rootDir, "static", "js", "main.abc123.js.LICENSE.txt"), "MIT");
  await writeFile(path.join(rootDir, "static", "css", "main.def456.css"), "body{margin:0}");
  await writeFile(path.join(rootDir, "static", "css", "main.def456.css.map"), "{}");
  await writeFile(path.join(rootDir, "static", "media", "hack-regular.111.ttf"), "FAKE_TTF_HACK");
}

test("shouldIncludeEditorOtaFile filters fonts, media, sourcemaps, and metadata cleanly", () => {
  assert.equal(shouldIncludeEditorOtaFile("index.html"), true);
  assert.equal(shouldIncludeEditorOtaFile("fonts.css"), true);
  assert.equal(shouldIncludeEditorOtaFile("static/js/main.abc.js"), true);
  assert.equal(shouldIncludeEditorOtaFile("static/css/main.abc.css"), true);

  assert.equal(shouldIncludeEditorOtaFile("fonts/Inter-Regular.ttf"), false);
  assert.equal(shouldIncludeEditorOtaFile("static/media/hack.ttf"), false);
  assert.equal(shouldIncludeEditorOtaFile("static/js/main.abc.js.map"), false);
  assert.equal(shouldIncludeEditorOtaFile("static/css/main.abc.css.map"), false);
  assert.equal(shouldIncludeEditorOtaFile("static/js/main.abc.js.LICENSE.txt"), false);
  assert.equal(shouldIncludeEditorOtaFile("asset-manifest.json"), false);
  assert.equal(shouldIncludeEditorOtaFile("robots.txt"), false);

  assert.equal(
    shouldIncludeEditorOtaFile("fonts/Inter-Regular.ttf", { includeFonts: true }),
    true
  );
  assert.equal(
    shouldIncludeEditorOtaFile("static/media/hack.ttf", { includeFonts: true }),
    true
  );
  assert.equal(
    shouldIncludeEditorOtaFile("static/js/main.abc.js.map", { includeFonts: true }),
    false
  );
});

test("packEditorOta produces deterministic valid zip excluding fonts by default", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "lume-editor-ota-test-"));
  try {
    const bundleDir = path.join(tmp, "build.bundle");
    await createFixtureBundle(bundleDir);

    const zip1 = path.join(tmp, "out1.zip");
    const zip2 = path.join(tmp, "out2.zip");
    const r1 = await packEditorOta({ sourceDir: bundleDir, outFile: zip1 });
    const r2 = await packEditorOta({ sourceDir: bundleDir, outFile: zip2 });

    assert.equal(r1.sha256, r2.sha256);
    assert.equal(r1.size, r2.size);
    assert.deepEqual(r1.excludedPaths, ["fonts/", "static/media/"]);
    assert.deepEqual(r1.files, [
      "fonts.css",
      "index.html",
      "manifest.json",
      "placeholder.svg",
      "static/css/main.def456.css",
      "static/js/main.abc123.js"
    ]);

    // Verify zip is readable by standard Python zipfile and passes CRC check
    const listed = execFileSync(
      "python3",
      [
        "-c",
        "import sys, zipfile, json; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps(z.namelist()))",
        zip1
      ],
      { encoding: "utf8" }
    );
    assert.deepEqual(JSON.parse(listed), r1.files);

    // --include-fonts includes fonts/ and static/media/
    const zipWithFonts = path.join(tmp, "with-fonts.zip");
    const rFonts = await packEditorOta({
      sourceDir: bundleDir,
      outFile: zipWithFonts,
      includeFonts: true
    });
    assert.deepEqual(rFonts.excludedPaths, []);
    assert.ok(rFonts.files.includes("fonts/Inter-Regular.ttf"));
    assert.ok(rFonts.files.includes("static/media/hack-regular.111.ttf"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("packEditorOta rejects bundle missing required entry files", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "lume-editor-ota-bad-"));
  try {
    await writeFile(path.join(tmp, "index.html"), "<html/>");
    await assert.rejects(
      () => packEditorOta({ sourceDir: tmp, outFile: path.join(tmp, "bad.zip") }),
      /missing required entry files/
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("packEditorOta packs real build.bundle under 3.5 MiB when present", async () => {
  const realBundle = path.join(pkgRoot, "build.bundle");
  let exists = false;
  try {
    exists = (await stat(realBundle)).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) return;

  const result = await packEditorOta({ sourceDir: realBundle });
  assert.ok(result.size > 100_000, "expected non-trivial editor bundle");
  assert.ok(
    result.size < 3.5 * 1024 * 1024,
    `expected slim editor OTA < 3.5 MiB, got ${(result.size / 1024 / 1024).toFixed(2)} MiB`
  );
  assert.deepEqual(result.excludedPaths, ["fonts/", "static/media/"]);
});
