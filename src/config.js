import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

export const DEFAULTS = {
  logLevel: "info",
  tickMs: 1,
  ws: {
    host: "127.0.0.1",
    port: 8080,
    path: "/play",
    maxPayload: 65536,
    origins: ["*"],
    allowMissingOrigin: true,
    trustProxy: false,
    staticDir: null,
    pingIntervalMs: 15000,
    pongTimeoutMs: 45000,
  },
  auth: {
    mode: "none",
    token: "",
    hmacSecret: "",
  },
  limits: {
    maxSessions: 100,
    maxSessionsPerIp: 5,
    framesPerSecond: 200,
    bytesPerSecond: 262144,
    wsHighWater: 262144,
    wsHardLimit: 1048576,
    wsHardLimitMs: 5000,
    upstreamHighWater: 65536,
    upstreamHardLimit: 1048576,
    helloTimeoutMs: 5000,
    closeGraceMs: 3000,
  },
  upstreams: {},
};

const UPSTREAM_DEFAULTS = {
  host: "127.0.0.1",
  port: 7777,
  channels: 8,
  maxSessions: 50,
  connectTimeoutMs: 10000,
};

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function merge(base, override) {
  if (!isPlainObject(override)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(base[key])
      ? merge(base[key], value)
      : value;
  }
  return out;
}

function fail(message) {
  throw new Error(`config: ${message}`);
}

export function normalizeConfig(raw = {}) {
  const config = merge(DEFAULTS, raw);
  config.upstreams = {};

  for (const [id, value] of Object.entries(raw.upstreams ?? {})) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      fail(`upstream id "${id}" must match [A-Za-z0-9_-]{1,64}`);
    }
    config.upstreams[id] = merge(UPSTREAM_DEFAULTS, value);
  }

  if (!Number.isInteger(config.ws.port) || config.ws.port < 0 || config.ws.port > 65535) {
    fail("ws.port must be 0..65535");
  }
  if (!Number.isInteger(config.ws.maxPayload) || config.ws.maxPayload < 8) {
    fail("ws.maxPayload must be an integer >= 8");
  }
  if (!Array.isArray(config.ws.origins)) fail("ws.origins must be an array");
  for (const key of ["pingIntervalMs", "pongTimeoutMs"]) {
    if (!Number.isFinite(config.ws[key]) || config.ws[key] < 1) {
      fail(`ws.${key} must be a positive number`);
    }
  }
  if (!Number.isInteger(config.tickMs) || config.tickMs < 1) fail("tickMs must be >= 1");

  const limits = config.limits;
  for (const key of [
    "maxSessions",
    "maxSessionsPerIp",
    "framesPerSecond",
    "bytesPerSecond",
    "wsHighWater",
    "wsHardLimit",
    "wsHardLimitMs",
    "upstreamHighWater",
    "upstreamHardLimit",
    "helloTimeoutMs",
    "closeGraceMs",
  ]) {
    if (!Number.isFinite(limits[key]) || limits[key] < 1) {
      fail(`limits.${key} must be a positive number`);
    }
  }

  if (Object.keys(config.upstreams).length === 0) {
    fail("at least one upstream must be configured");
  }

  for (const [id, up] of Object.entries(config.upstreams)) {
    if (typeof up.host !== "string" || up.host.length === 0) {
      fail(`upstreams.${id}.host must be a non-empty string`);
    }
    if (!Number.isInteger(up.port) || up.port < 1 || up.port > 65535) {
      fail(`upstreams.${id}.port must be 1..65535`);
    }
    if (!Number.isInteger(up.channels) || up.channels < 1 || up.channels > 255) {
      fail(`upstreams.${id}.channels must be 1..255`);
    }
    if (!Number.isInteger(up.maxSessions) || up.maxSessions < 1) {
      fail(`upstreams.${id}.maxSessions must be >= 1`);
    }
    if (!Number.isInteger(up.connectTimeoutMs) || up.connectTimeoutMs < 100) {
      fail(`upstreams.${id}.connectTimeoutMs must be >= 100`);
    }
  }

  if (config.auth.mode === "token" && !config.auth.token) {
    fail("auth.mode=token requires auth.token");
  }
  if (config.auth.mode === "hmac" && !config.auth.hmacSecret) {
    fail("auth.mode=hmac requires auth.hmacSecret");
  }
  if (!["none", "token", "hmac"].includes(config.auth.mode)) {
    fail(`auth.mode must be none, token or hmac (got ${config.auth.mode})`);
  }

  return config;
}

function applyEnv(raw, env) {
  const out = merge({}, raw);
  const set = (obj, key, value) => {
    if (value !== undefined && value !== "") obj[key] = value;
  };

  out.ws ??= {};
  set(out.ws, "host", env.BRIDGE_WS_HOST);
  if (env.BRIDGE_WS_PORT) out.ws.port = Number(env.BRIDGE_WS_PORT);
  set(out.ws, "path", env.BRIDGE_WS_PATH);
  set(out.ws, "staticDir", env.BRIDGE_STATIC_DIR);
  if (env.BRIDGE_ORIGINS) {
    out.ws.origins = env.BRIDGE_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (env.BRIDGE_TRUST_PROXY === "1") out.ws.trustProxy = true;

  if (env.BRIDGE_TOKEN) {
    out.auth = { ...(out.auth ?? {}), mode: "token", token: env.BRIDGE_TOKEN };
  }
  if (env.BRIDGE_HMAC_SECRET) {
    out.auth = { ...(out.auth ?? {}), mode: "hmac", hmacSecret: env.BRIDGE_HMAC_SECRET };
  }
  set(out, "logLevel", env.BRIDGE_LOG_LEVEL);

  if (env.BRIDGE_UPSTREAM_HOST || env.BRIDGE_UPSTREAM_PORT) {
    const existing = out.upstreams?.main ?? {};
    out.upstreams = {
      ...(out.upstreams ?? {}),
      main: {
        ...existing,
        host: env.BRIDGE_UPSTREAM_HOST ?? existing.host,
        port: env.BRIDGE_UPSTREAM_PORT ? Number(env.BRIDGE_UPSTREAM_PORT) : existing.port,
        channels: env.BRIDGE_UPSTREAM_CHANNELS
          ? Number(env.BRIDGE_UPSTREAM_CHANNELS)
          : existing.channels,
      },
    };
  }

  return out;
}

export function loadConfig({ file, env = process.env } = {}) {
  const configPath = file ?? env.BRIDGE_CONFIG ?? "config.json";
  let raw = {};

  if (configPath && existsSync(configPath)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(configPath, "utf8"));
    } catch (error) {
      throw new Error(`config: cannot parse ${configPath}: ${error.message}`);
    }
    raw = parsed;
  } else if (file || env.BRIDGE_CONFIG) {
    throw new Error(`config: file not found: ${configPath}`);
  }

  raw = applyEnv(raw, env);

  if (Object.keys(raw.upstreams ?? {}).length === 0) {
    if (env.BRIDGE_UPSTREAM_HOST || env.BRIDGE_UPSTREAM_PORT) {
      raw.upstreams = { main: {} };
    }
  }

  return normalizeConfig(raw);
}

export function resolveConfigPath(file) {
  return path.resolve(file ?? process.env.BRIDGE_CONFIG ?? "config.json");
}
