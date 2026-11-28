# Browser client

`nvgt-link.js` is a dependency-free ES module. It owns the WebSocket, the binary
frame header, the control handshake, RTT pings, and reconnect backoff. It does not
know the game protocol.

`index.html` + `demo.js` are a small echo client used to verify the bridge against
`examples/echo-server.nvgt`.

## Run the echo demo

1. Build the ENet shared library once: `npm run build:enet`.
2. Start the NVGT echo server: `examples\echo-server.exe` (or
   `c:\nvgt\nvgt.exe examples\echo-server.nvgt`).
3. Start the bridge with `web` as the static directory:

   ```powershell
   Copy-Item config.example.json config.json
   npm start
   ```

4. Open <http://127.0.0.1:8080/> and press Connect. Type a message and press Send.
   The echo comes back on the same channel.

The demo disables its controls until `ready`, so a connection failure shows in the
status line and log rather than producing a send error.

## Use the SDK in a game

```js
import { NvgtLink } from "./nvgt-link.js";

const link = new NvgtLink("wss://example.com/play/main", {
  channels: 8,
  token: () => localStorage.getItem("gameToken"),
});

link.on("ready", (ready) => {
  console.log("playing on", ready.server, "with", ready.channels, "channels");
});

link.on("packet", ({ channel, data }) => {
  // data is a Uint8Array containing the game's bytes, unchanged.
  game.receive(channel, data);
});

link.on("error", ({ code, message }) => console.error(code, message));
link.on("close", ({ code }) => console.log("closed", code));

await link.connect();
link.send(2, new Uint8Array([1, 2, 3]), { reliable: true });
```

## Behaviour worth knowing

- **Reconnect creates a new game session.** The bridge creates a new ENet peer.
  Re-run the game's login/handshake after the `reconnected` event.
- **Fatal closes do not retry.** Close codes 4002 (protocol), 4003 (auth), and 4004
  (capacity/rate) stop the reconnect loop. 4000, 4001, and 4005 retry with backoff.
- **`send` returns `false` instead of throwing.** It refuses when not ready, when
  the channel is invalid, or when the socket is backed up. Unreliable sends are
  dropped if anything is already buffered.
- **Received frames always have `reliable: false`.** The bridge-to-browser header
  bit is reserved in v1; the WS leg is reliable anyway. Use the game's own sequence
  numbers to discard stale state.
- **Audio needs a user gesture.** Browsers block audio until a click or keypress.
  Call `AudioContext.resume()` from the same handler that starts the game.
- **The token function is synchronous.** It is called on every connect attempt, so
  it can return a freshly signed HMAC token.
