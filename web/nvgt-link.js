const PROTOCOL_VERSION = 1;
const TYPE_DATA = 1;
const FLAG_RELIABLE = 1;
const HEADER_SIZE = 8;

const encoder = new TextEncoder();

function toBytes(payload) {
  if (typeof payload === "string") return encoder.encode(payload);
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  throw new TypeError("payload must be a string, ArrayBuffer, or typed array");
}

function asArrayBuffer(data) {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  }
  throw new TypeError("expected an ArrayBuffer");
}

export function encodeFrame({ channel, payload, reliable = true }) {
  if (!Number.isInteger(channel) || channel < 0 || channel > 255) {
    throw new RangeError("channel must be an integer in 0..255");
  }
  const body = toBytes(payload);
  const frame = new Uint8Array(HEADER_SIZE + body.byteLength);
  frame[0] = PROTOCOL_VERSION;
  frame[1] = TYPE_DATA;
  frame[2] = channel;
  frame[3] = reliable ? FLAG_RELIABLE : 0;
  new DataView(frame.buffer).setUint32(4, body.byteLength, true);
  frame.set(body, HEADER_SIZE);
  return frame;
}

export function decodeFrame(data) {
  const bytes = asArrayBuffer(data);
  if (bytes.byteLength < HEADER_SIZE) throw new Error("frame shorter than header");
  const view = new DataView(bytes);
  if (view.getUint8(0) !== PROTOCOL_VERSION) throw new Error("unsupported frame version");
  if (view.getUint8(1) !== TYPE_DATA) throw new Error("unsupported frame type");
  const channel = view.getUint8(2);
  const flags = view.getUint8(3);
  if (flags & ~FLAG_RELIABLE) throw new Error("reserved flag bits set");
  const length = view.getUint32(4, true);
  if (bytes.byteLength !== HEADER_SIZE + length) throw new Error("frame length mismatch");
  return {
    channel,
    reliable: (flags & FLAG_RELIABLE) !== 0,
    data: new Uint8Array(bytes, HEADER_SIZE, length),
  };
}

const FATAL_CLOSE_CODES = new Set([4002, 4003, 4004]);

export class NvgtLink {
  constructor(url, options = {}) {
    const reconnectDefaults = {
      minDelayMs: 500,
      maxDelayMs: 8000,
      factor: 1.7,
      jitter: 0.2,
    };

    this.url = url;
    this.options = {
      channels: 8,
      token: null,
      client: { name: "nvgt-link", version: "0.1.0" },
      autoReconnect: true,
      connectTimeoutMs: 10000,
      pingIntervalMs: 5000,
      maxBufferedAmount: 1048576,
      ...options,
      reconnect: { ...reconnectDefaults, ...(options.reconnect ?? {}) },
    };

    this.ws = null;
    this.state = "idle";
    this.ready = null;
    this.stats = null;
    this.rttMs = null;

    this.listeners = new Map();
    this.connectPromise = null;
    this.connectResolve = null;
    this.connectReject = null;
    this.connectTimer = null;
    this.pingTimer = null;
    this.reconnectTimer = null;

    this.pingSeq = 0;
    this.pingSentAt = new Map();
    this.intentional = false;
    this.attempt = 0;
    this.everReady = false;
  }

  get connected() {
    return this.state === "ready";
  }

  on(event, handler) {
    let handlers = this.listeners.get(event);
    if (!handlers) {
      handlers = new Set();
      this.listeners.set(event, handlers);
    }
    handlers.add(handler);
    return () => handlers.delete(handler);
  }

  off(event, handler) {
    this.listeners.get(event)?.delete(handler);
  }

