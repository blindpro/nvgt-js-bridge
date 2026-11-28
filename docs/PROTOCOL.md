# PROTOCOL

This document defines the wire between the browser and the bridge. It does **not**
define the game protocol. Game packets are opaque payloads.

Two WebSocket message kinds share one connection:

| WS message kind | Carries | Format |
|---|---|---|
| Binary | Game packets | 8-byte header + payload |
| Text | Control | UTF-8 JSON object |

Browsers can tell them apart with `typeof event.data === "string"` when
`binaryType = "arraybuffer"`.

## Endpoint

```
wss://<host>/play/<serverId>
```

`serverId` selects an upstream from the bridge configuration. The bridge rejects
unknown ids before the WebSocket upgrade with HTTP 404.

The token is sent in the first control message, not in the URL, so it does not
appear in proxy access logs or browser history.

## Binary data frame

Little-endian.

```
offset  size  field
0       1     version        must be 0x01
1       1     type           must be 0x01 (DATA)
2       1     channel        0 .. channels-1
3       1     flags          bit 0: RELIABLE (client -> bridge only)
4       4     payloadLength  uint32, 0 .. maxPayload
8       N     payload        game bytes, unchanged
```

Rules:

- `version != 1` -> `bad_version`, close 4002.
- `type != 1` -> `bad_frame`, close 4002.
- `channel >= channels` -> `bad_channel`, close 4002.
- `payloadLength != actual bytes after the header` -> `bad_frame`, close 4002.
- `payloadLength > maxPayload` -> `frame_too_large`, close 1009.
- `flags` bits 1-7 must be 0 -> `bad_frame`, close 4002.

`flags.RELIABLE` is meaningful only from client to bridge. The bridge maps it to
the ENet packet flag. On bridge-to-client frames bit 0 is 0 and reserved; the
client must not use it.

Why the header exists: WebSocket has no channel and no reliability concept, and
ENet needs both. The header is the minimum information required to reconstruct the
ENet send call. It is not a game framing layer.

### Example

Channel 4, unreliable, 16-byte payload:

```
01 01 04 00 10 00 00 00  <16 bytes>
```

Channel 0, reliable, empty payload (legal, though the game may reject it):

```
01 01 00 01 00 00 00 00
```

## Control messages

All control messages are JSON text frames with a `t` field. Unknown `t` values are
ignored in v1 (forward compatibility), but unknown fields inside a known message
are also ignored.

### Client to bridge

#### hello

Must be the first message after the WebSocket opens.

```json
{
  "t": "hello",
  "v": 1,
  "channels": 8,
  "token": "eyJ...",
  "client": { "name": "web", "version": "1.0.0" }
}
```

| Field | Required | Notes |
|---|---|---|
| `v` | yes | Protocol version. v1 is the only accepted value. |
| `channels` | yes | Requested channel count, 1-255. Clamped to the upstream maximum. |
| `token` | yes if configured | Shared secret or HMAC token; see SECURITY.md. |
| `client` | no | Informational only, logged and never trusted. |

#### ping

```json
{ "t": "ping", "id": 42 }
```

`id` is any integer chosen by the client. The bridge echoes it.

#### bye

```json
{ "t": "bye", "reason": "user_quit" }
```

Optional graceful close. The bridge still closes the ENet peer cleanly.

### Bridge to client

#### ready

Sent after the ENet connection is established. No binary data may flow before it.

```json
{
  "t": "ready",
  "v": 1,
  "session": "01J8Z5Y6Q3K9V2M4T7R1X0C8BN",
  "server": "main",
  "channels": 8,
  "peerId": 3
}
```

| Field | Notes |
|---|---|
| `session` | Opaque id for logs and support. Not a credential. |
| `channels` | Effective channel count after clamping. |
| `peerId` | Always `null` in v1. The current ENet binding does not expose the server-assigned peer id. |

#### pong

```json
{ "t": "pong", "id": 42, "rttMs": 3 }
```

`rttMs` is the bridge's current ENet round-trip estimate to the upstream, or
`null` if not yet known.

#### stats

Sent once per second while the session is ready.

```json
{
  "t": "stats",
  "rttMs": 41,
  "lossPct": 0.0,
  "outBytesPerSec": 0,
  "wsBufferedBytes": 0,
  "bytesIn": 12034,
  "bytesOut": 9910
}
```

`bytesIn` is browser-to-server payload bytes, `bytesOut` is server-to-browser
payload bytes. Payload bytes exclude the 8-byte header and WS framing.
`outBytesPerSec` is the bridge-to-browser payload sent in the current one-second
window; `wsBufferedBytes` is the WebSocket's `bufferedAmount`. Both are diagnostic,
not flow-control guarantees.

#### error

```json
{ "t": "error", "code": "bad_channel", "message": "channel 9 not in 0..7" }
```

The bridge sends `error` and then closes the WebSocket. `message` is for humans and
logs; clients must branch on `code`.

#### bye

```json
{ "t": "bye", "reason": "upstream_closed", "message": "server shut down" }
```

Sent before a bridge-initiated close when the upstream ended the session. Not sent
for protocol violations (the `error` covers those).

## Handshake sequence

```
client                                  bridge                    upstream
  | -- WS upgrade /play/main -----------> |                          |
  | <-- 101 Switching Protocols --------- |                          |
  | -- {"t":"hello",...} ---------------> |                          |
  |                                       | -- ENet connect -------> |
  |                                       | <-- ENet connect event - |
  | <-- {"t":"ready",...} --------------- |                          |
  | <== binary frames ==================> | <== ENet packets ======> |
  | <-- {"t":"stats",...} (1 Hz) -------- |                          |
```

