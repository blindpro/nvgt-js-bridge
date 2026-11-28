import test from "node:test";
import assert from "node:assert/strict";
import { TokenBucket } from "../../src/util/limits.js";

test("allows up to the burst then refills", () => {
  const bucket = new TokenBucket(10, 10);
  const start = bucket.last;
  for (let i = 0; i < 10; i++) assert.equal(bucket.take(1, start), true);
  assert.equal(bucket.take(1, start), false);
  assert.equal(bucket.take(1, start + 500), true);
  for (let i = 0; i < 4; i++) assert.equal(bucket.take(1, start + 500), true);
  assert.equal(bucket.take(1, start + 500), false);
  assert.equal(bucket.take(1, start + 1000), true);
});

test("takes a byte amount and refuses overdraw", () => {
  const bucket = new TokenBucket(100, 100);
  const now = bucket.last;
  assert.equal(bucket.take(60, now), true);
  assert.equal(bucket.take(60, now), false);
  assert.equal(bucket.take(40, now), true);
});
