# PLAN

Implementation status: see [ROADMAP.md](ROADMAP.md). The transport path (M0-M4 in
that document) is implemented and tested; the milestones below are the original
design goals and acceptance criteria.

## The problem

NVGT games talk to each other over ENet. ENet is UDP. Browsers cannot open raw UDP
sockets, and NVGT cannot host a WebSocket server, so an NVGT game is unreachable
from a web page today.

We want: a player opens a URL, the page authenticates to the game, and the game
plays with sound, chat, and the usual multiplayer behaviour, while the NVGT
dedicated server runs unchanged.

## The shape of the solution

A long-running Node.js process, the **bridge**, runs on the same server as (or
near) the NVGT game server. It does two things at once:

1. Accepts WebSocket connections from browsers.
2. For each browser session, opens its own ENet client connection to the NVGT
   server and relays packets between the two.

The bridge does not parse or rewrite game packets. It is a transport adapter. All
game logic stays in the NVGT server; all presentation stays in the JS client.

## Goals for v1

- Play an unmodified NVGT ENet server from a modern browser.
- One ENet connection per web player, so peer IDs, disconnects, and server-side
  per-player state behave normally.
- Preserve the ENet channel number and the reliable/unreliable choice across the
  bridge.
- Survive normal failure: browser reload, Wi-Fi drop, bridge restart, game server
  restart.
- Be safe to expose to the public internet: authenticated, origin-checked,
  rate-limited, size-limited, TLS-terminated.
- Be operable by one person: one config file, structured logs, `/healthz`, clear
  startup errors.

## Non-goals for v1

- No game protocol translation. The JS client implements the game's protocol.
- No audio streaming from the NVGT server. The JS client owns its sound assets and
  mixer. The server sends game events, not audio.
- No session multiplexing over a single ENet connection. That requires a shim on
  the NVGT side; it is a v2 option.
- No server browser, matchmaking, accounts system, or moderation tools in the
  bridge. Those belong to the game.
- No WebRTC or WebTransport transport in v1. WebSocket is the baseline.
- No client-side prediction framework. The bridge is transport; latency policy
  belongs to the game client.

## Users

| User | Needs |
|---|---|
| Game developer | Add a web client without rewriting the server; keep one protocol |
| Server operator | Start one process, point it at the game port, expose WSS |
| Web player | Open a link, sign in, hear the game, play with desktop players |

## Decisions

| # | Decision | Choice | Why | Revisit when |
|---|---|---|---|---|
| D1 | Where the bridge sits | Separate Node process beside the NVGT server | NVGT cannot host WS; Node has mature WS + ENet bindings | Never |
| D2 | Session model | One ENet connection per browser session | Unmodified server; correct peer IDs; isolated drops | Player counts make UDP flows expensive |
| D3 | Protocol awareness | Byte-transparent relay | Game-agnostic; no version churn in the bridge | A multiplexed gateway is built |
| D4 | Browser transport | WebSocket over TLS (WSS) | Universal; simple; works through proxies | Action latency demands datagrams |
| D5 | Data framing | Binary WS frames with a small header; JSON for control | Cheap hot path; readable control | Never |
| D6 | Reliability | Client marks each packet; bridge maps to ENet flag | WS has no such concept; game needs it | Never |
| D7 | ENet binding | `enet-js` 1.3.x (Koffi FFI) + vendored `libenet` | Maintained; tracks ENet 1.3; no node-gyp per Node upgrade | Binding breaks or is too slow |
| D8 | Concurrency | One Node process, one event loop, one ENet host | 10-30 players per game; simplest correct model | CPU saturation at high session counts |
| D9 | Auth | Shared secret or HMAC-signed short-lived token, checked at WS open | Stops casual relay abuse without building an account system | Game has real accounts to delegate to |
| D10 | Identity | The game server sees the bridge's IP for all web players | Consequence of D2; document it | IP-based moderation is required |
| D11 | TLS | Terminated by Caddy/Nginx in front of the bridge | Certificates and HTTP/2 handled by a proven server | Bridge must be self-contained |