Timeout: if no `hello` within 5 seconds, close 4002. If the upstream ENet connect
does not complete within 10 seconds, send `error` `upstream_timeout`, close 4001.

## Error codes

| Code | Meaning | WS close |
|---|---|---|
| `bad_version` | Unsupported protocol version | 4002 |
| `bad_hello` | Missing/invalid hello fields | 4002 |
| `bad_frame` | Malformed binary frame | 4002 |
| `bad_channel` | Channel outside negotiated range | 4002 |
| `frame_too_large` | Payload over `maxPayload` | 1009 |
| `rate_limited` | Per-session packet or byte budget exceeded | 4004 |
| `unauthorized` | Missing or invalid token | 4003 |
| `origin_denied` | Origin not in allowlist | 4003 |
| `server_unknown` | Unknown `serverId` | HTTP 404 before upgrade |
| `session_limit` | Global or per-IP session cap reached | 4004 |
| `upstream_unreachable` | ENet connect failed | 4001 |
| `upstream_timeout` | ENet connect did not complete in time | 4001 |
| `upstream_full` | Upstream refused the connection | 4001 |
| `upstream_closed` | Upstream disconnected an established session | 4000 |
| `shutting_down` | Bridge is stopping | 4005 |
| `internal` | Unexpected bridge error | 1011 |

## Close codes

| Code | Meaning |
|---|---|
| 1000 | Normal close |
| 1009 | Frame too large |
| 1011 | Internal error |
| 4000 | Upstream closed the session |
| 4001 | Upstream unavailable |
| 4002 | Protocol violation |
| 4003 | Unauthorized |
| 4004 | Rate limited / capacity |
| 4005 | Bridge shutting down |

## Channels

The bridge forwards channel numbers unchanged. The number of channels is negotiated
in `hello` and clamped to the upstream server's `max_channels`.

Channels are independent ordered streams in ENet. Use them for isolation, not for
priority: a reliable packet on channel 3 does not block channel 0, but a slow
consumer on the same channel blocks everything behind it.

Recommended map for a new audio game (must match the NVGT server and JS client):

| # | Name | Reliability | Carries |
|---|---|---|---|
| 0 | Speech | Reliable | Announcements, moderation, "you are being attacked" |
| 1 | Audio | Reliable | One-shot sound events (hit, door, gunshot) |
| 2 | Control | Reliable | Handshake, spawn/despawn, menus, match state, errors |
| 3 | Chat | Reliable | Chat and private messages |
| 4 | Snapshot | Unreliable | Position updates, superseded by the next one |
| 5 | Input | Unreliable | Client input, superseded by the next one |

Speech and audio get their own channels because they are the player's display. A
speech line stuck behind a chat burst is a missed attack.

## Ordering and loss semantics

This is asymmetric, and the JS client must be written with it in mind.

| Direction | Loss | Reordering | Duplication |
|---|---|---|---|
| Browser -> bridge (WS) | No | No | No |
| Bridge -> server (ENet unreliable) | Yes | Yes | Possible |
| Bridge -> server (ENet reliable) | No | No | No |
| Server -> bridge (ENet unreliable) | Yes | Yes | Possible |
| Server -> bridge (ENet reliable) | No | No | No |
| Bridge -> browser (WS) | No | No | No |

Consequences:

- A packet the client marks unreliable **can** be lost or reordered before it
  reaches the server. That matches ENet.
- A packet the server sends unreliably **cannot** be lost or reordered on the way
  to the browser, because the WS leg is TCP. It may still have been dropped before
  it reached the bridge. The browser sees a clean, ordered stream of whatever
  survived.
- The browser must not assume that "unreliable" means "may arrive out of order" in
  the server-to-client direction. Use the game's own sequence numbers and
  timestamps to discard stale state.

TCP head-of-line blocking is the price of WS. A large reliable packet (a map, a
chat backlog) delays everything behind it on the same WebSocket, including
unreliable position updates. Keep reliable messages small, and send large assets
over HTTP rather than the game socket.

## Flow control and limits

| Limit | Default | Behaviour on breach |
|---|---|---|
| `maxPayload` | 64 KiB | `frame_too_large`, close 1009 |
| Frames/second per session | 200 | `rate_limited`, close 4004 |
| Payload bytes/second per session | 256 KiB | `rate_limited`, close 4004 |
| WS outbound buffer high-water | 256 KiB | Drop unreliable packets |
| WS outbound buffer hard limit | 1 MiB for 5 s | `rate_limited`, close 4004 |
| Bridge-to-browser payload rate high-water | 64 KiB/s | Drop unreliable packets |
| Bridge-to-browser payload rate hard limit | 1 MiB/s | `rate_limited`, close 4004 |
| Sessions total | 100 | `session_limit`, close 4004 |
| Sessions per IP | 5 | `session_limit`, close 4004 |

All values are configuration, not constants in code.

## Liveness

- The bridge sends WebSocket protocol pings every 15 seconds. Browsers answer
  automatically; no client code is needed.
- A session with no pong for 45 seconds is closed and its ENet peer disconnected.
- Clients may send application `ping` for RTT display. This is separate from
  liveness and never required.

## Versioning

- The binary frame has its own version byte.
- `hello`/`ready` carry `v`.
- v1 accepts exactly `v = 1`. A future v2 must either negotiate down or run on a
  different path (`/play/v2/<serverId>`); the bridge will not guess.
- Adding a new control `t` or a new optional field is not a breaking change.
  Changing a binary header layout or the meaning of an existing field is.

## What the bridge will never do

- Parse or rewrite the game payload.
- Reorder, coalesce, or split game packets.
- Add its own sequence numbers to game data.
- Cache game packets for replay.
- Send binary data before `ready`.
- Accept a channel outside the negotiated range.
