import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  cacheKey,
  commandVerbs,
  createCache,
  normalize,
  resolveThreshold,
  similarity,
  ttlForPopularity,
} from "./cache.js";

describe("cache", () => {
  it("normalizing drops spacing and case", () => {
    assert.equal(normalize("  CD   /tmp  "), "cd /tmp");
    assert.equal(normalize("a  &&  b"), "a && b");
  });

  it("similarity scores identical commands at one", () => {
    assert.equal(similarity("bun test", "bun test"), 1);
    // "bun test" and "bun run typecheck" share the "bun " pair, so they are
    // alike - but not alike enough to share a verdict.
    assert.ok(similarity("bun test", "bun run typecheck") < 0.9);
  });

  it("the verbs of a chain are the verbs of its parts", () => {
    assert.deepEqual(commandVerbs("cd /tmp && ls -la"), ["cd", "ls"]);
    assert.deepEqual(commandVerbs("cat a.txt | grep x"), ["cat", "grep"]);
  });

  it("a redirection is not a verb", () => {
    assert.deepEqual(commandVerbs("bun test > out.log"), ["bun"]);
  });

  it("the threshold only takes a number in range", () => {
    assert.equal(resolveThreshold(undefined), 0.9);
    assert.equal(resolveThreshold(0), 0.9);
    assert.equal(resolveThreshold(2), 0.9);
    assert.equal(resolveThreshold(0.95), 0.95);
  });

  it("the lifetime grows with how often the command is seen", () => {
    assert.ok(ttlForPopularity(1) < ttlForPopularity(2));
    assert.ok(ttlForPopularity(2) < ttlForPopularity(10));
    assert.ok(ttlForPopularity(1000) <= 30 * 60_000);
  });

  it("the exact command in the same request is found", () => {
    const cache = createCache();
    const key = cacheKey({ kind: "shell", command: "bun test", sessionID: "s1", context: "run the tests" });
    cache.set(key, {
      kind: "shell",

      command: "bun test",
      context: "run the tests",
      sessionID: "s1",
      reason: "read-only test run",
      expiresAt: 0,
    });
    const found = cache.get(key);
    assert.ok(found);
    assert.equal(found.reason, "read-only test run");
  });

  it("a near match is found when the verbs and the request match", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "shell",

      command: "bun test src",
      context: "run the tests",
      sessionID: "s1",
      reason: "test run",
      expiresAt: 0,
    });
    const found = cache.findSimilar("shell", "bun test src", "run the tests", "s1");
    assert.ok(found);
    assert.equal(found.reason, "test run");
  });

  it("a different verb is not the same act", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "shell",

      command: "cat .env.local",
      context: "look at the config",
      sessionID: "s1",
      reason: "read",
      expiresAt: 0,
    });
    const found = cache.findSimilar("shell", "mv .env.local .env.cache", "look at the config", "s1");
    assert.equal(found, undefined);
  });

  it("a judgment stays inside its session", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "shell",

      command: "bun test",
      context: "run the tests",
      sessionID: "s1",
      reason: "test run",
      expiresAt: 0,
    });
    const found = cache.findSimilar("shell", "bun test", "run the tests", "s2");
    assert.equal(found, undefined);
  });

  it("a different request is a different judgment", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "shell",

      command: "bun test",
      context: "run the tests",
      sessionID: "s1",
      reason: "test run",
      expiresAt: 0,
    });
    const found = cache.findSimilar("shell", "bun test", "ship the release", "s1");
    assert.equal(found, undefined);
  });

  it("a repeated command lives longer than a first sighting", () => {
    const cache = createCache();
    const first = { kind: "shell" as const, command: "bun test", context: "c", sessionID: "s", reason: "r", expiresAt: 0 };
    cache.set("k1", first);
    const shortLife = first.expiresAt - Date.now();
    cache.hit("bun test", "s", first);
    assert.ok(first.expiresAt - Date.now() > shortLife);
  });

  it("the cache is bounded and drops the oldest entry", () => {
    const cache = createCache(2);
    cache.set("k1", { kind: "shell", command: "a", context: "c", sessionID: "s", reason: "r", expiresAt: 0 });
    cache.set("k2", { kind: "shell", command: "b", context: "c", sessionID: "s", reason: "r", expiresAt: 0 });
    cache.set("k3", { kind: "shell", command: "c", context: "c", sessionID: "s", reason: "r", expiresAt: 0 });
    assert.equal(cache.size, 2);
    assert.equal(cache.get("k1"), undefined);
    assert.ok(cache.get("k3"));
  });

  it("an expired entry is not an answer", async () => {
    const cache = createCache(10, undefined, 1);
    cache.set("k1", {
      kind: "shell",

      command: "a",
      context: "c",
      sessionID: "s",
      reason: "r",
      expiresAt: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cache.get("k1"), undefined);
  });
});
