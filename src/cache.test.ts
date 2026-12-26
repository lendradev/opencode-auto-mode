import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  cacheKey,
  commandVerbs,
  comparableSubject,
  createCache,
  fileSubject,
  normalize,
  place,
  resolveThreshold,
  samePlace,
  similarity,
  ttlForPopularity,
  urlDirectory,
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

describe("subjects", () => {
  it("a path is remembered with one kind of separator", () => {
    assert.equal(fileSubject("/a/b/c.md"), "/a/b/c.md");
    assert.equal(fileSubject("/a/b/c.md".replace(/\//g, "\\")), "/a/b/c.md");
    assert.equal(fileSubject("/a/b/"), "/a/b");
  });

  it("a path written relative and the same path absolute are one place", () => {
    // The host writes an in-project path as `./src/a.ts` and an outside path
    // as `/abs/a.ts` - and a path that starts with `./` names the same place
    // as one that does not.
    assert.equal(fileSubject("./src/a.ts"), "src/a.ts");
    assert.equal(fileSubject("src/a.ts"), "src/a.ts");
  });

  it("a directory glob and the directory are one place", () => {
    assert.equal(place("/a/b/*"), "/a/b");
    assert.equal(place("/a/b"), "/a");
  });

  it("a path keeps the case the filesystem sees", () => {
    // Two files that differ only in case are two files on a case-sensitive
    // filesystem, so they must never share a verdict.
    assert.notEqual(fileSubject("/Docs/a.md"), fileSubject("/docs/a.md"));
    assert.equal(samePlace(fileSubject("/Docs/a.md"), fileSubject("/docs/a.md")), false);
  });

  it("a URL is placed by its own directory", () => {
    assert.equal(urlDirectory("example.com/docs/page"), "example.com/docs");
    assert.equal(urlDirectory("https://example.com/docs/page"), "example.com/docs");
  });

  it("a subject is compared in the form it is remembered in", () => {
    assert.equal(comparableSubject("webfetch", "https://example.com/a/"), "example.com/a");
    assert.equal(comparableSubject("edit", "/a//b/c.md"), "/a/b/c.md");
    assert.equal(comparableSubject("shell", "  LS  -la "), "ls -la");
  });

  it("a file answers only for itself", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "edit",
      command: "/docs/plan.md",
      context: "write the plan",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    // The same file.
    assert.ok(cache.findSimilar("edit", "/docs/plan.md", "write the plan", "s1"));
    // A different file in the same directory - alike in characters, different
    // on disk.
    assert.equal(cache.findSimilar("edit", "/docs/plan2.md", "write the plan", "s1"), undefined);
  });
});

describe("the mechanical gate", () => {
  const entry = (overrides: Partial<Parameters<ReturnType<typeof createCache>["set"]>[1]> = {}) => ({
    kind: "external_directory" as const,
    command: "/docs/*",
    context: "write the plan",
    sessionID: "s1",
    reason: "r",
    expiresAt: 0,
    ...overrides,
  });

  it("offers a file only when it reaches the same place", () => {
    const cache = createCache();
    cache.set("k1", entry({ command: "/docs/*" }));
    // A file inside the directory the entry opened.
    assert.equal(cache.candidates("external_directory", "/docs/plan.md", "s1", "write the plan").length, 1);
    // A different tree entirely.
    assert.equal(cache.candidates("external_directory", "/other/plan.md", "s1", "write the plan").length, 0);
  });

  it("offers a command only when the verbs match", () => {
    const cache = createCache();
    cache.set("k1", entry({ kind: "shell", command: "bun test" }));
    assert.equal(cache.candidates("shell", "bun test --watch", "s1", "write the plan").length, 1);
    assert.equal(cache.candidates("shell", "rm -rf /tmp/x", "s1", "write the plan").length, 0);
  });

  it("offers a URL only when it is on the same site", () => {
    const cache = createCache();
    cache.set("k1", entry({ kind: "webfetch", command: "example.com/docs/a" }));
    assert.equal(cache.candidates("webfetch", "example.com/docs/b", "s1", "write the plan").length, 1);
    assert.equal(cache.candidates("webfetch", "other.com/docs/b", "s1", "write the plan").length, 0);
  });

  it("never offers an act from another session", () => {
    const cache = createCache();
    cache.set("k1", entry({ sessionID: "s1" }));
    assert.equal(cache.candidates("external_directory", "/docs/a/*", "s2", "write the plan").length, 0);
  });

  it("never offers an act of another kind", () => {
    const cache = createCache();
    cache.set("k1", entry({ kind: "shell", command: "bun test" }));
    assert.equal(cache.candidates("external_directory", "/docs/a/*", "s1", "write the plan").length, 0);
  });

  it("never offers a verdict made under another request", () => {
    const cache = createCache();
    cache.set("k1", entry({ command: "/docs/*", context: "write the plan" }));
    // The same tree, a different task - the verdict is not about this one.
    assert.equal(cache.candidates("external_directory", "/docs/plan.md", "s1", "ship the release").length, 0);
  });

  it("a path that walks out of its tree never shares a verdict", () => {
    const cache = createCache();
    cache.set("k1", entry({ command: "/docs/*" }));
    // `docs/../..` is somewhere else entirely.
    assert.equal(cache.candidates("external_directory", "/docs/../../*", "s1", "write the plan").length, 0);
  });

  it("keeps the candidate list short", () => {
    const cache = createCache();
    for (let index = 0; index < 20; index++) {
      cache.set(`k${index}`, entry({ command: `/docs/${index}.md` }));
    }
    assert.equal(cache.candidates("external_directory", "/docs/x.md", "s1", "write the plan", 3).length, 3);
  });
});

describe("the refusal registry", () => {
  it("remembers that the reviewer refused an act", () => {
    const cache = createCache();
    assert.equal(cache.isDenied("edit", "/docs/plan.md", "s1"), false);
    cache.markDenied("edit", "/docs/plan.md", "s1");
    assert.equal(cache.isDenied("edit", "/docs/plan.md", "s1"), true);
  });

  it("a refusal is about that act, not about another one", () => {
    const cache = createCache();
    cache.markDenied("edit", "/docs/plan.md", "s1");
    assert.equal(cache.isDenied("edit", "/docs/other.md", "s1"), false);
    assert.equal(cache.isDenied("edit", "/docs/plan.md", "s2"), false);
    assert.equal(cache.isDenied("external_directory", "/docs/plan.md", "s1"), false);
  });

  it("a refused act is never offered as a candidate", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "external_directory",
      command: "/docs/*",
      context: "write the plan",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    cache.markDenied("external_directory", "/docs/*", "s1");
    assert.equal(cache.candidates("external_directory", "/docs/plan.md", "s1", "write the plan").length, 0);
  });

  it("a refused act is never answered from the cache", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "edit",
      command: "/docs/plan.md",
      context: "write the plan",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    cache.markDenied("edit", "/docs/plan.md", "s1");
    assert.equal(cache.findSimilar("edit", "/docs/plan.md", "write the plan", "s1"), undefined);
  });

  it("an allowance clears the refusal", () => {
    const cache = createCache();
    cache.markDenied("edit", "/docs/plan.md", "s1");
    cache.clearDenied("edit", "/docs/plan.md", "s1");
    assert.equal(cache.isDenied("edit", "/docs/plan.md", "s1"), false);
  });

  it("a directory and its own glob are one refusal", () => {
    const cache = createCache();
    cache.markDenied("external_directory", "/docs/secrets/*", "s1");
    // The same directory, written bare.
    assert.equal(cache.isDenied("external_directory", "/docs/secrets", "s1"), true);
    // The same directory, written as its glob.
    assert.equal(cache.isDenied("external_directory", "/docs/secrets/*", "s1"), true);
    // Another directory.
    assert.equal(cache.isDenied("external_directory", "/docs/public/*", "s1"), false);
  });
});
