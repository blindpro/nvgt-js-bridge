import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { WebSocketServer } from "ws";
import { originAllowed } from "./request.js";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function rejectUpgrade(socket, status, reason) {
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
  socket.destroy();
}

export function createWsServer({ config, registry, upstreams, logger }) {
  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      logger.error("http handler failed", { error: error.message });
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
      else res.destroy();
    });
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.ws.maxPayload,
    perMessageDeflate: false,
  });

  const basePath = config.ws.path.replace(/\/+$/, "");

  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, "http://bridge.local");
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    let serverId = null;
    if (url.pathname.startsWith(basePath + "/")) {
      serverId = decodeURIComponent(url.pathname.slice(basePath.length + 1));
    } else if (url.pathname === basePath) {
      serverId = url.searchParams.get("server");
    }

    if (!serverId || !upstreams.has(serverId)) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (!originAllowed(req.headers.origin, config)) {
      logger.warn("origin denied", { origin: req.headers.origin ?? null, server: serverId });
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, serverId);
    });
  });

  wss.on("connection", (ws, req, serverId) => {
    const upstream = upstreams.get(serverId);
    if (!upstream) {
      ws.close(4001, "unknown server");
      return;
    }
    registry.createSession({ ws, req, serverId, upstream });
  });

  async function handleHttp(req, res) {
    const url = new URL(req.url, "http://bridge.local");

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    if (url.pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        uptimeSeconds: Math.round(process.uptime()),
        sessions: registry.sessions.size,
        upstreams: [...upstreams.values()].map((u) => u.stats()),
      });
      return;
    }

    if (url.pathname === "/stats") {
      sendJson(res, 200, {
        sessions: registry.stats(),
        upstreams: [...upstreams.values()].map((u) => u.stats()),
      });
      return;
    }

    if (url.pathname.startsWith(basePath)) {
      sendJson(res, 426, { error: "upgrade_required" });
      return;
    }

    if (config.ws.staticDir) {
      const served = await serveStatic(url.pathname, res);
      if (served) return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  async function serveStatic(pathname, res) {
    const root = path.resolve(config.ws.staticDir);
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const filePath = path.resolve(root, relative);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) return false;

    let info;
    try {
      info = await stat(filePath);
    } catch {
      return false;
    }
    if (!info.isFile()) return false;

    const body = await readFile(filePath);
    const type = CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
    return true;
  }

  return { server, wss };
}
