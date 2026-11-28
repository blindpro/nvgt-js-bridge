import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createBridge } from "../src/bridge.js";
import { encodeDataFrame, decodeDataFrame } from "../src/ws/framing.js";
import { messageQueue } from "../test/helpers/message-queue.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 12345;

function resolveServer() {
  if (process.env.NVGT_ECHO_EXE) return { command: process.env.NVGT_ECHO_EXE, args: [] };
  const exe = path.join(repoRoot, "examples", "echo-server.exe");
  if (existsSync(exe)) return { command: exe, args: [] };
  const nvgt = process.env.NVGT_BIN ?? "C:\\nvgt\\nvgt.exe";
  return { command: nvgt, args: [path.join(repoRoot, "examples", "echo-server.nvgt")] };
}

async function open(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return ws;
}

async function main() {
  const { command, args } = resolveServer();
  console.log(`[e2e] starting NVGT server: ${command} ${args.join(" ")}`);

  const server = spawn(command, args, {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
  });

  let serverOutput = "";
  server.stdout.on("data", (chunk) => {
    serverOutput += chunk.toString();
  });
  server.stderr.on("data", (chunk) => {
    serverOutput += chunk.toString();
  });

  let serverExited = false;
  let stopping = false;
  server.on("exit", (code) => {
    serverExited = true;
    if (!stopping && code !== 0) {
      console.error(`[e2e] NVGT server exited with code ${code}`);
      if (serverOutput.trim()) console.error(serverOutput.trim());
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 2000));
  if (serverExited) throw new Error("NVGT server exited before the test began");

  const bridge = await createBridge({
    logLevel: "error",
    ws: { host: "127.0.0.1", port: 0, origins: ["*"] },
    limits: { helloTimeoutMs: 3000 },
    upstreams: {
      main: {
        host: "127.0.0.1",
        port: PORT,
        channels: 8,
        maxSessions: 8,
        connectTimeoutMs: 5000,
      },
    },
  });
  await bridge.start();

  let ws;
  try {
    ws = await open(`ws://127.0.0.1:${bridge.address.port}/play/main`);
    const queue = messageQueue(ws);

    ws.send(JSON.stringify({ t: "hello", v: 1, channels: 8 }));
    const ready = await queue.nextText((message) => message.t === "ready", 8000);
    console.log(`[e2e] ready: session=${ready.session} server=${ready.server}`);

    ws.send(
      encodeDataFrame({
        channel: 2,
        payload: Buffer.from("hello from the browser side"),
        reliable: true,
      }),
    );
    const reliableEcho = decodeDataFrame(await queue.nextBinary(5000), {
      maxPayload: 65536,
      maxChannels: 8,
    });
    if (reliableEcho.payload.toString() !== "hello from the browser side") {
      throw new Error(`unexpected reliable echo: ${reliableEcho.payload.toString()}`);
    }
    if (reliableEcho.channel !== 2) {
      throw new Error(`reliable echo changed channel: ${reliableEcho.channel}`);
    }
    console.log("[e2e] reliable echo OK on channel 2");

    ws.send(
      encodeDataFrame({
        channel: 5,
        payload: Buffer.from("unreliable hello"),
        reliable: false,
      }),
    );
    const unreliableEcho = decodeDataFrame(await queue.nextBinary(5000), {
      maxPayload: 65536,
      maxChannels: 8,
    });
    if (unreliableEcho.payload.toString() !== "unreliable hello") {
      throw new Error(`unexpected unreliable echo: ${unreliableEcho.payload.toString()}`);
    }
    if (unreliableEcho.channel !== 5) {
      throw new Error(`unreliable echo changed channel: ${unreliableEcho.channel}`);
    }
    console.log("[e2e] unreliable echo OK on channel 5");

    const largePayload = Buffer.alloc(4096, 0x5a);
    ws.send(
      encodeDataFrame({
        channel: 6,
        payload: largePayload,
        reliable: true,
      }),
    );
    const largeEcho = decodeDataFrame(await queue.nextBinary(5000), {
      maxPayload: 65536,
      maxChannels: 8,
    });
    if (largeEcho.channel !== 6) {
      throw new Error(`large echo changed channel: ${largeEcho.channel}`);
    }
    if (largeEcho.payload.length !== largePayload.length) {
      throw new Error(
        `large echo length ${largeEcho.payload.length}, expected ${largePayload.length}`,
      );
    }
    if (!Buffer.from(largeEcho.payload).equals(largePayload)) {
      throw new Error("large echo payload differs");
    }
    console.log("[e2e] 4 KiB reliable echo OK on channel 6 (fragmentation path)");

    const stats = await queue.nextText((candidate) => candidate.t === "stats", 2500);
    console.log(`[e2e] stats: rttMs=${stats.rttMs} bytesIn=${stats.bytesIn} bytesOut=${stats.bytesOut}`);

    console.log("[e2e] PASS");
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    await bridge.stop();
    if (!serverExited) {
      stopping = true;
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(server.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        server.kill("SIGTERM");
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error("[e2e] FAIL:", error.message);
    process.exit(1);
  },
);
