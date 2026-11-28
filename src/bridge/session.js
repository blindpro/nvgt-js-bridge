import { WebSocket } from "ws";
import { ENetPacketFlag } from "../enet.js";
import {
  decodeDataFrame,
  encodeDataFrame,
  FrameError,
  PROTOCOL_VERSION,
} from "../ws/framing.js";
import {
  ControlError,
  parseControl,
  validateHello,
  validatePing,
} from "../ws/control.js";
import { TokenBucket } from "../util/limits.js";

const STATE = {
  NEW: "new",
  CONNECTING: "connecting",
  READY: "ready",
  CLOSING: "closing",
  CLOSED: "closed",
};

export class Session {
  constructor({
    id,
    ws,
    ip,
    upstream,
    registry,
    config,
    auth,
    logger,
  }) {
    this.id = id;
    this.ws = ws;
    this.ip = ip;
    this.upstream = upstream;
    this.registry = registry;
    this.config = config;
    this.auth = auth;
    this.logger = logger.child({ session: id, ip });

    this.state = STATE.NEW;
    this.peer = null;
    this.peerDisconnected = false;
    this.channels = 0;
    this.finished = false;
    this.lastPong = Date.now();

    this.frames = new TokenBucket(config.limits.framesPerSecond);
    this.bytes = new TokenBucket(config.limits.bytesPerSecond);
    this.outbound = { start: Date.now(), bytes: 0 };
    this.stats = { bytesIn: 0, bytesOut: 0 };
    this.wsHardSince = 0;

    this.helloTimeout = null;
    this.connectTimeout = null;
    this.statsTimer = null;
    this.pingTimer = null;
    this.closeTimer = null;

    this.bindSocket();
    this.helloTimeout = setTimeout(() => {
      this.fail("bad_hello", "no hello before timeout", 4002);
    }, config.limits.helloTimeoutMs);
  }

  bindSocket() {
    this.ws.on("message", (data, isBinary) => this.onMessage(data, isBinary));
    this.ws.on("close", () => this.onWsClose());
    this.ws.on("error", (error) => {
      this.logger.warn("websocket error", { error: error.message });
    });
    this.ws.on("pong", () => {
      this.lastPong = Date.now();
    });
  }

  onMessage(data, isBinary) {
    if (this.state === STATE.CLOSING || this.state === STATE.CLOSED) return;
    this.lastPong = Date.now();

    try {
      if (isBinary) {
        this.onBinary(data);
      } else {
        this.onText(data.toString("utf8"));
      }
    } catch (error) {
      const code = error.code ?? "internal";
      const wsCode =
        code === "frame_too_large" ? 1009
        : code === "rate_limited" ? 4004
        : code === "internal" ? 1011
        : 4002;
      this.fail(code, error.message, wsCode);
    }
  }

  onText(text) {
    const message = parseControl(text);
    switch (message.t) {
      case "hello":
        if (this.state !== STATE.NEW) {
          throw new ControlError("bad_hello", "hello already received");
        }
        this.onHello(message);
        return;
      case "ping": {
        const { id } = validatePing(message);
        this.sendControl({
          t: "pong",
          id,
          rttMs: this.peer?.roundTripTime ?? null,
        });
        return;
      }
      case "bye":
        this.logger.info("client bye", { reason: message.reason ?? null });
        this.beginClose({ wsCode: 1000, reason: "client bye" });
        return;
      default:
        this.logger.debug("ignoring control", { t: message.t });
        return;
    }
  }

