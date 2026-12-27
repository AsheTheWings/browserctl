# Session API

How do programmatic clients lease browser sessions over HTTP and drive them over CDP?

## Authorization

The session API at `/v1/sessions` is off by default for client tokens. Grant or
withdraw access for a named token with the admin command:

```sh
node bin/browserctl.ts admin tokens cdp <name> allow
node bin/browserctl.ts admin tokens cdp <name> deny
```

Requests send `Authorization: Bearer <token>`. Missing or invalid tokens answer
`401`; valid tokens without the `cdp` grant answer `403`. OAuth MCP tokens do
not receive `cdp` access. Denying `cdp` access or revoking the token closes the
client's active API sessions and revokes their CDP capability URLs at once.

Clients that lease sessions from external browser providers can additionally be
granted permission to skip session recording:

```sh
node bin/browserctl.ts admin tokens skip-recording <name> allow
node bin/browserctl.ts admin tokens skip-recording <name> deny
```

Denying `skip-recording` closes any active unrecorded API sessions owned by
that client at once.

Read-only client live-view streaming is separately gated by `liveView` access
(off by default). Enable it when issuing a token or toggle it afterwards:

```sh
node bin/browserctl.ts admin tokens create <name> --live-view
node bin/browserctl.ts admin tokens live-view <name> allow
node bin/browserctl.ts admin tokens live-view <name> deny
```

Denying `live-view` or revoking the token closes active client live-view
streams for that client at once. Live-view endpoints require `liveView` access
and do not require `cdp` access.

Interactive client takeover is separately gated by `takeover` access (off by
default, independent of `cdp` and `liveView`):

```sh
node bin/browserctl.ts admin tokens takeover <name> allow
node bin/browserctl.ts admin tokens takeover <name> deny
```

Denying `takeover` or revoking the token closes active client VNC WebSockets
and releases any takeover owned by that client at once.

## Endpoints

| Method and path | Behavior |
| --- | --- |
| `POST /v1/sessions` | Opens a browser session (`201`) and returns its metadata alongside `cdp_path`, `cdp_url`, and `cdp_ws_url`. |
| `GET /v1/sessions` | Lists live API-leased sessions owned by the authenticated client. |
| `GET /v1/sessions/:id` | Inspects one live API-leased session owned by the authenticated client and refreshes its idle activity timestamp. |
| `DELETE /v1/sessions/:id` | Closes one API-leased session owned by the authenticated client, closing open CDP WebSockets and revoking its capability URL. |
| `GET /v1/sessions/:id/live/window` | Streams fragmented H.264 MP4 (`video/mp4`, `cache-control: no-store`) for a window-backed session owned by the authenticated client. |
| `GET /v1/sessions/:id/live/screencast` | Streams multipart MJPEG (`multipart/x-mixed-replace; boundary=browserctl-frame`, `cache-control: no-store`) for a screencast-backed session owned by the authenticated client. Accepts optional `?stream=focused\|grid` (default `focused`). |
| `POST /v1/sessions/:id/takeover` | Starts interactive takeover on a ready, takeover-capable session owned by the authenticated client (`200`, `{"session":"<id>","takeover":true}`). |
| `POST /v1/sessions/:id/takeover/release` | Releases takeover owned by the authenticated client (`200`, `{"session":"<id>","takeover":false}`). Idempotent when no takeover is active. |
| `WS /v1/sessions/:id/live/vnc` | Bridges an RFB WebSocket to the active client-owned takeover's `x11vnc` Unix socket. Requires `Authorization: Bearer <token>`. |

Session metadata returned by `/v1/sessions` and MCP `session_open` /
`session_status` includes `view` (`"window"`, `"screencast"`, or `"none"`),
`canTakeover`, `provider`, `source`, and `takeover`.

Unknown session IDs, non-ready sessions, and sessions owned by another client
all answer `404` (non-API sessions also answer `404` on `/v1/sessions/:id` and
`DELETE /v1/sessions/:id`). Live-view endpoints answer `409` when the session
does not support the requested view mode, and `400` for an invalid session ID
or `?stream=` value. Takeover endpoints and `WS /v1/sessions/:id/live/vnc`
require `takeover` access (`403` without), answer `404` for unknown, non-ready,
or cross-client sessions, and answer `409` when the session does not support
takeover, is held by a task run, is already taken over by another principal, or
(on the VNC WebSocket) does not have an active takeover owned by that client.

When the last client VNC WebSocket for a client-owned takeover closes without an
explicit release, the server waits a bounded grace period (15 seconds by
default) and releases the takeover with reason `disconnected` if no client VNC
WebSocket reconnects in time. Reconnecting or calling
`POST /v1/sessions/:id/takeover/release` cancels the timer.

### Opening a session

`POST /v1/sessions` accepts the same JSON source fields as MCP `session_open`
(up to 16 KiB):

- `source`: `{"type":"ephemeral"}`, `{"type":"profile","name":"<profile>"}`, or
  `{"type":"existing"}` (requires an explicit attach `provider`)
- Shorthand forms: `ephemeral: true`, `profile: "<name>"`, or `provider: "<name>"`
- Optional `slot` (external lease providers), `wait_seconds` (`0`–`60` to wait
  for a managed slot when full), `loopback_ports` (up to 32 TCP ports on
  `127.0.0.1`; requires `browserctl admin tokens loopback <name> allow`), and
  `record` (boolean, defaults to `true`).
- Passing `record: false` skips video recording on an external provider session
  while preserving on-demand dashboard live viewing. It requires
  `browserctl admin tokens skip-recording <name> allow` (`403 unauthorized`
  without the grant) and is refused with `400 invalid_request` for local
  `managed` sessions. MCP `session_open` does not accept `record`.

When no slot is available, `POST /v1/sessions` answers `503` with `error:
"capacity"`, `errorClass: "capacity"`, `provider`, `capacity` when known, and
`alternatives`.

### Connecting over CDP and operator takeover

Pass `cdp_url` (HTTP `/json/version` base) or `cdp_ws_url` directly to a CDP
client such as Playwright's `chromium.connectOverCDP`. Each API session holds
its own derived 256-bit capability URL separate from dashboard viewing.

When an operator starts interactive takeover on a managed session in the
dashboard, `GET /v1/sessions/:id` reports `takeover: true`, `/json/version` and
new WebSocket upgrades on the leased capability answer `409`, and commands sent
over an already-open CDP WebSocket receive a CDP error (`code: -32000`) without
reaching the browser. Once the operator hands control back (`takeover: false`),
existing WebSockets resume without reconnecting.
