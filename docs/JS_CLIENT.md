# JS_CLIENT

The browser side is two pieces:

1. **Transport SDK** (`web/nvgt-link.js`): WebSocket, binary framing, handshake,
   RTT, backpressure, reconnect. No game knowledge, no dependencies.
2. **Game code**: your protocol, your audio, your UI.

The demo in `web/index.html` + `web/demo.js` is a complete echo client built on the
SDK. Use it as a reference, not as a game.

## Minimal client

```js
import { NvgtLink } from "./nvgt-link.js";

const link = new NvgtLink("wss://example.com/play/main", {
  channels: 8,
  client: { name: "my-game", version: "1.0.0" },
  token: () => localStorage.getItem("token"),
});

link.on("ready", (ready) => {
  // The game session starts here. Do not send before this event.
  startGame(ready.channels);
});

link.on("packet", ({ channel, data }) => {
  // data is a Uint8Array with exactly the server's payload bytes.
  game.receive(channel, data);
});

link.on("error", ({ code, message }) => {
  showFatalError(code, message);
});

link.on("close", ({ code, wasReady }) => {
  if (wasReady) showReconnectNotice();
});

await link.connect();
```

`connect()` resolves with the `ready` message. It rejects on connect timeout,
authentication failure, or a close before `ready`. `send()` never throws; it
returns `false` when it cannot send.

## API

### `new NvgtLink(url, options)`

| Option | Default | Notes |
|---|---|---|
| `channels` | `8` | Requested channel count, 1-255; the bridge clamps to the upstream |
| `token` | `null` | String, or a synchronous function called on every connect |
| `client` | `{name, version}` | Informational, logged by the bridge, never trusted |
| `autoReconnect` | `true` | Reconnect after abnormal closes |
| `connectTimeoutMs` | `10000` | Time from socket open to `ready` |
| `pingIntervalMs` | `5000` | Application ping interval for RTT display |
| `maxBufferedAmount` | `1048576` | Refuse sends above this socket buffer |
| `reconnect.minDelayMs` | `500` | First backoff |
| `reconnect.maxDelayMs` | `8000` | Backoff cap |
| `reconnect.factor` | `1.7` | Exponential factor |
| `reconnect.jitter` | `0.2` | ±20% randomization |

### Methods

| Method | Returns | Notes |
|---|---|---|
| `connect()` | `Promise<ready>` | Idempotent while connecting; resolves immediately if ready |
| `send(channel, payload, {reliable})` | `boolean` | `payload`: string, `ArrayBuffer`, or typed array |
| `ping()` | `number \| null` | Sends `{t:"ping"}`; RTT arrives via `latency` |
| `close(code, reason)` | `void` | Stops reconnect and closes the socket |
| `on(event, handler)` | `unsubscribe` | Multiple handlers allowed |
| `off(event, handler)` | `void` | |
| `connected` | `boolean` | Getter |

### Events

| Event | Payload | When |
|---|---|---|
| `ready` | `ready` message | ENet connection established |
| `reconnected` | `ready` message | After an automatic reconnect |
| `packet` | `{channel, reliable, data}` | Server payload; `reliable` is always `false` in v1 |
| `stats` | stats message | Once per second while ready |
| `latency` | `{id, rttMs, serverRttMs}` | Reply to `ping()` |
| `error` | `{code, message}` | Bridge error or SDK send/decode error |
| `bye` | `bye` message | Upstream or bridge closed the session |
| `close` | `{code, reason, wasClean, wasReady}` | Socket closed |
| `reconnecting` | `{attempt, delayMs}` | Backoff scheduled |
| `backpressure` | `{bufferedAmount}` | `send()` refused because the socket is full |

## Audio

This is the part browsers make hard.

- Create the `AudioContext` after a user gesture. Call `context.resume()` from the
  click/keypress handler that starts the game, not from `ready`.
- Do not create one `AudioBufferSourceNode` per packet. Decode/cache sounds and
  reuse buffers.
- Speech is latency-sensitive. Prefer pre-recorded or pre-synthesized clips over
  live TTS on the game's critical path, or run TTS in a worker and keep a cache.
- Spatial audio: use `PannerNode` or `StereoPannerNode` with the listener updated
  from the player's facing. Keep the audio thread free of allocation.
- Autoplay policy: a muted tab or suspended context will silently drop game audio.
  Show a visible "audio suspended, click to resume" state.

## Game loop

Do not drive the game from WebSocket callbacks. Push packets into a queue and
consume them in a fixed-step loop (`requestAnimationFrame` or `setInterval`):

```js
const inbox = [];

link.on("packet", ({ channel, data }) => inbox.push({ channel, data }));

function frame(now) {
  for (const packet of inbox.splice(0)) {
    game.receive(packet.channel, packet.data);
  }
  game.update(now);
  requestAnimationFrame(frame);
}
```

This keeps rendering/audio timing independent of network bursts and gives you one
place to apply the game's own sequence numbers.

## Channels

Channels are negotiated per session and forwarded unchanged. Use them for
isolation, not priority. The recommended map is in
[PROTOCOL.md](PROTOCOL.md#channels):

| # | Name | Reliability |
|---|---|---|
| 0 | Speech | Reliable |
| 1 | Audio | Reliable |
| 2 | Control | Reliable |
| 3 | Chat | Reliable |
| 4 | Snapshot | Unreliable |
| 5 | Input | Unreliable |

A reliable packet on channel 3 does not block channel 0 inside ENet. But all
channels share one WebSocket, so a large reliable burst still delays everything.
Keep reliable messages small; serve maps and sounds over HTTP.

## Reconnect

The bridge creates a new ENet peer on every WebSocket connection. A reconnect is a
new game session, not a resume:

- Re-run your login/handshake on `reconnected`.
- Expect the server to have removed the old player.
- Keep the token fresh with a token function if you use HMAC.

Automatic reconnect stops on close codes 4002 (protocol), 4003 (unauthorized), and
4004 (capacity/rate). Those need a code or configuration fix. 4000 (upstream
closed), 4001 (upstream unavailable), and 4005 (bridge shutdown) retry with
exponential backoff.

If the game must not reconnect (for example, the player chose to quit), call
`close()`; that sets the intentional flag and cancels any pending retry.

## Backpressure

`send()` returns `false` if:

- the link is not ready,
- the channel is outside 0-255,
- `ws.bufferedAmount > maxBufferedAmount`,
- the packet is unreliable and anything is already buffered.

For unreliable state (positions, input), dropping the newest packet is correct:
the next one supersedes it. For reliable game events, retry on the next frame or
surface a visible "connection is slow" warning. Never build an unbounded queue.

## Security notes

- Use `wss://` in production. Game payloads are plaintext inside TLS.
- Tokens are sent in the first control frame, not the URL, so they stay out of
  proxy logs and browser history.
- Do not trust the bridge's `client` field; it is informational.
- The bridge enforces frame size, rate, channel, and session caps. The game must
  still validate every payload it receives.
- A token function runs synchronously on each connect. Do not block it on a network
  request; fetch/refresh the token before calling `connect()`.

## Debugging

- The demo logs TX/RX lines with channel and printable text or hex.
- `link.stats` holds the last stats message; `link.rttMs` holds the last ping RTT.
- Chrome DevTools: the WS frames panel shows text control frames. Binary frames
  appear as `ArrayBuffer`; use `decodeFrame()` in the console for details.
- If `connect()` rejects with `timed out`, check the bridge logs for
  `upstream_unreachable`, `upstream_timeout`, or `unauthorized`.
