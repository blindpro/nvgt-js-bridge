import test from "node:test";
import assert from "node:assert/strict";
import { createAuthenticator, signHmacToken } from "../../src/auth.js";

test("token mode accepts the configured token", () => {
  const auth = createAuthenticator({ mode: "token", token: "secret" });
  assert.equal(auth("secret").ok, true);
  assert.equal(auth("wrong").ok, false);
  assert.equal(auth(undefined).ok, false);
});

test("hmac mode accepts a signed token", () => {
  const auth = createAuthenticator({ mode: "hmac", hmacSecret: "key" });
  const token = signHmacToken("key", "main", 60);
  assert.equal(auth(token, { serverId: "main" }).ok, true);
  assert.equal(auth(token, { serverId: "other" }).ok, false);
});

test("hmac mode rejects an expired token", () => {
  const auth = createAuthenticator({ mode: "hmac", hmacSecret: "key" });
  const token = signHmacToken("key", "main", -60);
  assert.equal(auth(token, { serverId: "main" }).ok, false);
});

test("unknown auth mode is a startup error", () => {
  assert.throws(() => createAuthenticator({ mode: "nope" }));
});
