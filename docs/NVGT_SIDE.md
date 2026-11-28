# NVGT_SIDE

The NVGT game server does not need to change to work behind the bridge. It sees a
normal ENet client for every browser session. This document lists the assumptions
that must hold and the behaviours worth designing for.

## What the server sees

- One ENet peer per browser session, not one peer for the whole bridge.
- A normal ENet connect handshake from the bridge's host.
- `event_connect`, `event_receive`, and `event_disconnect` exactly as with a native
  NVGT client.
- Peer ids assigned by the server. Do not assume the bridge is peer `1`; that is
  only the client-side convention for "the server" in NVGT.
- The source address is the bridge's address, not the player's. All players behind
  one bridge share a source IP from the server's point of view.

```
NVGT server
  peer 1 -> bridge session A -> browser A
  peer 2 -> bridge session B -> browser B
  peer 3 -> bridge session C -> browser C
```

The bridge never multiplexes several players over one ENet peer. That is why peer
ids, per-peer state, and `send(peer_id, ...)` keep working unchanged.

## Channel contract

- `setup_server(port, max_channels, max_peers)` sets the hard channel cap.
- Configure the bridge's `upstreams.<id>.channels` to the same value. The bridge
  requests that many ENet channels and clamps the browser's requested count.
- The bridge drops server packets on channels the browser did not negotiate. If the
  server sends on channel 7 but the browser asked for 4, the packet is logged and
  discarded.
- Keep the server and JS client on the same channel map. The recommended map is in
  [PROTOCOL.md](PROTOCOL.md#channels).

## Reliability

`send(peer_id, message, channel, reliable)` maps directly:

- `reliable = true` -> ENet reliable packet. Ordered, retransmitted, can fragment.
- `reliable = false` -> ENet unreliable packet. May be lost or reordered.

The bridge preserves the server's reliability choice on the ENet leg. The browser
always receives an ordered stream because the last leg is TCP; it cannot tell
whether the server sent reliably. The game must use its own sequence numbers and
timestamps to discard stale state, exactly as it would for native clients.

## Server loop

NVGT is cooperative. The server must call `request()` often enough to drain ENet:

```nvgt
void main() {
    if (!setup_server(7777, 8, 64)) {
        exit();
    }
    while (true) {
        const network_event@ ev = server.request(1);
        if (ev is null) {
            wait(1);
            continue;
        }
        // handle ev
    }
}
```

A tight loop with `request(0)` burns CPU. A loop that blocks for seconds lets ENet
queues grow and can trigger timeouts. A 1 ms wait or `request(1)` is a good default.

## Timeouts and heartbeats

ENet disconnects a peer after its configured timeout with no traffic. The bridge
does not synthesize game packets, so a completely idle session can time out on the
ENet leg even though the WebSocket is healthy.

If your game can be idle for long periods:

- Send a small unreliable heartbeat on a control channel every few seconds, or
- Have the client send one, or
- Raise the peer timeout if NVGT exposes it (it may not).

Do not rely on WebSocket pings for this. They keep the browser leg alive but do not
produce ENet traffic.

## Packet size

- ENet reliable packets fragment automatically; large reliable messages work but
  add latency and memory.
- Unreliable packets larger than the path MTU may be dropped or fragmented
  depending on ENet settings. Keep unreliable game state under roughly 1200 bytes.
- The bridge's `ws.maxPayload` (64 KiB) is a hard cap on the browser leg. Large
  assets belong over HTTP, not the game socket.

## Reconnect semantics

A browser reconnect is a brand-new ENet peer:

1. The bridge opens a new ENet connection.
2. The server gets `event_connect` with a new peer id.
3. The old peer gets `event_disconnect` (or times out).
4. The game must treat the player as new until its own login/handshake completes.

Do not try to resume a session by reusing peer ids. Key per-player state by the
game's account/session token, not by ENet peer id.

## Handling disconnects

The bridge closes the ENet peer gracefully when the browser goes away:

- Client `bye` or WS close -> graceful ENet disconnect.
- Protocol/rate failure -> graceful disconnect, then reset after 3 seconds.
- Bridge shutdown -> reset all peers.

The server should clean up on `event_disconnect` and tolerate a peer that stops
responding until ENet's timeout fires.

## Minimal server example

`examples/echo-server.nvgt` is the reference:

```nvgt
const uint16 PORT = 12345;
const uint8 CHANNELS = 8;
const uint16 MAX_PEERS = 32;

void main() {
    if (!setup_server(PORT, CHANNELS, MAX_PEERS)) {
        exit();
    }
    while (true) {
        const network_event@ ev = server.request(1);
        if (ev is null) {
            wait(1);
            continue;
        }
        if (ev.type == event_receive) {
            server.send(ev.peer_id, ev.message, ev.channel, true);
        }
    }
}
```

Compile and run:

```powershell
c:\nvgt\nvgt.exe -c examples\echo-server.nvgt
examples\echo-server.exe
```

## What the server must not assume

- That the client is a native NVGT process.
- That the client's IP is the player's IP.
- That one ENet peer equals one physical machine.
- That the client can receive UDP directly.
- That the client will answer ENet pings with anything other than the bridge.
- That a reconnect is the same player session.

## What the server can rely on

- ENet semantics on the server-bridge leg, including channels and reliability.
- One peer per browser session.
- The bridge will not parse, rewrite, reorder, coalesce, or cache game packets.
- The bridge will close the peer when the browser is gone.
- The bridge will not send game data before the browser's `ready`.

## Testing

Use `examples/echo-server.nvgt` to verify the path without game code. Then test
your real server with a native NVGT client and through the bridge, and compare
behaviour. See [TESTING.md](TESTING.md).
