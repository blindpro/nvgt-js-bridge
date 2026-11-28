import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { Session } from "./session.js";
import { clientIp } from "../ws/request.js";

export class Registry {
  constructor({ config, logger, auth }) {
    this.config = config;
    this.logger = logger;
    this.auth = auth;
    this.sessions = new Map();
    this.byIp = new Map();
  }

  createSession({ ws, req, serverId, upstream }) {
    const ip = clientIp(req, this.config.ws.trustProxy);

    if (this.sessions.size >= this.config.limits.maxSessions) {
      this.reject(ws, "session_limit", "the bridge is at capacity", 4004);
      return null;
    }
    const perIp = this.byIp.get(ip) ?? 0;
    if (perIp >= this.config.limits.maxSessionsPerIp) {
      this.reject(ws, "session_limit", "too many sessions from this address", 4004);
      return null;
    }

    const id = randomUUID();
    const session = new Session({
      id,
      ws,
      ip,
      upstream,
      registry: this,
      config: this.config,
      auth: this.auth,
      logger: this.logger,
    });

    this.sessions.set(id, session);
    this.byIp.set(ip, perIp + 1);
    this.logger.info("session opened", {
      session: id,
      ip,
      server: serverId,
      total: this.sessions.size,
    });
    return session;
  }

  reject(ws, code, message, wsCode) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ t: "error", code, message }));
        ws.close(wsCode, code);
      }
    } catch {
      ws.terminate();
    }
  }

  remove(session) {
    if (!this.sessions.delete(session.id)) return;
    const count = (this.byIp.get(session.ip) ?? 1) - 1;
    if (count <= 0) this.byIp.delete(session.ip);
    else this.byIp.set(session.ip, count);
    this.logger.info("session removed", {
      session: session.id,
      total: this.sessions.size,
    });
  }

  shutdown() {
    const all = [...this.sessions.values()];
    for (const session of all) session.shutdown();
    this.sessions.clear();
    this.byIp.clear();
  }

  stats() {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      ip: session.ip,
      server: session.upstream.id,
      state: session.state,
      channels: session.channels,
      rttMs: session.peer?.roundTripTime ?? null,
      bytesIn: session.stats.bytesIn,
      bytesOut: session.stats.bytesOut,
    }));
  }
}