## Milestones

### M0 - ENet compatibility spike

Build a throwaway Node script that connects to a minimal NVGT `network` server,
sends `hello`, receives `world`, and disconnects cleanly.

Acceptance:

- Handshake succeeds against stock NVGT with default settings.
- Channel numbers survive in both directions.
- Reliable and unreliable sends both arrive.
- A 4 KB packet survives (fragmentation path).
- Document the ENet version and any deviations found.

This milestone can fail. If it does, the rest of the plan changes (for example,
vendoring a different ENet build or writing a small native addon).

### M1 - Single-session relay

One browser, one ENet peer, both directions, framing codec, config file, logs.

Acceptance:

- A Node WS test client and a browser page can exchange arbitrary bytes with the
  NVGT echo server.
- Channel and reliability are preserved.
- Oversized frames and unknown versions are rejected with a specific error.
- Clean shutdown disconnects ENet peers.

### M2 - Multi-session and limits

Session registry, per-IP and global caps, per-session token buckets, stats,
`/healthz`.

Acceptance:

- N concurrent browser sessions each get a distinct NVGT peer ID.
- One abusive session cannot starve others.
- Bridge reports active sessions, bytes, and upstream state.

### M3 - Public deployment

TLS reverse proxy, origin allowlist, token auth, systemd/NSSM units, firewall
notes, structured logs.

Acceptance:

- A browser on the public internet connects over WSS with a valid token.
- Wrong origin, wrong token, and excess connections are refused with clear codes.
- Restarting the bridge drops sessions predictably and clients reconnect.

### M4 - Browser client SDK and example game

`NvgtLink` transport class, reconnect with backoff, stats, audio bootstrap, echo
example, and a small playable demo against a real NVGT server.

Acceptance:

- A blind player can open the page, hear instructions, connect, and play.
- Reconnect after a network drop returns to the same game within 10 seconds.

### M5 - Hardening and evaluation

Soak tests, fuzzing, latency measurements, WebTransport evaluation, multiplexed
gateway design if needed.

## Success metrics

- Bridge-added latency: p50 < 5 ms, p95 < 20 ms on the same host.
- No packet corruption or reordering introduced on the reliable path.
- 30 concurrent sessions on a 1 vCPU / 1 GB VPS without dropped frames.
- Zero unhandled exceptions in a 24-hour soak with random disconnects.
- A failed upstream connect produces a spoken, specific reason in the client.

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| NVGT's ENet build differs from stock 1.3.x | Handshake fails | M0 spike before any product code |
| `enet-js` / Koffi packaging on the target OS | Cannot start | Vendor `libenet`; provide build scripts; fallback to `gtenet` |
| TCP head-of-line blocking in WS | Action games feel laggy | Keep unreliable traffic small; measure; evaluate WebTransport in M5 |
| Game protocol assumes desktop client behaviour | Web client desyncs | Document required client behaviour; JS client mirrors it exactly |
| All web players share one IP | IP bans affect everyone; per-IP limits wrong | Per-session limits; expose a stable session id to the game via its own auth |
| Sound assets missing in browser | Silent game | Asset manifest + preload gate before "connected" |
| Public relay abuse | Bandwidth / game server load | Token auth, caps, quotas, per-IP limits |
| ENet peer churn from browser reloads | Server load | Short connect timeout; graceful disconnect; server should tolerate churn |

## Open questions

1. Does the target game's login handshake bind to the client's IP or UDP port? If
   so, D2 still works, but the game must not bind a session to a source port.
2. Does the game send any packet larger than 64 KiB? If yes, raise the frame limit
   or add chunking.
3. Does the game rely on ENet unreliable *reordering*? WS will order everything;
   the JS client must drop stale updates itself.
4. Is a browser client allowed to receive the same information a desktop client
   receives? If the game sends hidden state, a web client is another cheat surface.
5. Which browsers must be supported? This decides whether WebTransport can be a v2
   option (Chromium-only today) or must wait.
