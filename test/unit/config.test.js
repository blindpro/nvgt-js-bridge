import test from "node:test";
import assert from "node:assert/strict";
import { normalizeConfig, loadConfig } from "../../src/config.js";

test("fills defaults for an upstream", () => {
  const config = normalizeConfig({ upstreams: { main: { port: 1234 } } });
  assert.equal(config.upstreams.main.host, "127.0.0.1");
  assert.equal(config.upstreams.main.port, 1234);
  assert.equal(config.upstreams.main.channels, 8);
  assert.equal(config.ws.path, "/play");
  assert.equal(config.limits.maxSessions, 100);
});

test("requires at least one upstream", () => {
  assert.throws(() => normalizeConfig({}), /at least one upstream/);
});

test("rejects an invalid channel count", () => {
  assert.throws(
    () => normalizeConfig({ upstreams: { main: { channels: 0 } } }),
    /channels must be 1..255/,
  );
});

test("rejects token auth without a token", () => {
  assert.throws(
    () => normalizeConfig({ auth: { mode: "token" }, upstreams: { main: {} } }),
    /requires auth.token/,
  );
});

test("env overrides build a main upstream", () => {
  const config = loadConfig({
    env: {
      BRIDGE_UPSTREAM_HOST: "10.0.0.5",
      BRIDGE_UPSTREAM_PORT: "7777",
      BRIDGE_WS_PORT: "9000",
    },
  });
  assert.equal(config.upstreams.main.host, "10.0.0.5");
  assert.equal(config.upstreams.main.port, 7777);
  assert.equal(config.ws.port, 9000);
});

test("env token switches auth mode", () => {
  const config = loadConfig({
    env: {
      BRIDGE_UPSTREAM_HOST: "127.0.0.1",
      BRIDGE_UPSTREAM_PORT: "7777",
      BRIDGE_TOKEN: "abc",
    },
  });
  assert.equal(config.auth.mode, "token");
  assert.equal(config.auth.token, "abc");
});
