# TESTING

Three layers, from fastest to most realistic:

| Layer | Command | Needs |
|---|---|---|
| Unit | `npm test` | Node only |
| Integration | `npm run test:integration` | Node + built libenet |
| NVGT end-to-end | `node scripts/e2e-nvgt.mjs` | Node + libenet + NVGT + compiled echo server |

The ENet binding spike is a separate diagnostic:

```bash
node scripts/check-enet.mjs
```

## Unit tests

`node --test test/unit/*.test.js` covers pure logic:

- `framing.test.js`: header round-trip, short frames, version/type/channel/flags,
  oversized payloads, length mismatch.
- `control.test.js`: JSON validation, `hello` version/channels/token/client,
  `ping` ids, channel clamping.
- `limits.test.js`: token bucket burst and refill, byte amounts.
- `auth.test.js`: `none`, `token`, `hmac` acceptance/expiry/binding.
- `config.test.js`: defaults, merge, validation, env overrides.

They do not load ENet or open sockets. They should stay fast and deterministic.

## Integration tests

`node --test test/integration/*.test.js` starts a real ENet echo server in-process
(`test/helpers/enet-echo-server.js`), a real bridge on port 0, and real WebSocket
clients.

- `bridge.test.js`:
  - connects, sends `hello`, receives `ready`;
  - sends reliable on channel 3 and checks the echo's channel and payload;
  - sends unreliable on channel 4 and checks the echo;
  - sends on channel 9 and expects `bad_channel` plus close 4002.
- `sdk.test.js`:
  - uses `web/nvgt-link.js` unchanged under Node's global `WebSocket`;
  - connects, sends a string, receives it as a `Uint8Array`, closes.

The echo server records each packet's channel and reliability, so the test proves
the bridge preserves both, not just that bytes arrive.

The integration suite takes about 3 seconds because each bridge stop waits for its
close-grace timers. That is expected.

### Requirements

- `native/lib/enet.dll` (Windows) or `libenet.so` (Linux/macOS).
- On Linux/macOS, set `ENET_LIB_PATH` if the library is not in `native/lib`.
- Node 24+ for global `WebSocket` in `sdk.test.js`.

## NVGT end-to-end

```powershell
npm run build:enet
c:\nvgt\nvgt.exe -c examples\echo-server.nvgt
node scripts/e2e-nvgt.mjs
```

`scripts/e2e-nvgt.mjs`:

1. Starts `examples/echo-server.exe` (or `$env:NVGT_ECHO_EXE`, or `$env:NVGT_BIN`
   with the `.nvgt` source) on UDP 12345.
2. Waits 2 seconds for NVGT to bind.
3. Starts a bridge on port 0.
4. Connects a WebSocket, sends `hello`, waits for `ready`.
5. Sends reliable text on channel 2, checks the echo.
6. Sends unreliable text on channel 5, checks the echo.
7. Waits for a `stats` frame and prints RTT/byte counts.
8. Closes, stops the bridge, and kills the NVGT process.

It prints `[e2e] PASS` on success. The NVGT process is killed with `taskkill` on
Windows, so a non-zero exit after the test is expected and suppressed.

### Why port 12345

`examples/echo-server.nvgt` hard-codes it. If the port is busy, change both the
NVGT constant and `PORT` in the script, or stop the other process.

### Headless/CI notes

- The NVGT executable may open a window. Run it on a desktop session or accept the
  focus change in CI.
- Windows CI needs `git`, a MinGW-w64 `gcc`, and an NVGT install. Cache
  `native/enet` and `native/lib` between runs.
- The integration tests do not need NVGT; run them on any Node 24 runner with a C
  compiler.

## Manual browser check

```powershell
Copy-Item config.example.json config.json
Start-Process examples\echo-server.exe
npm start
```

Open <http://127.0.0.1:8080/>. Verify:

- status goes from Connecting to Connected,
- the log shows the effective channel count,
- a text send appears as `TX` and then `RX` on the same channel,
- Ping shows a latency line,
- Disconnect closes with code 1000,
- killing the NVGT server closes the browser with code 4000 and a `bye`.

## Soak testing

The bridge has no long-running test in the repository yet. A useful soak:

1. Start the echo server and bridge.
2. Open 20-50 browser tabs or headless SDK clients.
3. Send on a 50 ms interval per client for 10-30 minutes.
4. Watch RSS, event loop lag, `/healthz` session counts, and close codes.
5. Kill and restart the NVGT server mid-run; every client should close 4000 and
   reconnect when it returns.

What to look for:

- RSS flat after warm-up (no per-packet retention),
- session count returns to zero after clients disconnect,
- no `MaxListenersExceededWarning`,
- no unhandled rejections in the log,
- ENet peer count matches `/healthz`.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Cannot find module 'enet-js'` | `npm install` not run |
| `ENET_LIB_PATH` / load error | libenet not built or wrong path |
| `upstream_unreachable` | wrong host/port, firewall, NVGT not listening |
| `upstream_timeout` | NVGT not pumping `request()`, or UDP blocked |
| `unauthorized` | missing/wrong token, clock skew for HMAC |
| `bad_channel` | client used a channel >= negotiated count |
| `frame_too_large` | payload over `ws.maxPayload` |
| close 4004 under light load | per-IP cap hit (NAT/shared IP) |
| Browser connects then immediately closes | origin mismatch; check `ws.origins` |
| Audio silent | `AudioContext` not resumed by a user gesture |

Enable `"logLevel": "debug"` for ignored control messages and extra context.

## Adding tests

- Pure logic goes in `test/unit/` and must not touch ENet or the network.
- Anything involving a real socket goes in `test/integration/`.
- Use `createEchoServer()` and `messageQueue()` rather than ad-hoc servers.
- Assert channel and reliability, not only payload bytes.
- Always stop the bridge and echo server in `t.after`; otherwise the process hangs
  on open timers.
- Keep new limits configurable and test the boundary, not just the happy path.
