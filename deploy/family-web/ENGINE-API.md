# Collaboration engine

```js
import { SharedNotes } from "./engine.js";
const client = new SharedNotes({
  accountId, // stable Notesnook subject
  getAccessToken, // async (refresh = false) => token or null
  base: "/family-api/v1/documents",
});
```

- `await client.list()` returns `{ id, role, head, hasKey }[]`. Offline returns the local list. Titles live in the encrypted document.
- `await client.create(title)` returns the same document session as `await client.open(id)`.
- `await client.acceptInvite(code)` validates membership and the key against the first encrypted update before persisting the invitation. It then returns a document session.
- `await client.invite(id, memberAccountId, role = "editor")` authorizes the member and returns a code containing the key. `await client.revoke(id, memberAccountId)` removes access for future requests.
- `session.doc` is the Y.Doc (`getText("title")` for title, `getXmlFragment("body")` for ProseMirror). `session.id` is its UUID. `session.role` and `session.status` are current state. `session.subscribe(listener)` observes role/status updates and returns an unsubscribe function. Status includes `synced`, `syncing`, `offline`, `forbidden`, `error`, `local-error`, or `signed-out`. `await session.sync()` triggers immediate sync. `await session.close()` releases this open session after persisting queued local edits.
- `await client.close()` closes all sessions and releases storage without deleting offline edits. Call it on account switches and discard old sessions.

The access token remains in client memory. Do not put invitation codes in URLs.

IndexedDB retains the invitation secret and encrypted history in an account-specific database so a device can reopen shared notes while offline. A trusted user with direct access to that browser profile can read its local stores. Revocation blocks subsequent server access. It cannot remove previously downloaded copies or invalidate a previously shared key.
