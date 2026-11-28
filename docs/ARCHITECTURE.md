# ARCHITECTURE

## Topology

```
+---------------------------+
| Browser                   |
|  - JS game client         |
|  - Web Audio / speech     |
|  - WebSocket (WSS)        |
+-------------+-------------+
              |  TLS, binary frames + JSON control
              v
+---------------------------+
| Reverse proxy (Caddy)     |  optional but recommended
+-------------+-------------+
              |  ws://127.0.0.1:8080
              v
+---------------------------+
| nvgt-js-bridge (Node.js)  |
|  - WS server              |
|  - session registry       |
|  - one ENet client host   |
|  - N ENet peers           |
+-------------+-------------+
              |  ENet / UDP
              v
+---------------------------+
| NVGT dedicated server     |
|  network.setup_server()   |
|  game simulation          |
+---------------------------+
```

One bridge process can serve one or more upstream NVGT servers. Each upstream gets
its own ENet host (one UDP socket) and its own set of peers.

## Components and responsibilities

| Component | Owns | Does not own |
|---|---|---|
| NVGT server | Simulation, authority, peer state, game protocol | Web transport, browser audio |
| Bridge | Transport, session lifecycle, limits, auth gate | Game state, packet contents, audio |
| JS client | Game protocol, rendering audio, input, UI | Authority, other players' state |
| Reverse proxy | TLS, HTTP policy, connection limits | Game traffic semantics |

The bridge is a **relay with a session table**, not a game server. If a packet is
well-framed and within limits, it is forwarded unchanged. If it is not, the session
is closed with a specific error.

## Session model

Default (v1): **one browser session = one ENet peer**.

```
browser A  <--WS-->  session A  <--ENet peer 1-->  NVGT server
browser B  <--WS-->  session B  <--ENet peer 2-->  NVGT server
browser C  <--WS-->  session C  <--ENet peer 3-->  NVGT server
```

Why:

- The NVGT server sees each web player as a normal, distinct peer.
- `peer_id`, `get_peer_address`, per-peer state, and disconnect events behave as
  the game already expects.
- A browser crash only drops that player.
- No changes to the NVGT server are required.

Costs:

- One ENet peer per web player counts against `setup_server(..., max_peers)`.
- The game server sees the bridge's IP for every web player.
- Each session has its own ENet handshake and keepalive overhead.

All peers share **one ENet client host**, so the bridge uses one UDP socket per
upstream server, not one per player.

### Multiplexed mode (v2, not v1)

A single ENet connection carrying many logical sessions, with a session id prefix.
This would require an NVGT-side shim to demultiplex, because the NVGT server would
otherwise see one peer. It reduces handshake churn and server peer count, but it
breaks every assumption the game makes about peers unless the shim is adopted. It
is deliberately out of scope for v1.

## Data flow

### Connect

```
Browser                 Bridge                         NVGT server
   |  WS open              |                               |
   |---------------------->|                               |
   |  {"t":"hello",...}    |                               |
   |---------------------->|  validate origin/token/limits |
   |                       |  enet.host.connect()          |
   |                       |------------------------------>|  ENet handshake
   |                       |<------------------------------|  connect event
   |  {"t":"ready",...}    |                               |
   |<----------------------|                               |
   |  binary game packets  |                               |
   |<=====================>|<=============================>|
```

The client must not send binary frames before `ready`. The bridge rejects an early
binary frame as a protocol error rather than buffering it, because buffering hides
client bugs and delays failure.

### Packet, browser to server

1. WS binary frame arrives.
2. Bridge checks frame version, length, channel range, and per-session rate limit.
3. Bridge looks up the session's ENet peer.
4. Bridge creates an ENet packet with the reliable flag from the frame.
5. `peer.send(peer, channel, packet)`.
6. If `peer.send` fails, the packet is logged and dropped. The bridge does not retry;
   the game protocol owns retry semantics.

No parsing, no re-encoding of the game payload.

### Packet, server to browser

1. `enet.host.service()` returns a receive event with `peer`, `channelID`, `packet`.
2. Bridge maps the peer handle to a session.
3. Bridge copies the packet bytes into a WS binary frame with the channel. The
   reliable flag is reserved and sent as 0 on this direction; the WS leg is
   reliable regardless.
4. If `ws.bufferedAmount` is above the high-water mark, the bridge drops unreliable
   packets. Above the hard limit for 5 seconds, it closes the session. If the
   bridge-to-browser byte rate exceeds its hard limit, it closes immediately.
5. The packet is destroyed after the copy.

### Disconnect

| Trigger | Bridge action |
|---|---|
| Browser closes WS | Send ENet disconnect, wait up to 3 s, then reset the peer |
| ENet disconnect event | Send `{"t":"bye","reason":...}`, close WS with code 4000 |
| Bridge shutting down | Send `bye`, close all WS, disconnect all peers, destroy hosts |
| Protocol violation | Send `error`, close WS with code 4002, disconnect peer |
| Upstream connect timeout | Send `error` with `upstream_timeout`, close WS 4001 |

## Process model

v1 is one Node.js process:

- One libuv event loop.
- One ENet host per configured upstream, serviced in a loop.
- One `ws` server.
- No worker threads, no child processes.