  onHello(message) {
    const hello = validateHello(message, {
      maxChannels: this.upstream.config.channels,
    });

    const result = this.auth(hello.token, {
      serverId: this.upstream.id,
      ip: this.ip,
    });
    if (!result.ok) {
      this.fail(result.code ?? "unauthorized", result.message ?? "unauthorized", 4003);
      return;
    }

    this.channels = hello.channels;
    this.state = STATE.CONNECTING;
    if (this.helloTimeout) clearTimeout(this.helloTimeout);
    this.helloTimeout = null;

    this.logger.info("hello accepted", {
      channels: this.channels,
      client: hello.client,
    });

    try {
      this.peer = this.upstream.connect(this);
    } catch (error) {
      this.logger.error("upstream connect failed", { error: error.message });
      this.fail(error.code ?? "upstream_unreachable", error.message, 4001);
      return;
    }

    this.connectTimeout = setTimeout(() => {
      if (this.state === STATE.CONNECTING) {
        this.logger.warn("upstream connect timeout");
        this.fail("upstream_timeout", "upstream did not accept the connection", 4001);
        this.upstream.reset(this);
      }
    }, this.upstream.config.connectTimeoutMs);
  }

  onBinary(data) {
    if (this.state !== STATE.READY) {
      throw new FrameError("bad_frame", "binary frame before ready");
    }
    const frame = decodeDataFrame(data, {
      maxPayload: this.config.ws.maxPayload,
      maxChannels: this.channels,
    });

    if (!this.frames.take(1) || !this.bytes.take(frame.payload.length)) {
      throw new FrameError("rate_limited", "session packet budget exceeded");
    }

    this.stats.bytesIn += frame.payload.length;
    const ok = this.upstream.send(
      this,
      frame.channel,
      frame.payload,
      frame.reliable,
    );
    if (!ok) {
      this.logger.warn("enet send failed", {
        channel: frame.channel,
        reliable: frame.reliable,
        length: frame.payload.length,
      });
    }
  }

  onPeerConnect(peer) {
    this.peer = peer;
    if (this.state === STATE.CLOSING || this.state === STATE.CLOSED) {
      this.upstream.disconnect(this, true);
      return;
    }
    if (this.state !== STATE.CONNECTING) {
      this.logger.warn("unexpected peer connect", { state: this.state });
      return;
    }

    if (this.connectTimeout) clearTimeout(this.connectTimeout);
    this.connectTimeout = null;
    this.state = STATE.READY;

    this.sendControl({
      t: "ready",
      v: PROTOCOL_VERSION,
      session: this.id,
      server: this.upstream.id,
      channels: this.channels,
      peerId: null,
    });

    this.logger.info("session ready", {
      channels: this.channels,
      rttMs: peer.roundTripTime,
    });
    this.startTimers();
  }

  onPeerReceive(channel, packet) {
    if (this.state !== STATE.READY) return;
    if (channel >= this.channels) {
      this.logger.warn("upstream sent on unnegotiated channel", { channel });
      return;
    }
    if (this.ws.readyState !== WebSocket.OPEN) return;

    const reliable = (packet.flags & ENetPacketFlag.reliable) !== 0;
    const payload = packet.data;
    const length = payload.length;

    if (this.ws.bufferedAmount > this.config.limits.wsHardLimit) {
      if (!this.wsHardSince) this.wsHardSince = Date.now();
      if (Date.now() - this.wsHardSince >= this.config.limits.wsHardLimitMs) {
        this.fail("rate_limited", "websocket is not draining", 4004);
      }
      return;
    }
    this.wsHardSince = 0;
    if (this.outbound.bytes > this.config.limits.upstreamHardLimit) {
      this.fail("rate_limited", "upstream send budget exceeded", 4004);
      return;
    }
    if (!reliable && this.ws.bufferedAmount > this.config.limits.wsHighWater) {
      return;
    }
    if (!reliable && this.outbound.bytes > this.config.limits.upstreamHighWater) {
      return;
    }

    this.stats.bytesOut += length;
    this.noteOutbound(length);

    const frame = encodeDataFrame({ channel, payload, reliable: false });
    this.ws.send(frame, { binary: true }, (error) => {
      if (error) this.logger.warn("websocket send failed", { error: error.message });
    });
  }

  noteOutbound(bytes) {
    const now = Date.now();
    if (now - this.outbound.start >= 1000) {
      this.outbound.start = now;
      this.outbound.bytes = 0;
    }
    this.outbound.bytes += bytes;
  }

