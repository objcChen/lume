# Family editor host contract

Serve `dist/` at `/family-notes/` with the shared API mounted at `/family-api/` on the same origin. Build with `npm ci && npm run build`.

An embedded browser frame emits `{ type: "family-ready" }` to its parent at `location.origin`. The parent checks both `event.source` and `event.origin` before replying with `{ type: "family-session", subject, token }`. The frame accepts only messages from its same-origin parent. Send `{ type: "family-session", subject: null, token: null }` on logout.

React Native sends bridge events as JSON through `window.ReactNativeWebView.postMessage`. The native host checks the loaded top-level HTTPS URL before dispatching a `MessageEvent("message", { origin: location.origin, data: { type: "family-session", subject, token } })` through injected JavaScript. Do not navigate the frame to external sites or pass tokens via URLs.

On an expired access token the frame asks for `{ type: "family-refresh" }`. Reply with the same session message once the host has refreshed the token.

The test selectors use `data-testid` attributes:

| Selector | Action |
| --- | --- |
| `family-account` | Current signed-in account ID for invitations |
| `family-create` | Create and open a shared note |
| `family-join-code` / `family-join` | Enter an invitation code and open its note |
| `family-note-list` | Shared-note buttons named by their decrypted title when locally known |
| `family-title` | Shared note title input |
| `family-body` | ProseMirror's contenteditable editor |
| `family-status` | Sync indicator with machine-readable `data-status` |
| `family-member` / `family-grant` / `family-invite-code` | Enter an account ID, grant access, then read the invitation code |
| `family-share-menu` / `family-join-menu` | Expand invitation forms |
