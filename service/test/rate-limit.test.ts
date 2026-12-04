import assert from "node:assert/strict";
import test from "node:test";
import { RateLimiter } from "../src/rate-limit.js";

test("token buckets allow a burst, refill over time, and bound their memory", () => {
  const limiter = new RateLimiter(60, 3, 4);
  assert.equal(limiter.take("a", 0), 0);
  assert.equal(limiter.take("a", 0), 0);
  assert.equal(limiter.take("a", 0), 0);
  assert.equal(limiter.take("a", 0), 1);
  assert.equal(limiter.take("a", 1000), 0, "one token refills per second at 60 per minute");
  assert.equal(limiter.take("b", 1000), 0, "keys are independent");
  for (let key = 0; key < 100; key++) limiter.take("flood" + key, 2000);
  assert((limiter as unknown as { buckets: Map<string, unknown> }).buckets.size <= 4);
});
