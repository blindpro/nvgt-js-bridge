# BRIDGE

Internals of the Node process. The wire contract is in
[PROTOCOL.md](PROTOCOL.md); this document is about how the process satisfies it.

## Module map

| Module | Responsibility |
|---|---|
| `src/index.js` | CLI, config load, startup, SIGINT/SIGTERM shutdown |
| `src/config.js` | Defaults, deep merge, validation, environment overrides |
| `src/auth.js` | `none`, shared `token`, and HMAC authenticators; token signer |
| `src/enet.js` | Locates `libenet`, sets `ENET_LIB_PATH`, loads `enet-js`, refcounts init |
| `src/bridge.js` | Builds upstreams, registry, and WS server; start/stop |
| `src/bridge/upstream.js` | One ENet host per configured upstream; service loop; peer mapping |
| `src/bridge/session.js` | One WebSocket <-> one ENet peer; handshake, limits, stats, close |
| `src/bridge/registry.js` | Session table, global and per-IP caps, shutdown |
| `src/ws/server.js` | HTTP server, `/play/<id>` upgrade, `/healthz`, `/stats`, static files |
| `src/ws/framing.js` | 8-byte binary header encode/decode and validation |
| `src/ws/control.js` | JSON control parsing, `hello`/`ping` validation |
| `src/ws/request.js` | `clientIp()` and `originAllowed()` |
| `src/util/limits.js` | Token bucket used for frames/s and bytes/s |
| `src/util/logger.js` | JSON line logger with levels and child context |

## Lifecycle

```
createBridge(rawConfig)
  normalizeConfig
  ensureEnet()
  createAuthenticator
  for each upstream: new Upstream(...)
  new Registry(...)
  createWsServer(...)

bridge.start()
  upstream.start() for each        # enet.host.create + 1 ms timer
  httpServer.listen(ws.host, ws.port)

bridge.stop()
  registry.shutdown()              # bye + close 4005 for every session
  wss.close()
  httpServer.close()
  upstream.shutdown()              # reset peers, destroy hosts, release ENet
  releaseEnet()
```

`start()` is idempotent while running. `stop()` is idempotent. The CLI exits after
`stop()` resolves.

## Session state machine

```
NEW --hello--> CONNECTING --ENet connect event--> READY
 |                  |                                |
 |                  +--timeout/failure--> CLOSING <--+
 |                                       |
 +--no hello within helloTimeoutMs--> CLOSING
                                         |
                                         v
                                      CLOSED
```

- **NEW**: WebSocket is open, no `hello` yet. A binary frame here is
  `bad_frame`; a second `hello` is `bad_hello`.
- **CONNECTING**: `hello` accepted, ENet connect in flight. `connectTimeoutMs`
  bounds this state. Binary frames are rejected.
- **READY**: `ready` sent; binary frames relay both ways; stats once per second;
  WS pings every `ws.pingIntervalMs`.
- **CLOSING**: close initiated by either side. The bridge asks ENet to disconnect
  gracefully, then resets the peer after `closeGraceMs` if the upstream has not
  acknowledged. `finish()` is safe to call more than once.
- **CLOSED**: removed from the registry, IP counter decremented, timers cleared.

Close paths:

| Trigger | Bridge action |
|---|---|
| Client sends `bye` | Close WS 1000, graceful ENet disconnect |
| Client WS closes | Graceful ENet disconnect, grace timer, reset |
| Upstream disconnects | Send `bye`, close WS 4000, finish |
| Protocol/rate failure | Send `error`, close with the mapped code, disconnect |
| Bridge shutdown | Send `bye`, close WS 4005, reset peers |

`finish()` calls `ws.terminate()` only if the socket is still `OPEN`; if a close
was already initiated, queued control frames (such as `bye`) can flush first.

## Upstream model

One `enet.host` per configured upstream. That means one UDP socket and one peer
slot per browser session.

- `host.create(null, maxSessions, channels, 0, 0)` creates a client-only host.
- `host.connect(host, {host, port}, channels, 0)` returns a peer.
- `peer.data = session` maps ENet events back to the owning session. The registry
  is not consulted on the hot path.
