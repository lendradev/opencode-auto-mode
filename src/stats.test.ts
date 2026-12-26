import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emptyCounters, Stats } from "./stats.js";

describe("stats", () => {
  it("empty counters are all zero", () => {
    assert.deepEqual(emptyCounters(), {
      tier1: 0,
      tier2: 0,
      tier3: 0,
      allowed: 0,
      denied: 0,
      escalated: 0,
      skipped: 0,
      cached: 0,
      semantic: 0,
      programs: 0,
      inherited: 0,
    });
  });

  it("tier and effect are counted separately", () => {
    const stats = new Stats();
    stats.record("s1", 1, "allow");
    stats.record("s1", 2, "deny");
    stats.record("s1", 3, "ask");
    stats.record("s1", 3, "allow");
    const counters = stats.read("s1");
    assert.equal(counters.tier1, 1);
    assert.equal(counters.tier2, 1);
    assert.equal(counters.tier3, 2);
    assert.equal(counters.allowed, 2);
    assert.equal(counters.denied, 1);
    assert.equal(counters.escalated, 1);
    assert.equal(counters.skipped, 0);
  });

  it("a skipped decision counts as neither allow nor deny", () => {
    const stats = new Stats();
    stats.record("s2", 3, "skip");
    const counters = stats.read("s2");
    assert.equal(counters.tier3, 1);
    assert.equal(counters.skipped, 1);
    assert.equal(counters.allowed, 0);
    assert.equal(counters.denied, 0);
  });

  it("a cached decision is counted as cached", () => {
    const stats = new Stats();
    stats.record("s3", 3, "allow", true);
    const counters = stats.read("s3");
    assert.equal(counters.cached, 1);
    assert.equal(counters.allowed, 1);
    assert.equal(counters.tier3, 1);
  });

  it("a semantic decision is counted apart from a cached one", () => {
    // The two tiers cost different things - one is free, the other is a
    // model call - so the same act is never counted in both.
    const stats = new Stats();
    stats.record("s4", 3, "allow", false, { semantic: true });
    const counters = stats.read("s4");
    assert.equal(counters.semantic, 1);
    assert.equal(counters.cached, 0);
    assert.equal(counters.allowed, 1);
  });

  it("sessions do not share counters", () => {
    const stats = new Stats();
    stats.record("a", 1, "allow");
    stats.record("b", 2, "deny");
    assert.equal(stats.read("a").tier1, 1);
    assert.equal(stats.read("a").tier2, 0);
    assert.equal(stats.read("b").tier2, 1);
  });

  it("an unknown session reads as zero", () => {
    const stats = new Stats();
    assert.equal(stats.read("never-seen").tier1, 0);
  });
});
