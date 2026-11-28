import {
  enet,
  ENetEventType,
  ENetPacketFlag,
  acquireEnet,
  releaseEnet,
} from "../../src/enet.js";

export function createEchoServer({ port = 0, channels = 8, maxPeers = 16 } = {}) {
  acquireEnet();
  const host = enet.host.create(
    { host: "127.0.0.1", port },
    maxPeers,
    channels,
    0,
    0,
  );
  if (!host) {
    releaseEnet();
    throw new Error("echo server: enet.host.create failed");
  }

  const received = [];
  let timer = null;
  let stopped = false;

  function pump() {
    if (stopped) return;
    for (let i = 0; i < 64; i++) {
      const event = enet.host.service(host, 0);
      if (event.type === ENetEventType.none) break;

      if (event.type === ENetEventType.receive) {
        const reliable = (event.packet.flags & ENetPacketFlag.reliable) !== 0;
        received.push({
          channel: event.channelID,
          reliable,
          data: Buffer.from(event.packet.data),
        });
        const packet = enet.packet.create(
          event.packet.data,
          ENetPacketFlag.reliable,
        );
        if (packet) {
          enet.peer.send(event.peer, event.channelID, packet);
          enet.host.flush(host);
        }
        enet.packet.destroy(event.packet);
      } else if (event.type === ENetEventType.disconnect) {
        event.peer.data = null;
      }
    }
    timer = setTimeout(pump, 1);
  }

  return {
    port: host.address.port,
    received,
    start() {
      if (!timer) timer = setTimeout(pump, 1);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      enet.host.destroy(host);
      releaseEnet();
    },
  };
}
