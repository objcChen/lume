import assert from "node:assert/strict";
import test from "node:test";
import { isSharingRequest } from "../../apps/desktop/src/api/sharing-path.ts";

const share = "/12345678-1234-4123-8123-123456789abc";
const entry = `${share}/entries/note_1`;

test("desktop sharing bridge allows only protocol routes and methods", () => {
  for (const path of ["", "/identity/hugo", entry, `${entry}/updates?after=0`])
    assert.equal(isSharingRequest("GET", path), true, path);
  for (const path of [
    "/identity",
    share,
    `${share}/members/hugo`,
    entry,
    `${entry}/editing`,
    `${entry}/updates${share}`
  ])
    assert.equal(isSharingRequest("PUT", path), true, path);
  for (const [method, path] of [
    ["PUT", ""],
    ["DELETE", entry],
    ["GET", `${entry}/updates?after=0&unexpected=1`],
    ["GET", `${entry}/\n`],
    ["PUT", `${share}/members/../hugo`],
    ["GET", "//other.example/"],
    ["PUT", `${entry}/updates/0000-0000-0000-0000`]
  ])
    assert.equal(isSharingRequest(method, path), false, path);
});

test("poll acknowledgement retains updates queued after the poll started", async () => {
  const { retainPendingUpdates } = await import(
    "../../apps/web/src/components/shared-notes/pending-updates.ts"
  );
  const posted = { id: "posted", cipher: "encrypted-1" };
  const waiting = { id: "waiting", cipher: "encrypted-2" };
  const newEdit = { id: "new", cipher: "encrypted-3" };
  assert.deepEqual(
    retainPendingUpdates(
      [posted, waiting],
      [waiting],
      [posted, waiting, newEdit]
    ),
    [waiting, newEdit]
  );
});
