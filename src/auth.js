import { createHmac, timingSafeEqual } from "node:crypto";

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function verifyHmacToken(token, secret, serverId, nowSeconds) {
  const parts = String(token).split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp < nowSeconds) return false;
  const expected = createHmac("sha256", secret)
    .update(`${exp}.${serverId}`)
    .digest("base64url");
  return safeEqual(parts[2], expected);
}

export function createAuthenticator(auth = {}) {
  const mode = auth.mode ?? "none";

  if (mode === "none") {
    return () => ({ ok: true });
  }

  if (mode === "token") {
    if (!auth.token) throw new Error("auth.mode=token requires auth.token");
    return (token) =>
      typeof token === "string" && safeEqual(token, auth.token)
        ? { ok: true }
        : { ok: false, code: "unauthorized", message: "invalid token" };
  }

  if (mode === "hmac") {
    if (!auth.hmacSecret) throw new Error("auth.mode=hmac requires auth.hmacSecret");
    return (token, { serverId } = {}) => {
      if (typeof token !== "string") {
        return { ok: false, code: "unauthorized", message: "missing token" };
      }
      const now = Math.floor(Date.now() / 1000);
      return verifyHmacToken(token, auth.hmacSecret, serverId ?? "", now)
        ? { ok: true }
        : { ok: false, code: "unauthorized", message: "invalid or expired token" };
    };
  }

  throw new Error(`unknown auth.mode: ${mode}`);
}

export function signHmacToken(secret, serverId, ttlSeconds = 300) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = createHmac("sha256", secret)
    .update(`${exp}.${serverId}`)
    .digest("base64url");
  return `v1.${exp}.${sig}`;
}
