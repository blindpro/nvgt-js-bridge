# ROADMAP

Status as of the current working tree. The transport path is proven; the remaining
work is hardening and game integration.

## M0 - ENet compatibility spike

**Status: done**

- Clone/build ENet 1.3.18 as a shared library.
- Load it through `enet-js`/Koffi.
- Connect a Node ENet client to a Node ENet server, send on a non-zero channel,
  receive, read RTT.
- `scripts/check-enet.mjs` is the check.

Acceptance: the spike prints connect, send, receive, and RTT without errors.

## M1 - Protocol and core modules

**Status: done**

- `docs/PROTOCOL.md` v1: 8-byte header, JSON control, handshake, errors, limits.
- Frame codec with strict validation.
- Control parsing and `hello`/`ping` validation.
- Config defaults, validation, deep merge, env overrides.
- Auth: `none`, shared token, HMAC token with expiry and upstream binding.
- Token buckets, logger.

Acceptance: `npm test` passes; malformed frames and hellos are rejected with the
documented codes.

## M2 - Bridge

**Status: done**

- One ENet host per upstream, 1 ms service loop.
- Session state machine: NEW/CONNECTING/READY/CLOSING/CLOSED.
- `peer.data` session mapping; graceful disconnect with reset fallback.
- Per-session frame/byte buckets, WS buffer checks, outbound rate checks.
- Registry with global and per-IP caps.
- HTTP `/healthz`, `/stats`, static files, upgrade routing, origin policy.
- Graceful SIGINT/SIGTERM shutdown.
- Integration test with a real in-process ENet echo server.

Acceptance: `npm run test:integration` passes, including channel and reliability
preservation and a `bad_channel` close.

## M3 - Browser SDK and demo

**Status: done**

- Dependency-free `web/nvgt-link.js` with `connect`, `send`, `ping`, `close`,
  events, RTT, backpressure, and reconnect backoff.
- Accessible echo demo in `web/index.html` + `web/demo.js`.
- SDK integration test under Node's global `WebSocket`.

Acceptance: the SDK test connects, sends, and receives through the real bridge; the
demo works in a browser against the echo server.

## M4 - NVGT end-to-end

**Status: done**

- `examples/echo-server.nvgt` with `setup_server`, `request`, `send`.
- Compiled with `nvgt -c`.
- `scripts/e2e-nvgt.mjs` starts NVGT, bridges it, sends reliable and unreliable
  packets, and verifies echoes plus stats.

Acceptance: `[e2e] PASS` with the local NVGT build.

## M5 - Hardening

**Status: next**

Priority order:

1. **Auth for real accounts.** Replace the shared secret with a game-issued token
   (JWT or HMAC carrying account id), or authenticate at the proxy and pass a
   signed identity header. Keep game-level authorization.
2. **Rate-limit tests.** Assert 4004 on frame/byte budget breaches, per-IP caps,
   and the 5-second WS drain timer. Use a fake clock or small limits.
3. **Reconnect tests.** Kill the upstream mid-session; assert close 4000 and that
   the SDK retries with backoff. Assert 4002/4003/4004 stop retrying.
4. **Soak test.** 50 sessions for 30 minutes; assert flat RSS and clean teardown.
5. **Fuzz the frame decoder.** Random lengths, flags, channels, and versions must
   never throw past `onMessage` or crash the process.
6. **Metrics.** Add Prometheus text output or structured counters for sessions,
   connect failures, drops, and bytes.
7. **Multi-upstream test.** Two echo servers, two ids, isolation of sessions.
8. **Proxy test.** Caddy/nginx WebSocket upgrade with `X-Forwarded-For` and
   `trustProxy`, verifying per-IP caps.

Acceptance: each item has an automated test or a documented manual check, and
`docs/SECURITY.md` matches the implementation.

## M6 - Game integration

**Status: not started**

This is game-specific:

- Define the channel map (speech, audio, control, chat, snapshot, input).
- Implement the JS game protocol and audio pipeline.
- Implement login/reconnect on top of the bridge handshake.
- Decide what state is sent reliably versus unreliably.
- Measure end-to-end latency (input -> server -> audio) and packet loss behaviour.
- Serve assets over HTTP, not the game socket.

Acceptance: a player can join, move, hear other players, chat, disconnect, and
reconnect without restarting the browser.

## Explicit non-goals

- Multiplexing several players over one ENet peer.
- Parsing or rewriting game packets.
- Providing game accounts or authorization.
- UDP-like loss/reordering on the browser leg (WebSocket is TCP).
- A browser-side ENet implementation.
- Bundling a TLS terminator or a process supervisor.
- Supporting NVGT's client-only `web_socket` as a server.

## Versioning

- Protocol v1 is the current wire contract.
- Adding a control `t` or an optional field is backward compatible.
- Changing the 8-byte header or an existing field's meaning requires v2 and a new
  path (`/play/v2/<id>`) or an explicit negotiation.
- The bridge will not guess a version.
