import {
  enet,
  ENetEventType,
  ENetPacketFlag,
  acquireEnet,
  releaseEnet,
} from "../enet.js";

export class Upstream {
  constructor(id, config, { logger, tickMs }) {
    this.id = id;
    this.config = config;
    this.logger = logger;
    this.tickMs = tickMs;
    this.host = null;
    this.sessions = new Set();
    this.timer = null;
    this.stopped = false;
  }

  start() {
    if (this.host) return;
    acquireEnet();
    this.host = enet.host.create(
      null,
      this.config.maxSessions,
      this.config.channels,
      0,
      0,
    );
    if (!this.host) {
      releaseEnet();
      throw new Error(`upstream ${this.id}: enet.host.create failed`);
    }
    this.stopped = false;
    this.schedule();
    this.logger.info("upstream ready", {
      host: this.config.host,
      port: this.config.port,
      channels: this.config.channels,
      maxSessions: this.config.maxSessions,
    });
  }

  schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.pump(), this.tickMs);
  }

  pump() {
    if (this.stopped || !this.host) return;
    try {
      for (let i = 0; i < 256; i++) {
        const event = enet.host.service(this.host, 0);
        if (event.type === ENetEventType.none) break;
        this.handleEvent(event);
      }
    } catch (error) {
      this.logger.error("enet service error", { error: error.message });
    }
    this.schedule();
  }

  findByPeer(peer) {
    for (const session of this.sessions) {
      if (session.peer === peer) return session;
    }
    return null;
  }

  handleEvent(event) {
    const session = event.peer?.data ?? this.findByPeer(event.peer);

    switch (event.type) {
      case ENetEventType.connect: {
        if (!session) {
          this.logger.warn("connect event without session");
          enet.peer.disconnect(event.peer, 0);
          return;
        }
        event.peer.data = session;
        session.onPeerConnect(event.peer);
        return;
      }
      case ENetEventType.receive: {
        try {
          if (session) session.onPeerReceive(event.channelID, event.packet);
        } finally {
          enet.packet.destroy(event.packet);
        }
        return;
      }
      case ENetEventType.disconnect: {
        event.peer.data = null;
        if (session) session.onPeerDisconnect();
        return;
      }
      default:
        return;
    }
  }

  connect(session) {
    if (!this.host) throw new Error(`upstream ${this.id} is not running`);
    if (this.sessions.size >= this.config.maxSessions) {
      const error = new Error(`upstream ${this.id} is at capacity`);
      error.code = "upstream_full";
      throw error;
    }
    const peer = enet.host.connect(
      this.host,
      { host: this.config.host, port: this.config.port },
      this.config.channels,
      0,
    );
    if (!peer) throw new Error(`upstream ${this.id}: enet.host.connect failed`);
    peer.data = session;
    this.sessions.add(session);
    return peer;
  }

  send(session, channel, payload, reliable) {
    if (!this.host || !session.peer) return false;
    const packet = enet.packet.create(
      payload,
      reliable ? ENetPacketFlag.reliable : 0,
    );
    if (!packet) return false;
    const result = enet.peer.send(session.peer, channel, packet);
    if (result < 0) {
      enet.packet.destroy(packet);
      return false;
    }
    enet.host.flush(this.host);
    return true;
  }

  disconnect(session, graceful = true) {
    if (!session.peer) return;
    if (graceful) enet.peer.disconnect(session.peer, 0);
    else enet.peer.reset(session.peer);
  }

  reset(session) {
    if (!session.peer) return;
    enet.peer.reset(session.peer);
  }

  forget(session) {
    this.sessions.delete(session);
  }

  stats() {
    return {
      id: this.id,
      host: this.config.host,
      port: this.config.port,
      sessions: this.sessions.size,
      peers: this.host?.peerCount ?? 0,
      totalSentPackets: this.host?.totalSentPackets ?? 0,
      totalReceivedPackets: this.host?.totalReceivedPackets ?? 0,
    };
  }

  shutdown() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const session of this.sessions) {
      if (session.peer) enet.peer.reset(session.peer);
      session.peer = null;
    }
    this.sessions.clear();
    if (this.host) {
      enet.host.destroy(this.host);
      this.host = null;
    }
    releaseEnet();
  }
}
