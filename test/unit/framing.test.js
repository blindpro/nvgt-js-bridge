import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeDataFrame,
  decodeDataFrame,
  FrameError,
} from "../../src/ws/framing.js";

const opts = { maxPayload: 1024, maxChannels: 8 };

test("round trips a reliable frame", () => {
  const frame = encodeDataFrame({
    channel: 3,
    payload: Buffer.from("hello"),
    reliable: true,
  });
  const decoded = decodeDataFrame(frame, opts);
  assert.equal(decoded.channel, 3);
  assert.equal(decoded.reliable, true);
  assert.equal(decoded.payload.toString(), "hello");
});

test("round trips an unreliable empty frame", () => {
  const frame = encodeDataFrame({ channel: 0, payload: Buffer.alloc(0) });
  const decoded = decodeDataFrame(frame, opts);
  assert.equal(decoded.channel, 0);
  assert.equal(decoded.reliable, false);
  assert.equal(decoded.payload.length, 0);
});

test("rejects a short frame", () => {
  assert.throws(
    () => decodeDataFrame(Buffer.alloc(4), opts),
    (error) => error instanceof FrameError && error.code === "bad_frame",
  );
});

test("rejects an unknown version", () => {
  const frame = encodeDataFrame({ channel: 0, payload: Buffer.from("x") });
  frame[0] = 9;
  assert.throws(
    () => decodeDataFrame(frame, opts),
    (error) => error.code === "bad_version",
  );
});

test("rejects an unknown type", () => {
  const frame = encodeDataFrame({ channel: 0, payload: Buffer.from("x") });
  frame[1] = 9;
  assert.throws(
    () => decodeDataFrame(frame, opts),
    (error) => error.code === "bad_frame",
  );
});

test("rejects a channel outside the negotiated range", () => {
  const frame = encodeDataFrame({ channel: 8, payload: Buffer.from("x") });
  assert.throws(
    () => decodeDataFrame(frame, opts),
    (error) => error.code === "bad_channel",
  );
});

test("rejects reserved flag bits", () => {
  const frame = encodeDataFrame({ channel: 0, payload: Buffer.from("x") });
  frame[3] = 0x80;
  assert.throws(
    () => decodeDataFrame(frame, opts),
    (error) => error.code === "bad_frame",
  );
});

test("rejects an oversized payload", () => {
  const frame = encodeDataFrame({ channel: 0, payload: Buffer.alloc(1025) });
  assert.throws(
    () => decodeDataFrame(frame, opts),
    (error) => error.code === "frame_too_large",
  );
});

test("rejects a length that does not match the bytes", () => {
  const frame = encodeDataFrame({ channel: 0, payload: Buffer.from("abc") });
  const short = frame.subarray(0, frame.length - 1);
  assert.throws(
    () => decodeDataFrame(short, opts),
    (error) => error.code === "bad_frame",
  );
});