- The service loop is a `setTimeout(..., tickMs)` (default 1 ms) that drains up to
  256 events with `service(host, 0)`, then reschedules. Events are handled
  synchronously and `packet.destroy()` is called for every receive event.
- `peer.send()` returns a negative value on failure. The bridge logs and drops the
  packet; it does not retry, because the game protocol owns retry semantics.
- `host.flush()` is called after every send so packets leave immediately instead of
  waiting for the next service pass.

`peer.roundTripTime` and `peer.packetLoss` feed `stats`. `packetLoss` is the ENet
fixed-point value; the bridge divides by 65536 and reports a percentage.

## Flow control

Two independent directions:

**Browser to server**

1. `ws` enforces `maxPayload` at the protocol layer.
2. `decodeDataFrame` re-checks version, type, channel, flags, and length.
3. `TokenBucket` enforces `framesPerSecond` and `bytesPerSecond`. A breach sends
   `rate_limited` and closes 4004.
4. The packet goes to `enet.peer.send` with the reliable flag from the header.

**Server to browser**

1. `onPeerReceive` drops packets on channels the session did not negotiate.
2. It tracks payload bytes in the current one-second window.
3. If `ws.bufferedAmount > wsHardLimit`, all packets are dropped and a 5-second
   timer starts; if it does not drain, the session closes 4004.
4. Unreliable packets are dropped when `ws.bufferedAmount > wsHighWater` or the
   one-second outbound byte count exceeds `upstreamHighWater`.
5. If the one-second outbound byte count exceeds `upstreamHardLimit`, the session
   closes 4004 immediately.
6. Otherwise the bridge sends an 8-byte-header frame with `flags = 0`. The
   reliable bit is reserved on this direction.

The names `upstreamHighWater`/`upstreamHardLimit` are historical; they bound the
bridge-to-browser payload rate, not the ENet send queue.

## WebSocket server

- Upgrade path: `<ws.path>/<serverId>`, or `<ws.path>?server=<serverId>`.
- Unknown `serverId`: HTTP 404 before the upgrade.
- Origin check: exact string match after stripping a trailing slash; `*` allows
  all; missing `Origin` is controlled by `ws.allowMissingOrigin`.
- `perMessageDeflate` is off. Compression adds latency and memory per session and
  is not useful for small game packets.
- HTTP GET `/healthz` returns uptime, session count, and per-upstream counters.
- HTTP GET `/stats` returns per-session state, RTT, and byte counters.
- HTTP requests under `ws.path` return 426 Upgrade Required.
- `ws.staticDir`, when set, serves the browser client. Path traversal is rejected
  by resolving and checking the prefix.

The server binds to `127.0.0.1` by default. Put TLS in front of it (see
[DEPLOYMENT.md](DEPLOYMENT.md)).

## Configuration

`loadConfig()` reads `config.json` from the working directory unless a path is
given as the first CLI argument or in `BRIDGE_CONFIG`. Environment values override
the file.

