import { enet, ENetEventType, ENetPacketFlag } from "enet-js";

if (!process.env.ENET_LIB_PATH) {
  console.error("Set ENET_LIB_PATH to the shared enet library");
  process.exit(2);
}

if (enet.initialize() !== 0) {
  console.error("enet.initialize failed");
  process.exit(1);
}

const PORT = 12345;
const server = enet.host.create({ host: "127.0.0.1", port: PORT }, 8, 8, 0, 0);
const client = enet.host.create(null, 1, 8, 0, 0);
if (!server || !client) {
  console.error("host create failed");
  process.exit(1);
}

let peer = null;
let phase = "connecting";
let timer = null;

function send(target, channel, text, reliable = true) {
  const packet = enet.packet.create(
    Buffer.from(text),
    reliable ? ENetPacketFlag.reliable : 0,
  );
  if (!packet) throw new Error("packet create failed");
  const rc = enet.peer.send(target, channel, packet);
  enet.host.flush(target === peer ? client : server);
  return rc;
}

function pump() {
  for (let i = 0; i < 32; i++) {
    const se = enet.host.service(server, 0);
    if (se.type === ENetEventType.connect) {
      se.peer.data = "server-peer";
      console.log("server: connect from", se.peer.address.host + ":" + se.peer.address.port);
    } else if (se.type === ENetEventType.receive) {
      console.log("server recv ch", se.channelID, JSON.stringify(se.packet.data.toString()));
      send(se.peer, 3, "world:" + se.packet.data.toString());
      enet.packet.destroy(se.packet);
    } else if (se.type === ENetEventType.disconnect) {
      console.log("server: disconnect");
    } else {
      break;
    }
  }

  for (let i = 0; i < 32; i++) {
    const ce = enet.host.service(client, 0);
    if (ce.type === ENetEventType.connect) {
      peer = ce.peer;
      console.log("client: connected, rtt", ce.peer.roundTripTime, "channels", ce.peer.channelCount);
      send(peer, 2, "hello");
      phase = "sent";
    } else if (ce.type === ENetEventType.receive) {
      console.log("client recv ch", ce.channelID, JSON.stringify(ce.packet.data.toString()));
      enet.packet.destroy(ce.packet);
      phase = "done";
      finish(0);
      return;
    } else if (ce.type === ENetEventType.disconnect) {
      console.log("client: disconnect");
      phase = "failed";
      finish(1);
      return;
    } else {
      break;
    }
  }
  timer = setTimeout(pump, 1);
}

function finish(code) {
  if (timer) clearTimeout(timer);
  if (peer) enet.peer.disconnect(peer, 0);
  enet.host.destroy(client);
  enet.host.destroy(server);
  enet.deinitialize();
  setTimeout(() => process.exit(code), 50);
}

setTimeout(() => {
  if (phase !== "done") {
    console.error("timeout in phase", phase);
    finish(1);
  }
}, 5000);

peer = enet.host.connect(client, { host: "127.0.0.1", port: PORT }, 8, 0);
if (!peer) {
  console.error("connect returned null");
  finish(1);
} else {
  console.log("client: connecting");
  pump();
}