  onPeerDisconnect() {
    this.peerDisconnected = true;
    if (this.state === STATE.CLOSED) return;
    if (this.state === STATE.CLOSING) {
      this.finish();
      return;
    }

    this.state = STATE.CLOSING;
    this.logger.info("upstream disconnected");
    this.sendControl({
      t: "bye",
      reason: "upstream_closed",
      message: "the game server closed the connection",
    });
    this.closeWs(4000, "upstream closed");
    this.finish();
  }

  onWsClose() {
    if (this.state === STATE.CLOSED) return;
    this.logger.info("websocket closed", { state: this.state });
    this.state = STATE.CLOSING;
    this.clearTimers();

    if (this.peer && !this.peerDisconnected) {
      this.upstream.disconnect(this, true);
      this.closeTimer = setTimeout(() => {
        this.upstream.reset(this);
        this.finish();
      }, this.config.limits.closeGraceMs);
    } else {
      this.finish();
    }
  }

  startTimers() {
    this.statsTimer = setInterval(() => this.sendStats(), 1000);
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastPong > this.config.ws.pongTimeoutMs) {
        this.fail("bad_frame", "no pong before timeout", 4002);
        return;
      }
      if (this.ws.readyState === WebSocket.OPEN) this.ws.ping();
    }, this.config.ws.pingIntervalMs);
  }

  sendStats() {
    if (this.state !== STATE.READY) return;
    const peer = this.peer;
    const loss = peer ? (peer.packetLoss / 65536) * 100 : 0;
    this.sendControl({
      t: "stats",
      rttMs: peer ? peer.roundTripTime : null,
      lossPct: Math.round(loss * 100) / 100,
      outBytesPerSec: this.outbound.bytes,
      wsBufferedBytes: this.ws.bufferedAmount ?? 0,
      bytesIn: this.stats.bytesIn,
      bytesOut: this.stats.bytesOut,
    });
  }

  sendControl(message) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(message));
    } catch (error) {
      this.logger.warn("control send failed", { error: error.message });
    }
  }

  closeWs(code, reason) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.close(code, String(reason ?? "").slice(0, 120));
    } catch (error) {
      this.logger.warn("websocket close failed", { error: error.message });
    }
  }

  fail(code, message, wsCode) {
    if (this.state === STATE.CLOSED || this.state === STATE.CLOSING) return;
    this.logger.warn("session failed", { code, message });
    this.sendControl({ t: "error", code, message });
    this.beginClose({ wsCode, reason: code, errorCode: code });
  }

  beginClose({ wsCode, reason }) {
    if (this.state === STATE.CLOSED) return;
    this.state = STATE.CLOSING;
    this.clearTimers();
    this.closeWs(wsCode, reason);

    if (this.peer && !this.peerDisconnected) {
      this.upstream.disconnect(this, true);
      this.closeTimer = setTimeout(() => {
        this.upstream.reset(this);
        this.finish();
      }, this.config.limits.closeGraceMs);
    } else {
      this.finish();
    }
  }

  clearTimers() {
    for (const key of [
      "helloTimeout",
      "connectTimeout",
      "statsTimer",
      "pingTimer",
    ]) {
      if (this[key]) {
        clearTimeout(this[key]);
        clearInterval(this[key]);
        this[key] = null;
      }
    }
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    this.clearTimers();
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.peer && !this.peerDisconnected) {
      this.upstream.reset(this);
    }
    this.peer = null;
    this.peerDisconnected = true;
    this.upstream.forget(this);
    this.registry.remove(this);
    this.state = STATE.CLOSED;
    if (this.ws.readyState === WebSocket.OPEN) this.ws.terminate();
    this.logger.info("session closed");
  }

  shutdown() {
    if (this.state === STATE.CLOSED) return;
    this.sendControl({
      t: "bye",
      reason: "shutting_down",
      message: "the bridge is shutting down",
    });
    this.state = STATE.CLOSING;
    this.clearTimers();
    this.closeWs(4005, "bridge shutting down");
    if (this.peer && !this.peerDisconnected) this.upstream.reset(this);
    this.peer = null;
    this.peerDisconnected = true;
    this.finish();
  }
}
