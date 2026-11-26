import assert from "node:assert/strict";
import test from "node:test";
import { readSessionMessage } from "./session.js";

const origin = "https://notes.example.test";
const host = {};
const session = { type: "family-session", subject: "account-a", token: "short-lived" };

test("accepts sessions only from the embedding origin and window", () => {
  assert.deepEqual(readSessionMessage({ data: session, origin, source: host }, origin, host), session);
  assert.equal(readSessionMessage({ data: session, origin, source: {} }, origin, host), undefined);
  assert.equal(readSessionMessage({ data: session, origin: "null", source: host }, origin, host), undefined);
  assert.equal(readSessionMessage({ data: session, origin, source: null }, origin, host), undefined);
});

test("native injection requires the local origin and a source-less event", () => {
  assert.deepEqual(readSessionMessage({ data: session, origin, source: null }, origin, null), session);
  assert.equal(readSessionMessage({ data: session, origin, source: host }, origin, null), undefined);
});

test("discards incomplete sessions and accepts explicit logout", () => {
  const receive = (data) => readSessionMessage({ data, origin, source: host }, origin, host);
  assert.equal(receive({ ...session, subject: "" }), undefined);
  assert.equal(receive({ ...session, token: null }), undefined);
  assert.equal(receive(null), undefined);
  const logout = { type: "family-session", token: null, subject: null };
  assert.deepEqual(receive(logout), logout);
});
