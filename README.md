# nvgt-js-bridge

A Node.js relay that lets a browser play an NVGT multiplayer game.

```
Browser (JS + Web Audio)
        |  WSS, one socket per player
        v
  nvgt-js-bridge  (Node.js, your server)
        |  ENet/UDP, one connection per player
        v
  NVGT dedicated server  (unchanged)
```

The bridge is deliberately **byte-transparent**. It does not understand the game's
protocol. It carries packets between a WebSocket and an ENet peer, preserving the
ENet channel and the reliable/unreliable intent. The browser-side JavaScript client
speaks the game's own protocol and renders the game's audio.

## Why a bridge is needed

- Browsers cannot open raw UDP sockets, and ENet runs on UDP.
- NVGT's `network` class is an ENet client/server API. It has no WebSocket server.
- NVGT's `web_socket` and `stream_socket` classes are client-only; NVGT does not
  provide server sockets that accept connections.
- Therefore something with both a WebSocket server and an ENet client must sit in
  the middle. That is this project.

## Status

Working end-to-end for protocol v1. The unit suite, the in-process ENet integration
suite, and the NVGT end-to-end check (`examples/echo-server.nvgt`) all pass. The
bridge is not yet hardened for public internet exposure; see
[docs/SECURITY.md](docs/SECURITY.md) and [docs/ROADMAP.md](docs/ROADMAP.md).

## Quick start

Prerequisites: Node.js 24+, a C compiler for the ENet shared library, and an NVGT
build (for the game server).

```powershell
npm install
npm run build:enet
Copy-Item config.example.json config.json
npm test
npm run test:integration
```

Start the NVGT echo server, then the bridge:

```powershell
c:\nvgt\nvgt.exe -c examples\echo-server.nvgt
Start-Process examples\echo-server.exe
npm start
```

Open <http://127.0.0.1:8080/> and press Connect. The page is served from `web/`
because `config.example.json` sets `ws.staticDir` to `web`. Type a message and the
NVGT echo server sends it back on the same channel.

Run the automated NVGT check (starts the server, connects a real ENet peer, sends
on two channels, then stops everything):

```powershell
node scripts/e2e-nvgt.mjs
```

## Layout

```
docs/                 specifications and operations notes
src/
  index.js            process entry, config load, signal handling
  config.js           schema, defaults, validation, env overrides
  auth.js             none/token/HMAC authenticator + token signer
  enet.js             shared-library loading and reference counting
  bridge.js           wires upstreams, registry, and the WebSocket server
  bridge/
    upstream.js       ENet host lifecycle and service loop
    session.js        one browser <-> one ENet peer state machine
    registry.js       session table, per-IP caps, shutdown
  ws/
    server.js         HTTP + WebSocket upgrade, health/stats, static files
    framing.js        binary data frame codec
    control.js        JSON control message validation
    request.js        client IP and origin policy
  util/
    logger.js         JSON line logger
    limits.js         token bucket
web/                  browser SDK (nvgt-link.js) and echo demo
examples/
  echo-server.nvgt    minimal NVGT ENet echo server
  echo-server.exe     compiled with `nvgt -c`
test/
  unit/               framing, control, limits, auth, config
  integration/        real ENet echo server + real WebSocket clients
  helpers/            ENet echo server and message queue
native/               libenet build notes (source and DLL are gitignored)
scripts/
  build-enet.ps1      Windows DLL build
  build-enet.sh       Linux shared-library build
  check-enet.mjs      ENet binding spike
  e2e-nvgt.mjs        full browser-protocol -> bridge -> NVGT check
config.example.json   documented configuration
```

## Verified facts this design relies on

- NVGT networking API (from the NVGT reference in the local skill tree):
  - `bool setup_server(uint16 bind_port, uint8 max_channels, uint16 max_peers)`
  - `bool setup_client(uint8 max_channels, uint16 max_peers)`
  - `uint64 connect(const string&in hostname, uint16 port)`
  - `bool send(uint peer_id, const string&in message, uint8 channel, bool reliable = true)`
  - `network_event@ request(uint timeout = 0)` returns a `const network_event@`; bind it
    as `const network_event@ ev = server.request();`
  - `network_event` exposes `type`, `peer_id`, `channel`, `message`
  - Event types: `event_none`, `event_connect`, `event_disconnect`, `event_receive`
  - A client sends to the server with `peer_id = 1`.
  - Channels are 0-255.
- NVGT documents no server socket API: "NVGT doesn't provide server sockets that
  accept connections at this time."
- ENet is the transport behind NVGT's `network` class. Stock ENet 1.3.18 built from
  source interoperates with the local NVGT build, verified by
  `scripts/check-enet.mjs` and `scripts/e2e-nvgt.mjs`.
- `enet-js` 1.3.x is a maintained Node binding to ENet 1.3 over Koffi FFI, requires
  Node 24+, and loads a shared `libenet` via `ENET_LIB_PATH`.

## Documents

| Document | Contents |
|---|---|
| [docs/PLAN.md](docs/PLAN.md) | Problem, goals, non-goals, decisions, milestones, risks |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Topology, session model, data flow, process model, alternatives |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | WebSocket framing, control messages, handshake, errors, limits |
| [docs/BRIDGE.md](docs/BRIDGE.md) | Node bridge internals, ENet binding, state machine, config |
| [docs/JS_CLIENT.md](docs/JS_CLIENT.md) | Browser transport SDK, audio requirements, reconnect, examples |
| [docs/NVGT_SIDE.md](docs/NVGT_SIDE.md) | What the NVGT server must do (and must not assume) |
| [docs/SECURITY.md](docs/SECURITY.md) | Threat model, auth, origin policy, limits, IP identity caveat |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Building libenet, config, TLS, service units, monitoring |
| [docs/TESTING.md](docs/TESTING.md) | Unit, integration, compatibility spike, soak tests |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Milestone-by-milestone build order and acceptance criteria |

## Known limitations

- `peerId` in `ready` is always `null`: the current binding does not expose the
  server-assigned ENet peer id.
- A WebSocket reconnect creates a **new** ENet peer. The game must re-run its own
  login/handshake.
- The bridge is byte-transparent and has no opinion about encryption. Game payloads
  are plaintext inside TLS; do not put secrets in game packets without end-to-end
  encryption.
- One ENet host per configured upstream, serviced from a 1 ms timer. This is sized
  for tens to low hundreds of players, not thousands. See
  [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
- The SDK and demo are dependency-free but browser-only; the integration test runs
  them under Node's global `WebSocket`.

## License

TBD before first release.
