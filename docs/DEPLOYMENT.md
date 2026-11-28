# DEPLOYMENT

A production deployment is four pieces:

```
browser --wss--> TLS proxy --http/ws--> nvgt-js-bridge --enet/udp--> NVGT server
```

The bridge itself does not terminate TLS. Put it behind Caddy, nginx, Traefik, or a
cloud load balancer.

## Requirements

- Node.js 24 or newer (`enet-js` uses Koffi FFI and modern ESM).
- A built ENet 1.3.x shared library (see below).
- Network access from the bridge host to each NVGT server's UDP port.
- A TLS certificate for the public hostname.

## Build the ENet library

Windows (MinGW-w64 `gcc` on `PATH`):

```powershell
npm run build:enet
```

Linux:

```bash
./scripts/build-enet.sh
```

The result is `native/lib/enet.dll` or `native/lib/libenet.so`. `src/enet.js` finds
the Windows DLL automatically; on Linux/macOS set `ENET_LIB_PATH` to the absolute
path:

```bash
export ENET_LIB_PATH=/opt/nvgt-js-bridge/native/lib/libenet.so
```

Verify the binding before starting the service:

```bash
node scripts/check-enet.mjs
```

## Install

```bash
git clone <repo> /opt/nvgt-js-bridge
cd /opt/nvgt-js-bridge
npm ci --omit=dev
npm run build:enet
cp config.example.json config.json
```

Edit `config.json`:

- `ws.host`: `127.0.0.1` when a local proxy terminates TLS.
- `ws.port`: an internal port, for example `8080`.
- `ws.origins`: your real public origin, for example `["https://play.example.com"]`.
- `ws.allowMissingOrigin`: `false` for a browser-only deployment.
- `ws.staticDir`: `web` if the bridge should serve the client.
- `upstreams.<id>.host` / `port`: the NVGT server.
- `upstreams.<id>.channels`: exactly the NVGT server's `max_channels`.
- `upstreams.<id>.maxSessions`: at most the NVGT server's `max_peers`.
- `limits.maxSessions`: at most the sum of upstream `maxSessions`.
- `auth`: `none` only on loopback; otherwise `token` or `hmac`.

Start:

```bash
node src/index.js /opt/nvgt-js-bridge/config.json
```

## TLS reverse proxy

The proxy must:

- forward WebSocket upgrades,
- disable response buffering for the upgrade,
- allow long-lived connections (at least 60 s idle),
- preserve or set `X-Forwarded-For` if `ws.trustProxy` is on,
- set a request body limit (the bridge only uses GET).

### Caddy

```caddyfile
play.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Caddy handles WebSocket upgrades and TLS automatically.

### nginx

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name play.example.com;

    ssl_certificate     /etc/letsencrypt/live/play.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/play.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}
```

If you enable `ws.trustProxy`, make sure nginx is the only path to the bridge and
that it overwrites `X-Forwarded-For`.

## systemd

```ini
[Unit]
Description=NVGT JS bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=nvgt
Group=nvgt
WorkingDirectory=/opt/nvgt-js-bridge
Environment=BRIDGE_CONFIG=/opt/nvgt-js-bridge/config.json
Environment=ENET_LIB_PATH=/opt/nvgt-js-bridge/native/lib/libenet.so
ExecStart=/usr/bin/node /opt/nvgt-js-bridge/src/index.js
Restart=on-failure
RestartSec=2
LimitNOFILE=4096

# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/nvgt-js-bridge
AmbientCapabilities=

[Install]
WantedBy=multi-user.target
```

The bridge writes only logs, so a read-only filesystem is fine once the config and
library are in place.

## Windows service

Use NSSM, WinSW, or Task Scheduler:

```
nssm install NvgtJsBridge "C:\Program Files\nodejs\node.exe" "C:\nvgt-js-bridge\src\index.js"
nssm set NvgtJsBridge AppDirectory C:\nvgt-js-bridge
nssm set NvgtJsBridge AppEnvironmentExtra BRIDGE_CONFIG=C:\nvgt-js-bridge\config.json
```

Grant the service account read access to the install directory and write access to
the log destination if you redirect stdout/stderr.

## Docker

```dockerfile
FROM node:24-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends git gcc make libc6-dev
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
RUN ./scripts/build-enet.sh

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app /app
ENV ENET_LIB_PATH=/app/native/lib/libenet.so
ENV BRIDGE_CONFIG=/app/config.json
EXPOSE 8080
CMD ["node", "src/index.js"]
```

Mount `config.json` and keep the UDP path open to the game server. Do not publish
port 8080 publicly; put a TLS proxy in front.

## Firewall and networking

- Inbound: TCP 443 to the proxy only.
- Internal: TCP 8080 from the proxy to the bridge.
- Outbound: UDP to each NVGT server port.
- Do not expose the ENet port to the internet unless the game server expects
  untrusted clients.
- If the proxy and bridge are on different hosts, bind the bridge to the private
  interface and restrict it with a firewall rule.

## Capacity

One Node process, one ENet host per upstream, one UDP socket, one peer slot per
session. The 1 ms service timer is cheap when idle but scales with session count.

Rough starting points:

- 50-100 sessions: a small VPS is enough.
- 200-500 sessions: watch CPU, memory, and the event loop; raise `tickMs` to 2-5 ms
  if the loop is saturated, and test the game's latency.
- Thousands: split by game server or region, run multiple bridge processes, and put
  a load balancer in front. Sessions are not shared between processes; a reconnect
  can land anywhere, which is fine because it is a new game session.

Per-IP limits are per process. If you run several instances behind one proxy,
either make the proxy route by client IP or accept that the effective per-IP cap is
multiplied.

## Monitoring

Poll `GET /healthz` every 15-30 s:

- `sessions` near `maxSessions` -> capacity problem.
- `upstreams[].sessions` near `maxSessions` -> the game server is full.
- Process RSS growth over days -> leak or unbounded queue; investigate.
- Event loop lag > 50 ms -> reduce `maxSessions` or increase `tickMs`.

Alert on:

- process restarts,
- HTTP 5xx from `/healthz`,
- `upstream_unreachable` / `upstream_timeout` log rates,
- session failures with `rate_limited`,
- TLS certificate expiry at the proxy.

`GET /stats` is useful for a live dashboard but returns per-session data; do not
expose it publicly without proxy auth.

## Upgrades

1. Deploy the new code beside the old.
2. Stop accepting new sessions (drain) or restart during a quiet window.
3. `SIGTERM` sends `bye`/4005 to every session and closes ENet peers.
4. Start the new process.
5. Players reconnect automatically; the game re-runs login.

There is no persistent state to migrate. Config and the ENet library are the only
files the process needs.

## Clock sync

HMAC tokens use Unix time. Keep the bridge and token issuer on NTP. A skew larger
than the token TTL causes valid tokens to be rejected (or expired ones accepted
until their `exp` passes).

## Logs

The bridge writes JSON lines to stdout/stderr. Ship them to your log system, or
redirect to files with rotation. `warn` and `error` go to stderr. Avoid logging
tokens; the bridge does not log them, but proxy access logs may log URLs. Tokens are
in the first WS frame, not the URL, specifically to keep them out of those logs.

## Rollback

Keep the previous release directory and config. To roll back:

1. Stop the new process.
2. Start the old one with its config.
3. Players reconnect.

Because the wire protocol is versioned and the bridge is stateless, rollback is
safe as long as the old and new versions speak the same protocol version.
