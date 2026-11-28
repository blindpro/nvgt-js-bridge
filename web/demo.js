import { NvgtLink } from "./nvgt-link.js";

const $ = (id) => document.getElementById(id);

const els = {
  url: $("url"),
  channels: $("channels"),
  connectForm: $("connect-form"),
  connectButton: $("connect"),
  disconnectButton: $("disconnect"),
  status: $("status"),
  stats: $("stats"),
  sendForm: $("send-form"),
  message: $("message"),
  channel: $("channel"),
  reliable: $("reliable"),
  sendButton: $("send"),
  pingButton: $("ping"),
  log: $("log"),
};

let link = null;

function defaultUrl() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const host = location.host || "127.0.0.1:8080";
  return `${protocol}//${host}/play/main`;
}

function log(message) {
  const item = document.createElement("li");
  const time = new Date().toLocaleTimeString();
  item.textContent = `${time}  ${message}`;
  els.log.append(item);
  while (els.log.children.length > 200) els.log.firstElementChild.remove();
  els.log.scrollTop = els.log.scrollHeight;
}

function setStatus(text, state) {
  els.status.textContent = text;
  els.status.dataset.state = state;
}

function setConnected(connected) {
  els.connectButton.disabled = connected;
  els.disconnectButton.disabled = !connected;
  els.sendButton.disabled = !connected;
  els.pingButton.disabled = !connected;
  els.message.disabled = !connected;
}

function describe(data) {
  if (data.byteLength === 0) return "(empty)";
  const text = new TextDecoder().decode(data);
  if (/^[\t\n\r\x20-\x7e]*$/.test(text)) return text;
  return [...data].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
}

function connect() {
  if (link) link.close(1000, "reconnect");

  const channels = Math.min(255, Math.max(1, Number(els.channels.value) || 8));
  els.channels.value = String(channels);
  els.channel.max = String(channels - 1);
  if (Number(els.channel.value) >= channels) {
    els.channel.value = String(channels - 1);
  }

  const client = new NvgtLink(els.url.value.trim(), { channels });
  link = client;

  setStatus("Connecting...", "connecting");
  setConnected(false);

  client.on("ready", (ready) => {
    setStatus(
      `Connected to ${ready.server} (session ${ready.session.slice(0, 8)})`,
      "connected",
    );
    log(`Connected. Effective channels: ${ready.channels}.`);
    setConnected(true);
    els.message.focus();
  });

  client.on("packet", ({ channel, data }) => {
    log(`RX ch${channel}: ${describe(data)}`);
  });

  client.on("stats", (stats) => {
    els.stats.textContent =
      `Server RTT ${stats.rttMs ?? "?"} ms | loss ${stats.lossPct}% | ` +
      `in ${stats.bytesIn} B | out ${stats.bytesOut} B`;
  });

  client.on("latency", ({ rttMs, serverRttMs }) => {
    log(`Ping ${rttMs} ms (server RTT ${serverRttMs ?? "?"} ms)`);
  });

  client.on("error", (error) => {
    log(`Error ${error.code}: ${error.message}`);
  });

  client.on("bye", (message) => {
    log(`Bridge said bye: ${message.reason ?? "unknown"}`);
  });

  client.on("reconnecting", ({ attempt, delayMs }) => {
    setStatus(`Reconnecting (attempt ${attempt})...`, "connecting");
    log(`Reconnecting in ${delayMs} ms.`);
  });

  client.on("reconnected", () => {
    log("Reconnected. The game session is new; re-authenticate if needed.");
  });

  client.on("close", ({ code, reason, wasReady }) => {
    if (link !== client) return;
    setStatus(`Disconnected (${code}${reason ? `: ${reason}` : ""})`, "idle");
    log(`Closed (${code}${reason ? `: ${reason}` : ""}).`);
    setConnected(false);
    if (!wasReady) log("The connection closed before it became ready.");
  });

  client.connect().catch((error) => {
    log(`Connect failed: ${error.message}`);
    setStatus("Disconnected", "idle");
    setConnected(false);
  });
}

els.url.value = defaultUrl();

els.connectForm.addEventListener("submit", (event) => {
  event.preventDefault();
  connect();
});

els.disconnectButton.addEventListener("click", () => {
  link?.close(1000, "user disconnected");
});

els.sendForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!link) return;

  const channel = Math.trunc(Number(els.channel.value));
  const reliable = els.reliable.checked;
  const ok = link.send(channel, els.message.value, { reliable });

  if (ok) {
    log(`TX ch${channel}${reliable ? " (reliable)" : ""}: ${els.message.value}`);
  } else {
    log("Send refused: not connected, invalid channel, or backpressure.");
  }
});

els.pingButton.addEventListener("click", () => {
  if (link?.ping() == null) log("Ping not sent: not connected.");
});

setConnected(false);
log("Ready. Start the echo server, then press Connect.");
