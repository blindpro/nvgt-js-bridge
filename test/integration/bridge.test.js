import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { createEchoServer } from "../helpers/enet-echo-server.js";
import { messageQueue, waitFor } from "../helpers/message-queue.js";
import { createBridge } from "../../src/bridge.js";
import { encodeDataFrame, decodeDataFrame } from "../../src/ws/framing.js";

async function open(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return ws;
}

async function hello(ws, channels = 8) {
  const queue = messageQueue(ws);
  ws.send(JSON.stringify({ t: "hello", v: 1, channels }));
  const ready = await queue.nextText((message) => message.t === "ready");
  return { queue, ready };
}

test("relays both directions, preserving channel and reliability", async (t) => {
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

  t.after(async () => {
    await bridge.stop();
    echo.stop();
  });

  const ws = await open(`ws://127.0.0.1:${bridge.address.port}/play/main`);
  const { queue, ready } = await hello(ws);

  assert.equal(ready.v, 1);
  assert.equal(ready.server, "main");
  assert.equal(ready.channels, 8);
  assert.equal(typeof ready.session, "string");

  ws.send(
    encodeDataFrame({
      channel: 3,
      payload: Buffer.from("hello world"),
      reliable: true,
    }),
  );

  await waitFor(() => echo.received.length >= 1);
  assert.equal(echo.received[0].channel, 3);
  assert.equal(echo.received[0].reliable, true);
  assert.equal(echo.received[0].data.toString(), "hello world");

  const echoFrame = decodeDataFrame(await queue.nextBinary(), {
    maxPayload: 65536,
    maxChannels: 8,
  });
  assert.equal(echoFrame.channel, 3);
  assert.equal(echoFrame.payload.toString(), "hello world");

  ws.send(
    encodeDataFrame({
      channel: 4,
      payload: Buffer.from("best effort"),
      reliable: false,
    }),
  );

  await waitFor(() => echo.received.length >= 2);
  assert.equal(echo.received[1].channel, 4);
  assert.equal(echo.received[1].reliable, false);

  const unreliableEcho = decodeDataFrame(await queue.nextBinary(), {
    maxPayload: 65536,
    maxChannels: 8,
  });
  assert.equal(unreliableEcho.channel, 4);
  assert.equal(unreliableEcho.payload.toString(), "best effort");

  const largePayload = Buffer.alloc(4096, 0x5a);
  ws.send(
    encodeDataFrame({
      channel: 6,
      payload: largePayload,
      reliable: true,
    }),
  );

  const largeEcho = decodeDataFrame(await queue.nextBinary(), {
    maxPayload: 65536,
    maxChannels: 8,
  });
  assert.equal(largeEcho.channel, 6);
  assert.equal(largeEcho.payload.length, 4096);
  assert.equal(largeEcho.payload.equals(largePayload), true);

  ws.close();
});

test("rejects a channel outside the negotiated range", async (t) => {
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

  t.after(async () => {
    await bridge.stop();
    echo.stop();
  });

  const ws = await open(`ws://127.0.0.1:${bridge.address.port}/play/main`);
  const { queue } = await hello(ws);

  ws.send(
    encodeDataFrame({
      channel: 9,
      payload: Buffer.from("nope"),
      reliable: true,
    }),
  );

  const error = await queue.nextText((message) => message.t === "error");
  assert.equal(error.code, "bad_channel");

  const closeCode = await new Promise((resolve) => {
    ws.once("close", (code) => resolve(code));
  });
  assert.equal(closeCode, 4002);
});