| Key | Default | Notes |
|---|---|---|
| `logLevel` | `info` | `debug`, `info`, `warn`, `error` |
| `tickMs` | `1` | ENet service interval |
| `ws.host` | `127.0.0.1` | Bind address |
| `ws.port` | `8080` | `0` picks a free port |
| `ws.path` | `/play` | Upgrade prefix |
| `ws.maxPayload` | `65536` | Also enforced by `ws` |
| `ws.origins` | `["*"]` | Exact origins or `*` |
| `ws.allowMissingOrigin` | `true` | Set `false` for browsers-only deployments |
| `ws.trustProxy` | `false` | Use the first `X-Forwarded-For` hop |
| `ws.staticDir` | `null` | Directory served over HTTP |
| `ws.pingIntervalMs` | `15000` | WS protocol ping |
| `ws.pongTimeoutMs` | `45000` | Close if no pong or client message |
| `auth.mode` | `none` | `none`, `token`, `hmac` |
| `auth.token` | `""` | Shared secret for `token` mode |
| `auth.hmacSecret` | `""` | Secret for `hmac` mode |
| `limits.maxSessions` | `100` | Global cap |
| `limits.maxSessionsPerIp` | `5` | Per-address cap |
| `limits.framesPerSecond` | `200` | Per-session token bucket |
| `limits.bytesPerSecond` | `262144` | Per-session token bucket |
| `limits.wsHighWater` | `262144` | Drop unreliable above this buffer |
| `limits.wsHardLimit` | `1048576` | Start the 5 s drain timer |
| `limits.wsHardLimitMs` | `5000` | Drain grace before closing |
| `limits.upstreamHighWater` | `65536` | Drop unreliable above this outbound rate |
| `limits.upstreamHardLimit` | `1048576` | Close above this outbound rate |
| `limits.helloTimeoutMs` | `5000` | Time to receive `hello` |
| `limits.closeGraceMs` | `3000` | ENet disconnect grace |
| `upstreams.<id>.host` | `127.0.0.1` | Game server address |
| `upstreams.<id>.port` | `7777` | Game server port |
| `upstreams.<id>.channels` | `8` | ENet channel count |
| `upstreams.<id>.maxSessions` | `50` | Peer slots for this upstream |
| `upstreams.<id>.connectTimeoutMs` | `10000` | ENet connect deadline |

At least one upstream is required. Ids must match `[A-Za-z0-9_-]{1,64}`.

Environment variables:

| Variable | Effect |
|---|---|
| `BRIDGE_CONFIG` | Config file path |
| `BRIDGE_LOG_LEVEL` | `logLevel` |
| `BRIDGE_WS_HOST`, `BRIDGE_WS_PORT`, `BRIDGE_WS_PATH` | WebSocket bind/path |
| `BRIDGE_STATIC_DIR` | `ws.staticDir` |
| `BRIDGE_ORIGINS` | Comma-separated origins |
| `BRIDGE_TRUST_PROXY=1` | Enable forwarded-for parsing |
| `BRIDGE_TOKEN` | Forces `auth.mode=token` |
| `BRIDGE_HMAC_SECRET` | Forces `auth.mode=hmac` |
| `BRIDGE_UPSTREAM_HOST`, `BRIDGE_UPSTREAM_PORT`, `BRIDGE_UPSTREAM_CHANNELS` | Creates/updates the `main` upstream |

## ENet binding

`enet-js` loads a shared library. `src/enet.js`:

1. Uses `ENET_LIB_PATH` if set.
2. Otherwise looks for `native/lib/enet.dll` next to the repository root.
3. Dynamic-imports `enet-js` and calls `enet.initialize()` once.
4. Refcounts `acquireEnet()`/`releaseEnet()` so multiple upstreams and tests share
   one initialization.

The library must be ENet 1.3.x. `npm run build:enet` builds it. The spike in
`scripts/check-enet.mjs` verifies load, connect, send, receive, and RTT without
involving the bridge.

## Failure handling

- Startup failure in any upstream or the HTTP listen closes everything already
  started and releases ENet.
- `unhandledRejection` is logged. The process does not exit, because one bad
  session must not drop every player.
- ENet service errors are logged and the loop continues.
- WebSocket send errors are logged; the close event performs cleanup.
- Every timer is cleared in `clearTimers()`/`finish()`; `finish()` is idempotent.

## Diagnostics

`GET /healthz`:

```json
{
  "ok": true,
  "uptimeSeconds": 120,
  "sessions": 3,
  "upstreams": [
    {
      "id": "main",
      "host": "127.0.0.1",
      "port": 7777,
      "sessions": 3,
      "peers": 3,
      "totalSentPackets": 900,
      "totalReceivedPackets": 910
    }
  ]
}
```

`GET /stats` adds per-session `state`, `channels`, `rttMs`, `bytesIn`, `bytesOut`.

Logs are JSON lines with `time`, `level`, `msg`, and context such as `session`,
`ip`, `upstream`. `warn` and `error` go to stderr; the rest to stdout.
