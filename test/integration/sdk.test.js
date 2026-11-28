import test from "node:test";
import assert from "node:assert/strict";
import { createEchoServer } from "../helpers/enet-echo-server.js";
import { waitFor } from "../helpers/message-queue.js";
import { createBridge } from "../../src/bridge.js";
import { NvgtLink } from "../../web/nvgt-link.js";

test("browser SDK connects, sends, and receives", async (t) => {
  const echo = createEchoServer();
  echo.start();

  const bridge = await createBridge({
    logLevel: "error",
    ws: { host: "127.0.0.1", port: 0, origins: ["*"] },
    limits: { helloTimeoutMs: 2000 },
    upstreams: {
      main: {
        host: "127.0.0.1",
        port: echo.port,
        channels: 8,
        maxSessions: 8,
        connectTimeoutMs: 3000,
      },
    },
  });
  await bridge.start();

  const link = new NvgtLink(`ws://127.0.0.1:${bridge.address.port}/play/main`, {
    channels: 8,
    autoReconnect: false,
  });

  t.after(async () => {
    link.close();
    await bridge.stop();
    echo.stop();
  });

  const packets = [];
  link.on("packet", (packet) => packets.push(packet));

  const ready = await link.connect();
  assert.equal(ready.server, "main");
  assert.equal(ready.channels, 8);
  assert.equal(link.connected, true);

  const sent = link.send(3, "hello from the SDK", { reliable: true });
  assert.equal(sent, true);

  await waitFor(() => packets.length >= 1);
  assert.equal(packets[0].channel, 3);
  assert.equal(new TextDecoder().decode(packets[0].data), "hello from the SDK");

  link.close();
  assert.equal(link.connected, false);
});