  emit(event, payload) {
    const handlers = this.listeners.get(event);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      try {
        handler(payload);
      } catch (error) {
        console.error(`[nvgt-link] ${event} handler failed`, error);
      }
    }
  }

  connect() {
    if (this.state === "ready") return Promise.resolve(this.ready);
    if (this.connectPromise) return this.connectPromise;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.intentional = false;
    this.connectPromise = new Promise((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
      try {
        this.open();
      } catch (error) {
        this.failConnect(error);
      }
    });

    const clear = () => {
      this.connectPromise = null;
    };
    this.connectPromise.then(clear, clear);
    return this.connectPromise;
  }

  open() {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    this.state = "connecting";
    ws.binaryType = "arraybuffer";

    this.connectTimer = setTimeout(() => {
      this.failConnect(new Error("timed out waiting for the bridge to become ready"));
      try {
        ws.close();
      } catch {
        // already closed
      }
    }, this.options.connectTimeoutMs);

    ws.addEventListener("open", () => this.sendHello());
    ws.addEventListener("message", (event) => this.onMessage(event));
    ws.addEventListener("close", (event) => this.onClose(event));
    ws.addEventListener("error", () => {});
  }

  token() {
    const token = this.options.token;
    return typeof token === "function" ? token() : token || null;
  }

  sendHello() {
    const hello = {
      t: "hello",
      v: PROTOCOL_VERSION,
      channels: this.options.channels,
    };
    if (this.options.client) hello.client = this.options.client;
    const token = this.token();
    if (token) hello.token = token;
    this.sendControl(hello);
  }

  sendControl(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  onMessage(event) {
    if (typeof event.data !== "string") {
      let frame;
      try {
        frame = decodeFrame(event.data);
      } catch (error) {
        this.emit("error", { code: "bad_frame", message: error.message });
        return;
      }
      this.emit("packet", frame);
      return;
    }

    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      this.emit("error", { code: "bad_control", message: "bridge sent invalid JSON" });
      return;
    }
    if (!message || typeof message.t !== "string") return;

    switch (message.t) {
      case "ready": {
        if (this.connectTimer) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        this.state = "ready";
        this.ready = message;
        this.attempt = 0;
        this.startPing();

        const resolve = this.connectResolve;
        this.connectResolve = null;
        this.connectReject = null;
        this.emit("ready", message);
        if (this.everReady) this.emit("reconnected", message);
        this.everReady = true;
        resolve?.(message);
        return;
      }
      case "stats":
        this.stats = message;
        this.emit("stats", message);
        return;
      case "pong": {
        const sentAt = this.pingSentAt.get(message.id);
        if (sentAt != null) {
          this.pingSentAt.delete(message.id);
          this.rttMs = Math.round(performance.now() - sentAt);
          this.emit("latency", {
            id: message.id,
            rttMs: this.rttMs,
            serverRttMs: message.rttMs ?? null,
          });
        }
        return;
      }
      case "error":
        this.emit("error", message);
        this.failConnect(
          new Error(`${message.code ?? "error"}: ${message.message ?? "bridge error"}`),
        );
        return;
      case "bye":
        this.emit("bye", message);
        return;
      default:
        return;
    }
  }

  onClose(event) {
    if (this.ws && this.ws !== event.target) return;
    this.stopPing();
    this.ws = null;
    const wasReady = this.state === "ready";
    this.state = "closed";
    this.failConnect(new Error(`websocket closed (${event.code})`));
    this.emit("close", {
      code: event.code,
      reason: event.reason,
      wasClean: event.wasClean,
      wasReady,
    });

    if (
      !this.intentional &&
      this.options.autoReconnect &&
      !FATAL_CLOSE_CODES.has(event.code)
    ) {
      this.scheduleReconnect();
    }
  }

  failConnect(error) {
    if (!this.connectReject) return;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    reject(error);
  }

  scheduleReconnect() {
    if (this.intentional || this.reconnectTimer || this.state === "ready") return;
    this.state = "reconnecting";
    const { minDelayMs, maxDelayMs, factor, jitter } = this.options.reconnect;
    const base = Math.min(maxDelayMs, minDelayMs * Math.pow(factor, this.attempt));
    const delayMs = Math.max(
      0,
      Math.round(base * (1 + (Math.random() * 2 - 1) * jitter)),
    );
    this.attempt += 1;
    this.emit("reconnecting", { attempt: this.attempt, delayMs });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((error) => {
        this.emit("error", { code: "reconnect_failed", message: error.message });
        this.scheduleReconnect();
      });
    }, delayMs);
  }

  startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => this.ping(), this.options.pingIntervalMs);
  }

  stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  ping() {
    if (this.state !== "ready") return null;
    if (this.pingSentAt.size > 64) this.pingSentAt.clear();
    const id = ++this.pingSeq;
    this.pingSentAt.set(id, performance.now());
    if (!this.sendControl({ t: "ping", id })) {
      this.pingSentAt.delete(id);
      return null;
    }
    return id;
  }

  send(channel, payload, { reliable = true } = {}) {
    if (this.state !== "ready" || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (this.ready && (channel < 0 || channel >= this.ready.channels)) {
      this.emit("error", {
        code: "bad_channel",
        message: `channel ${channel} not in 0..${this.ready.channels - 1}`,
      });
      return false;
    }
    if (this.ws.bufferedAmount > this.options.maxBufferedAmount) {
      this.emit("backpressure", { bufferedAmount: this.ws.bufferedAmount });
      return false;
    }
    if (!reliable && this.ws.bufferedAmount > 0) return false;

    let frame;
    try {
      frame = encodeFrame({ channel, payload, reliable });
    } catch (error) {
      this.emit("error", { code: "bad_send", message: error.message });
      return false;
    }

    try {
      this.ws.send(frame);
      return true;
    } catch (error) {
      this.emit("error", { code: "send_failed", message: error.message });
      return false;
    }
  }

  close(code = 1000, reason = "client closed") {
    this.intentional = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPing();
    this.failConnect(new Error("client closed the connection"));

    const ws = this.ws;
    this.ws = null;
    this.state = "closed";
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(code, reason);
      } catch {
        try {
          ws.close();
        } catch {
          // already closing
        }
      }
    }
  }
}

export { PROTOCOL_VERSION };
