import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyEditorSourceTransition,
  createBuiltinEditorSourceState
} from "../../apps/mobile/app/utils/lume-ota.ts";

const BUILTIN_IOS = "build.bundle/index.html";
const OTA_URI_1 = "file:///var/mobile/Library/Application Support/lume-ota/editor/slots/a/index.html";
const OTA_READ_1 = "file:///var/mobile/Library/Application Support/lume-ota/editor/slots/a/";
const OTA_URI_2 = "file:///var/mobile/Library/Application Support/lume-ota/editor/slots/b/index.html";
const OTA_READ_2 = "file:///var/mobile/Library/Application Support/lume-ota/editor/slots/b/";

test("applies editor OTA immediately when idle and sets iOS read access dir", () => {
  const initial = createBuiltinEditorSourceState(BUILTIN_IOS);
  const next = applyEditorSourceTransition(initial, {
    type: "apply-ota",
    otaId: "ed-1",
    uri: OTA_URI_1,
    allowingReadAccessToURL: OTA_READ_1,
    currentlyEditing: false
  });

  assert.equal(next.isOta, true);
  assert.equal(next.otaId, "ed-1");
  assert.equal(next.uri, OTA_URI_1);
  assert.equal(next.allowingReadAccessToURL, OTA_READ_1);
  assert.equal(next.revision, 1);
  assert.equal(next.pendingSwap, null);

  // Re-applying identical active OTA is a no-op (no unnecessary WebView remount)
  const same = applyEditorSourceTransition(next, {
    type: "apply-ota",
    otaId: "ed-1",
    uri: OTA_URI_1,
    allowingReadAccessToURL: OTA_READ_1,
    currentlyEditing: false
  });
  assert.equal(same, next);
});

test("defers editor OTA swap while user is editing and flushes cleanly on editor exit", () => {
  const active = applyEditorSourceTransition(
    createBuiltinEditorSourceState(BUILTIN_IOS),
    {
      type: "apply-ota",
      otaId: "ed-1",
      uri: OTA_URI_1,
      allowingReadAccessToURL: OTA_READ_1,
      currentlyEditing: false
    }
  );

  // User is typing: must NOT change uri or bump revision yet
  const deferred = applyEditorSourceTransition(active, {
    type: "apply-ota",
    otaId: "ed-2",
    uri: OTA_URI_2,
    allowingReadAccessToURL: OTA_READ_2,
    currentlyEditing: true
  });
  assert.equal(deferred.uri, OTA_URI_1);
  assert.equal(deferred.otaId, "ed-1");
  assert.equal(deferred.revision, 1);
  assert.deepEqual(deferred.pendingSwap, {
    otaId: "ed-2",
    uri: OTA_URI_2,
    allowingReadAccessToURL: OTA_READ_2
  });

  // User exits editor -> flush pending swap
  const swapped = applyEditorSourceTransition(deferred, {
    type: "flush-pending"
  });
  assert.equal(swapped.uri, OTA_URI_2);
  assert.equal(swapped.allowingReadAccessToURL, OTA_READ_2);
  assert.equal(swapped.otaId, "ed-2");
  assert.equal(swapped.revision, 2);
  assert.equal(swapped.pendingSwap, null);
});

test("falls back to builtin editor on WebView error/timeout and blacklists failed otaId", () => {
  const active = applyEditorSourceTransition(
    createBuiltinEditorSourceState(BUILTIN_IOS),
    {
      type: "apply-ota",
      otaId: "ed-bad",
      uri: OTA_URI_1,
      allowingReadAccessToURL: OTA_READ_1,
      currentlyEditing: false
    }
  );

  const rolledBack = applyEditorSourceTransition(active, {
    type: "fallback-builtin",
    builtinUri: BUILTIN_IOS,
    failedOtaId: "ed-bad"
  });
  assert.equal(rolledBack.isOta, false);
  assert.equal(rolledBack.otaId, null);
  assert.equal(rolledBack.uri, BUILTIN_IOS);
  assert.equal(rolledBack.allowingReadAccessToURL, undefined);
  assert.equal(rolledBack.revision, 2);
  assert.deepEqual(rolledBack.failedOtaIds, ["ed-bad"]);

  // Attempting to re-apply the failed OTA ID is ignored (prevents crash/reload loop)
  const retrySame = applyEditorSourceTransition(rolledBack, {
    type: "apply-ota",
    otaId: "ed-bad",
    uri: OTA_URI_1,
    allowingReadAccessToURL: OTA_READ_1,
    currentlyEditing: false
  });
  assert.equal(retrySame, rolledBack);

  // A newer healthy OTA ID can still apply
  const upgraded = applyEditorSourceTransition(rolledBack, {
    type: "apply-ota",
    otaId: "ed-good",
    uri: OTA_URI_2,
    allowingReadAccessToURL: OTA_READ_2,
    currentlyEditing: false
  });
  assert.equal(upgraded.isOta, true);
  assert.equal(upgraded.otaId, "ed-good");
  assert.equal(upgraded.revision, 3);
});
