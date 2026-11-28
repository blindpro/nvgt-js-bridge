# SECURITY

The bridge sits on the public edge of the game. Treat every WebSocket client as
untrusted, and treat the NVGT server as trusted infrastructure.

## Threat model

| Asset | Threat | Mitigation |
|---|---|---|
| Game server | Unauthenticated players | `token` or `hmac` auth; game login on top |
| Game server | Packet floods, oversized packets | Per-session frame/byte buckets, `maxPayload`, channel checks |
| Bridge process | Memory/CPU exhaustion | Session caps, per-IP caps, hello/connect timeouts, buffer limits |
| Other players | Session hijack or impersonation | TLS, unguessable tokens, game-level identity |
| Operator | Token leakage in logs/URLs | Token in `hello`, not the URL; redact logs |
| Player | IP disclosure to the game server | Accepted: the server sees the bridge IP, not the player's |

The bridge is **byte-transparent**. It does not encrypt, sign, or inspect game
payloads. TLS protects the browser-bridge leg. The bridge-server leg is plain UDP
unless the game encrypts its own payloads.

## Authentication

`auth.mode` is one of:

### `none`

No credential is checked. The bridge accepts any `hello`. Safe only when the
listener is reachable exclusively by trusted clients, for example:

- bound to `127.0.0.1` and reached through a local reverse proxy that authenticates,
- inside a private network,
- a local development machine.

The default configuration binds to `127.0.0.1` and uses `none`; that is a
development posture, not a public one.

### `token`

A single shared secret, compared in constant time:

```json
{ "t": "hello", "v": 1, "channels": 8, "token": "shared-secret" }
```

Use it when one secret for all players is acceptable. It does not identify players;
the game's own login must do that. Rotate by restarting the bridge with a new
`BRIDGE_TOKEN` or `auth.token`.

### `hmac`

A short-lived signed token bound to a `serverId`:

```
v1.<exp>.<base64url(HMAC-SHA256(secret, "<exp>.<serverId>"))>
```

- `exp` is a Unix timestamp in seconds. Expired tokens are rejected.
- The signature covers the expiry and the upstream id, so a token for `main`
  cannot be replayed against `lobby`.
- Tokens are reusable until they expire. There is no nonce cache or one-time use.
- Keep the TTL short (minutes), and issue tokens from the same system that
  authenticates the player.

Generate a token on the server:

```js
import { signHmacToken } from "./src/auth.js";
const token = signHmacToken(process.env.BRIDGE_HMAC_SECRET, "main", 300);
```

The browser fetches it over HTTPS and passes it to `NvgtLink`:

```js
const link = new NvgtLink(url, {
  token: () => sessionStorage.getItem("bridgeToken"),
});
```

The token function is synchronous. Refresh the token before calling `connect()`, or
have the function return a cached token that is still valid.

### What auth does not do

- It does not create a player account.
- It does not authorize game actions.
- It does not stop a valid token from being shared.
- It does not protect the game protocol from a malicious authenticated client.

The NVGT server must still validate every game message and enforce its own
authorization.

## Transport

- Terminate TLS in a reverse proxy (Caddy, nginx, Traefik) or a cloud load
  balancer. The bridge speaks plain HTTP/WS.
- Use `wss://` in the browser. Mixed content blocks `ws://` on HTTPS pages.
- Set HSTS at the proxy.
- Do not expose the bridge's HTTP port directly to the internet if the proxy can be
  the only listener.
- Keep the ENet leg on a private network or a firewall rule that only allows the
  bridge host.

## Origin policy

`ws.origins` is an exact-match allowlist. `*` allows every origin. A missing
`Origin` header is allowed only when `ws.allowMissingOrigin` is true.

Origin checks are **not authentication**. A non-browser client can send any
`Origin`. They stop casual cross-site WebSocket abuse from browsers, not scripted
clients. Use auth for trust.

## IP identity

`clientIp()` uses the socket address unless `ws.trustProxy` is enabled, in which
case it takes the first `X-Forwarded-For` hop.

- Enable `trustProxy` only when every request comes from a proxy that overwrites
  `X-Forwarded-For`.
- If clients can reach the bridge directly, they can spoof the header and evade
  per-IP limits.
- IPv4-mapped IPv6 addresses (`::ffff:1.2.3.4`) are not normalized; a client may
  appear under two forms. This affects per-IP caps, not auth.
- NAT means many players can share one IP. `maxSessionsPerIp` must be high enough
  for schools, cafes, and carrier-grade NAT, or players will be locked out.

## Resource limits

The defaults are sized for a small server:

| Limit | Default | Protects against |
|---|---|---|
| `maxSessions` | 100 | Total memory/FD exhaustion |
| `maxSessionsPerIp` | 5 | Single-source floods |
| `framesPerSecond` | 200 | CPU from tiny packets |
| `bytesPerSecond` | 256 KiB | Bandwidth abuse |
| `maxPayload` | 64 KiB | Large-frame memory spikes |
| `helloTimeoutMs` | 5 s | Idle unauthenticated sockets |
| `connectTimeoutMs` | 10 s | Stuck ENet connects |
| `wsHardLimit` + `wsHardLimitMs` | 1 MiB / 5 s | Slow readers |
| `upstreamHardLimit` | 1 MiB/s | Server-to-client floods |

Every value is configuration. Raising them raises the blast radius.

## Denial of service

The bridge cannot stop a determined volumetric attack. It can avoid making one
worse:

- Session and per-IP caps bound connection state.
- The hello and connect timers bound half-open work.
- Token buckets bound per-session CPU and bandwidth.
- ENet connect failures are isolated to one session.
- A slow WebSocket reader is closed after the hard-limit grace period.

Operational measures:

- Put the bridge behind a proxy with connection limits and timeouts.
- Rate-limit at the edge by IP.
- Alert on session count, upstream connect failures, and process memory.
- Keep `maxSessions` below the NVGT server's `max_peers` so the bridge fails first
  with a clear 4004 instead of the game server running out of peers.

## Secrets

- Provide `BRIDGE_TOKEN` / `BRIDGE_HMAC_SECRET` through the environment or a
  secrets manager, not a committed config file.
- Restrict the config file's permissions.
- Never log tokens. The bridge logs the `client` field and `hello` metadata, not the
  token.
- Rotate the HMAC secret by accepting the old and new secret during a transition
  (not implemented; plan a restart window) or by using short TTLs and a coordinated
  restart.
- Do not reuse the game's account password as a bridge token.

## Logging and privacy

- Session logs include the client IP, server id, channels, and byte counts.
- They do not include game payloads.
- IP addresses are personal data in some jurisdictions. Set a retention policy and
  restrict access.
- `client.name`/`client.version` are attacker-controlled; treat them as untrusted
  strings and cap their length if you display them.

## What to add for a public game

The current auth is a gate, not an identity system. For a real deployment, add one
of:

- A game-issued session token verified by the bridge (JWT or HMAC with account id),
- A reverse proxy that authenticates the player and forwards a signed identity
  header,
- A short-lived one-time ticket fetched after the game login, with server-side
  replay protection.

Then keep the game's own authorization checks. The bridge never sees game state and
cannot enforce game rules.

## Reporting

This is a pre-1.0 project. Before exposing it publicly, review this document
against your deployment and add the missing pieces (TLS termination, auth, edge
rate limits, monitoring). Do not treat the defaults as a security review.