The ENet service loop:

```js
function pump() {
  // Drain everything currently available without blocking.
  for (;;) {
    const ev = enet.host.service(host, 0);
    if (ev.type === ENetEventType.none) break;
    handle(ev);
  }
  setTimeout(pump, 1); // ~1 ms tick; yields to WS I/O
}
```

Notes:

- `service(host, 0)` is non-blocking. `setTimeout(..., 1)` yields the event loop so
  WebSocket reads and writes are serviced between ENet passes.
- Do not call `service(host, 1000)`: it blocks the whole process, including all
  browser sockets, for up to a second.
- If profiling shows the 1 ms pump is too expensive at high session counts, move
  the ENet host to a worker thread and exchange session events over
  `MessagePort`. That is a scale optimization, not a v1 requirement.
- Timers for connect timeouts, stats, and rate-limit refills run on the same loop.

## State ownership

| State | Owner | Stored in |
|---|---|---|
| Player position, health, inventory | NVGT server | Game memory |
| Which keys are down | JS client | Browser |
| Session id, WS socket, ENet peer handle | Bridge | Session object |
| Channel numbers, packet bytes | Bridge passes through | Not stored |
| Audio assets, mixer, speech | JS client | Browser |
| Auth token | Issuer (game/site) | Bridge verifies, does not persist |

The bridge stores no game state and no credentials beyond the lifetime of a
session.

## ENet details that shape the design

- `setup_server(port, max_channels, max_peers)` on the NVGT side sets the ceiling.
  The bridge must connect with `channels <= max_channels`, and the total web +
  desktop players must fit in `max_peers`.
- ENet peer IDs are assigned by the server and are per-connection. The bridge's
  local peer handle is not the same value; the bridge maps handles to sessions and
  never assumes an ID.
- ENet delivers packets per channel with per-channel ordering. The bridge forwards
  the channel value unchanged.
- ENet fragments packets larger than the path MTU. The bridge sees reassembled
  packets; the WS frame limit must be at least the game's largest logical packet.
- ENet unreliable packets can be lost and reordered. The WS path cannot lose or
  reorder, so the browser sees a strictly ordered stream. The JS client must apply
  its own sequence/timestamp checks for data the game marks unreliable.

## Scaling model

Audio games typically hold 10-30 players; a busy one holds a few dozen. Design for
that, not for thousands.

| Resource | Per session | Notes |
|---|---|---|
| Memory | ~10-30 KB | Session object, buffers, ENet peer |
| File descriptors | 0 extra | One UDP socket per upstream host |
| CPU | One packet copy each way | Dominated by encryption at the proxy and by WS framing |
| Bandwidth | Sum of game traffic | ENet overhead + WS/TCP overhead |

When one process is not enough:

1. Shard by upstream server: one bridge process per game server. Simplest and
   matches how games are hosted.
2. Run multiple bridge processes behind a TCP load balancer. Sessions are
   independent, so no sticky routing is required.
3. Move ENet to a worker thread per upstream.

## Alternatives considered

### ENet compiled to WebAssembly in the browser

ENet can be compiled to WASM, but browsers still cannot send UDP. It would need a
WebRTC data channel or WebTransport gateway to reach the server, which is the same
bridge with more moving parts. It also puts a second ENet implementation in the
trust path. Rejected for v1.

### Add a WebSocket server to NVGT

NVGT's socket classes are client-only, and the engine has no server socket API.
This would mean changing the engine in C++ and shipping a custom NVGT build.
Rejected: the bridge achieves the goal without forking the engine.

### Have the NVGT server connect out to a relay

An NVGT `web_socket` client could connect to a relay, but then the game server is
the client, peer identity is inverted, and every player would share one connection
unless the server is rewritten. Rejected.

### WebTransport (HTTP/3 datagrams)

This would remove TCP head-of-line blocking and restore unreliable semantics.
Browser support is not universal. It is a credible v2 transport behind the same
session model; the bridge would expose a second listener. Deferred to M5.

### Multiplexed single ENet connection

Cheaper for the server, but requires an NVGT-side shim and changes peer semantics.
Deferred to v2, and only if session counts justify it.

## Failure modes

| Failure | Detection | Behaviour |
|---|---|---|
| NVGT server down | ENet connect timeout / reset | `error` code `upstream_unreachable`, close 4001 |
| Bridge upstream at capacity | Session count reaches `maxSessions` | `error` code `upstream_full`, close 4001 |
| Browser network drop | WS close / ping timeout | Disconnect ENet peer, free session |
| Slow browser | `bufferedAmount` high | Drop unreliable; close after the hard-limit grace |
| Slow upstream | Bridge-to-browser byte rate high | Drop unreliable; close above the hard rate |
| Malformed frame | Length/version/channel check | `error` `bad_frame`, close 4002 |
| Token expired mid-session | Not rechecked in v1 | Session continues; token checked at open only |
| Bridge restart | Process exit | All sessions drop; clients reconnect with backoff |
| Proxy restart | WS close | Same as browser drop |
| Clock skew | Stats only | RTT uses monotonic clocks; no wall-clock dependency |
