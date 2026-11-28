import test from "node:test";
import assert from "node:assert/strict";
import {
  parseControl,
  validateHello,
  validatePing,
  ControlError,
} from "../../src/ws/control.js";

test("parses a control object", () => {
  assert.deepEqual(parseControl('{"t":"ping","id":1}'), { t: "ping", id: 1 });
});

test("rejects invalid JSON", () => {
  assert.throws(() => parseControl("{"), (e) => e.code === "bad_frame");
});

test("rejects non-object JSON", () => {
  assert.throws(() => parseControl("[]"), (e) => e.code === "bad_frame");
});

test("rejects a control object without t", () => {
  assert.throws(() => parseControl("{}"), (e) => e.code === "bad_frame");
});

test("accepts and clamps hello channels", () => {
  const hello = validateHello({ t: "hello", v: 1, channels: 32 }, { maxChannels: 8 });
  assert.equal(hello.channels, 8);
});

test("rejects a bad hello version", () => {
  assert.throws(
    () => validateHello({ t: "hello", v: 2, channels: 8 }, { maxChannels: 8 }),
    (e) => e.code === "bad_version",
  );
});

test("rejects bad hello channel counts", () => {
  for (const channels of [0, 256, 1.5, "8"]) {
    assert.throws(
      () => validateHello({ t: "hello", v: 1, channels }, { maxChannels: 8 }),
      (e) => e instanceof ControlError && e.code === "bad_hello",
    );
  }
});

test("validates ping ids", () => {
  assert.deepEqual(validatePing({ t: "ping", id: 7 }), { id: 7 });
  assert.throws(() => validatePing({ t: "ping", id: "7" }), (e) => e.code === "bad_frame");
});
