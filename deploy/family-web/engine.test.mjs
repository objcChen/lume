import assert from "node:assert/strict";
import test from "node:test";
import "fake-indexeddb/auto";
import { SharedNotes } from "./engine.js";

test("two authorized accounts converge after offline edits survive reopening", async () => {
  const documents = new Map();
  const originalFetch = globalThis.fetch;
  let offline = false;
  let loseNextReceipt = false;
  const subjectA = crypto.randomUUID();
  const subjectB = crypto.randomUUID();
  const subjectC = crypto.randomUUID();
  const reply = (body, status = 200) =>
    new Response(body == null ? null : JSON.stringify(body), { status });

  globalThis.fetch = async (url, options) => {
    if (offline) throw new TypeError("Disconnected");
    const user = options.headers.Authorization.split(" ")[1];
    const path = new URL(url, "https://fixture.local");
    const [id, operation, target] = path.pathname.split("/").slice(4);
    if (!id) {
      return reply({
        documents: [...documents.entries()]
          .filter(([, doc]) => doc.roles.has(user))
          .map(([id, doc]) => ({
            id,
            role: doc.roles.get(user),
            head: doc.updates.size,
          })),
      });
    }
    if (!operation && options.method === "PUT") {
      documents.set(id, { roles: new Map([[user, "owner"]]), updates: new Map() });
      return reply({ id }, 201);
    }
    const doc = documents.get(id);
    if (!doc?.roles.has(user)) return reply({}, 404);
    if (operation === "members") {
      if (options.method === "DELETE") doc.roles.delete(target);
      else doc.roles.set(target, JSON.parse(options.body).role);
      return reply(null, 204);
    }
    if (options.method === "PUT") {
      const prior = doc.updates.get(target);
      if (prior) {
        assert.equal(prior.data, Buffer.from(options.body).toString("base64"));
        return reply({ seq: prior.seq });
      }
      const data = Buffer.from(options.body).toString("base64");
      const seq = doc.updates.size + 1;
      doc.updates.set(target, { id: target, seq, data });
      if (loseNextReceipt) {
        loseNextReceipt = false;
        throw new TypeError("Disconnected after sending");
      }
      return reply({ seq }, 201);
    }
    const cursor = Number(path.searchParams.get("after"));
    const updates = [...doc.updates.values()].filter((op) => op.seq > cursor);
    return reply({ updates, next: doc.updates.size, has_more: false });
  };

  const login = (accountId) =>
    new SharedNotes({ accountId, getAccessToken: async () => accountId });
  let owner = login(subjectA);
  const member = login(subjectB);
  const stranger = login(subjectC);

  try {
    let left = await owner.create("Private seed");
    const invite = await owner.invite(left.id, subjectB);
    await assert.rejects(stranger.acceptInvite(invite), { status: 404 });
    assert.deepEqual(await stranger.list(), []);
    const [format, invitedId] = invite.split(".");
    const wrongSecret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await assert.rejects(member.acceptInvite(`${format}.${invitedId}.${wrongSecret}`));
    assert.equal((await member.list())[0].hasKey, false);
    const right = await member.acceptInvite(invite);
    assert.equal(right.doc.getText("title").toString(), "Private seed");

    offline = true;
    left.doc.getText("title").insert(0, "Alice-");
    right.doc.getText("title").insert(0, "Bob-");
    const id = left.id;
    await owner.close();
    owner = login(subjectA);
    assert.equal((await owner.list())[0].id, id);
    left = await owner.open(id);
    assert.equal(left.doc.getText("title").toString(), "Alice-Private seed");

    offline = false;
    loseNextReceipt = true;
    await left.sync();
    await Promise.all([left.sync(), right.sync()]);
    await Promise.all([left.sync(), right.sync()]);
    const result = left.doc.getText("title").toString();
    assert.equal(result, right.doc.getText("title").toString());
    assert.match(result, /(?:Alice-Bob-|Bob-Alice-)Private seed/);
    assert.equal(documents.get(id).updates.size, 3);
    for (const { data } of documents.get(id).updates.values()) {
      assert.ok(!Buffer.from(data, "base64").includes("Private seed"));
    }
    await owner.revoke(id, subjectB);
    await right.sync();
    assert.equal(right.status, "forbidden");
    offline = true;
    assert.deepEqual(await member.list(), []);
    offline = false;
    assert.deepEqual(await member.list(), []);
  } finally {
    await Promise.all([owner.close(), member.close(), stranger.close()]);
    globalThis.fetch = originalFetch;
  }
});
