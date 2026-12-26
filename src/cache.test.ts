import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTED_THRESHOLD,
  cacheKey,
  commandTargets,
  commandVerbs,
  comparableSubject,
  createCache,
  fileSubject,
  normalize,
  place,
  resolveThreshold,
  resolveAssistedThreshold,
  samePlace,
  sameTarget,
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

  it("the targets a command names are read out of it", () => {
    // The blast radius of a command is what its arguments name.
    assert.deepEqual(commandTargets("rm -rf /tmp/x"), ["/tmp/x"]);
    assert.deepEqual(commandTargets("cat config.json"), ["config.json"]);
    assert.deepEqual(commandTargets("bun test"), []);
    // A flag is not a target.
    assert.deepEqual(commandTargets("ls -la /tmp"), ["/tmp"]);
  });

  it("two commands that name different things are not the same act", () => {
    // `rm -rf /tmp/x` and `rm -rf /tmp/y` are alike in their characters and
    // the same verb, and they are two different acts.
    assert.equal(sameTarget("rm -rf /tmp/x", "rm -rf /tmp/y"), false);
    // A command that names nothing is matched on its words alone.
    assert.equal(sameTarget("bun test", "bun test --watch"), true);
    // A command that names something is not the same as one that names
    // nothing.
    assert.equal(sameTarget("ls -la", "ls -la /tmp"), false);
  });

  it("a command that names the same thing is the same act", () => {
    assert.equal(sameTarget("rm -rf /tmp/x", "rm -rf /tmp/x"), true);
    assert.equal(sameTarget("terraform destroy --force", "terraform destroy -force"), true);
  });

  it("the threshold only takes a number in range", () => {
    assert.equal(resolveThreshold(undefined), 0.9);
    assert.equal(resolveThreshold(0), 0.9);
    assert.equal(resolveThreshold(2), 0.9);
    assert.equal(resolveThreshold(0.95), 0.95);
  });

  it("the assisted floor only takes a number in range", () => {
    assert.equal(resolveAssistedThreshold(undefined), 0.69);
    assert.equal(resolveAssistedThreshold(0), 0.69);
    assert.equal(resolveAssistedThreshold(2), 0.69);
    assert.equal(resolveAssistedThreshold(0.8), 0.8);
  });

  it("the assisted floor is the one the user wrote", () => {
    assert.equal(createCache().assistedThreshold, 0.69);
    assert.equal(createCache(undefined, undefined, undefined, 0.8).assistedThreshold, 0.8);
    assert.equal(createCache(undefined, undefined, undefined, 0).assistedThreshold, 0.69);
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
    assert.equal(found.entry.reason, "test run");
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
    cache.hit(["bun test"], "s", first);
    assert.ok(first.expiresAt - Date.now() > shortLife);
  });

  it("an act that reaches two things is counted as the act it is", () => {
    // The count has to agree with the count the entry was stored under - or
    // the lifetime an act earns is not the lifetime it was given.
    const cache = createCache();
    cache.set("k1", {
      kind: "shell",
      command: "a | b",
      subjects: ["a", "b"],
      context: "c",
      sessionID: "s",
      reason: "r",
      expiresAt: 0,
    });
    const entry = cache.get("k1");
    assert.ok(entry);
    const before = entry.expiresAt - Date.now();
    cache.hit(["a", "b"], "s", entry);
    assert.ok(entry.expiresAt - Date.now() >= before);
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
    // A URL without a query names a directory, and the last segment is the
    // file inside it.
    assert.equal(urlDirectory("example.com/docs/page"), "example.com/docs");
    assert.equal(urlDirectory("https://example.com/docs/page"), "https://example.com/docs");
  });

  it("a URL with a query names a page, so its whole path is part of it", () => {
    // `?page=1` says which view of the page is fetched, and the path says
    // which page - so two different pages must not share one place.
    assert.notEqual(urlDirectory("https://example.com/a?id=1"), urlDirectory("https://example.com/b?id=1"));
    assert.notEqual(urlDirectory("https://example.com/a?id=1"), urlDirectory("https://example.com/other?id=1"));
  });

  it("a page fetched over one transport is not the same place", () => {
    // The host's own wildcard keeps http and https apart, so the cache does
    // too.
    assert.notEqual(urlDirectory("https://example.com/x"), urlDirectory("http://example.com/x"));
  });

  it("a subject is compared in the form it is remembered in", () => {
    assert.equal(comparableSubject("webfetch", "https://example.com/a/"), "https://example.com/a");
    assert.equal(comparableSubject("edit", "/a//b/c.md"), "/a/b/c.md");
    assert.equal(comparableSubject("shell", "  LS  -la "), "ls -la");
  });

  it("a page fetched over one transport is not the same page", () => {
    // The host's own wildcard keeps http and https apart, so the cache does
    // too.
    assert.notEqual(
      comparableSubject("webfetch", "https://example.com/x"),
      comparableSubject("webfetch", "http://example.com/x"),
    );
  });

  it("two pages of one site are two pages when the query differs", () => {
    assert.notEqual(urlDirectory("example.com/docs/a?page=1"), urlDirectory("example.com/docs/a?page=2"));
  });

  it("a file answers only for itself", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "edit",
      command: "/docs/plan.md",
      content: "adding a heading",
      context: "write the plan",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    // The same file, changed the same way.
    const same = cache.findSimilar("edit", "/docs/plan.md", "write the plan", "s1", "adding a heading");
    assert.ok(same);
    assert.equal(same.entry.reason, "r");
    // A different file in the same directory - alike in characters, different
    // on disk.
    assert.equal(cache.findSimilar("edit", "/docs/plan2.md", "write the plan", "s1", "adding a heading"), undefined);
  });
});

describe("the three bands", () => {
  it("the same change to one file is the mechanical band", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "edit",
      command: "/docs/plan.md",
      content: "adding a heading",
      context: "write the plan",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    const found = cache.findSimilar("edit", "/docs/plan.md", "write the plan", "s1", "adding a heading");
    assert.ok(found);
    // The number alone answers it, so no model is asked.
    assert.ok(found.score >= cache.threshold);
  });

  it("a change that is not alike enough is nobody's band", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "edit",
      command: "/docs/plan.md",
      content: "adding a heading",
      context: "write the plan",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    // A change with nothing in common with the other one.
    const found = cache.findSimilar("edit", "/docs/plan.md", "write the plan", "s1", "zzz");
    assert.ok(!found || found.score < ASSISTED_THRESHOLD);
  });

  it("a directory is left to the model, never to the number", () => {
    // A tree inside a tree the reviewer opened is the same act only when
    // the model says so.
    const cache = createCache();
    cache.set("k1", {
      kind: "external_directory",
      command: "/docs/*",
      context: "write the plan",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    assert.equal(cache.findSimilar("external_directory", "/docs/sub", "write the plan", "s1"), undefined);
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
    // A command that is not alike enough is not offered at all - the model
    // would only be guessing, and the reviewer decides.
    assert.equal(cache.candidates("shell", "bun test --watch", "s1", "write the plan").length, 0);
    // The same command is.
    assert.equal(cache.candidates("shell", "bun test", "s1", "write the plan").length, 1);
    // A command with another verb is not the same act.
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
      cache.set(`k${index}`, entry({ command: `/docs/*` }));
    }
    assert.equal(cache.candidates("external_directory", "/docs/plan.md", "s1", "write the plan", 3).length, 3);
  });

  it("a candidate that is narrower than the act never serves it", () => {
    const cache = createCache();
    // The reviewer approved `docs/` and not the whole project.
    cache.set("k1", entry({ command: "/proj/docs/*" }));
    // The act now asks for the whole project - the narrower approval does
    // not cover it, the same way the host's own wildcard reads.
    assert.equal(cache.candidates("external_directory", "/proj/*", "s1", "write the plan").length, 0);
    // The act now asks for something inside what was approved.
    assert.equal(cache.candidates("external_directory", "/proj/docs/plan.md", "s1", "write the plan").length, 1);
  });

  it("a bare directory act is the directory itself", () => {
    const cache = createCache();
    // The host writes a bare path when it cannot tell a file from a
    // directory - so the path names the directory, not a file inside it.
    cache.set("k1", entry({ command: "/proj/docs" }));
    assert.equal(cache.candidates("external_directory", "/proj/docs/plan.md", "s1", "write the plan").length, 1);
    assert.equal(cache.candidates("external_directory", "/proj/secrets/plan.md", "s1", "write the plan").length, 0);
  });
});

describe("an edit and what it changes", () => {
  it("two changes to the same file are two acts", () => {
    // The reviewer judges what the agent writes, not only which file it
    // writes - so a verdict about adding a comment is not the verdict about
    // rewriting the file.
    const one = comparableSubject("edit", "/repo/src/app.ts", "adding a comment");
    const two = comparableSubject("edit", "/repo/src/app.ts", "rewriting the file");
    assert.notEqual(one, two);
    // The same change is the same act.
    assert.equal(one, comparableSubject("edit", "/repo/src/app.ts", "adding a comment"));
  });

  it("a change to another file is another act", () => {
    assert.notEqual(
      comparableSubject("edit", "/repo/src/app.ts", "the same change"),
      comparableSubject("edit", "/repo/src/app2.ts", "the same change"),
    );
  });

  it("an edit without a change is remembered by its path alone", () => {
    // The host did not carry the change, so the act is the path - and two
    // different edits to that path would share one verdict. That is why the
    // caller does not cache such an act at all.
    assert.equal(comparableSubject("edit", "/repo/src/app.ts"), "/repo/src/app.ts");
  });

  it("the place of an edit is the place of its file", () => {
    const subject = comparableSubject("edit", "/repo/src/app.ts", "a change");
    assert.equal(place(subject, "edit"), "/repo/src");
  });

  it("a refusal for one change covers every change to that file", () => {
    const cache = createCache();
    cache.markDenied("edit", [comparableSubject("edit", "/repo/src/app.ts", "adding a comment")], "s1");
    assert.equal(cache.isDenied("edit", [comparableSubject("edit", "/repo/src/app.ts", "rewriting the file")], "s1"), true);
    // Another file is another file.
    assert.equal(cache.isDenied("edit", [comparableSubject("edit", "/repo/src/app2.ts", "adding a comment")], "s1"), false);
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

  it("a refused chain refuses each of its commands", () => {
    const cache = createCache();
    // A chain is one act with several commands, and the reviewer refused
    // the chain - so each of its commands is refused too.
    cache.markDenied("shell", ["rm -rf /tmp/x", "echo done"], "s1");
    assert.equal(cache.isDenied("shell", ["rm -rf /tmp/x", "echo done"], "s1"), true);
    assert.equal(cache.isDenied("shell", ["rm -rf /tmp/x"], "s1"), true);
    assert.equal(cache.isDenied("shell", ["echo done"], "s1"), true);
  });

  it("a refusal for one file is not a refusal for a file that only looks like it", () => {
    const cache = createCache();
    cache.markDenied("edit", ["/repo/src/cache.ts"], "s1");
    // A different file, alike in its characters.
    assert.equal(cache.isDenied("edit", ["/repo/src/cache2.ts"], "s1"), false);
    // The same file.
    assert.equal(cache.isDenied("edit", ["/repo/src/cache.ts"], "s1"), true);
  });

  it("a refusal is cleared in every spelling it was recorded under", () => {
    const cache = createCache();
    cache.markDenied("shell", ["npm run build2"], "s1");
    assert.equal(cache.isDenied("shell", ["npm run build2"], "s1"), true);
    cache.clearDenied("shell", ["npm run build2"], "s1");
    assert.equal(cache.isDenied("shell", ["npm run build2"], "s1"), false);
  });

  it("a refusal is lifted by the user's consent in every act it covers", () => {
    const cache = createCache();
    // A refusal for one spelling covers the act written another way.
    cache.markDenied("shell", ["npm run build"], "s1");
    assert.equal(cache.isDenied("shell", ["npm run build2"], "s1"), true);
    // The user's own words lift the refusal - and they have to lift it in
    // every act the refusal covered, or the act stays blocked after the user
    // allowed it.
    cache.clearDenied("shell", ["npm run build2"], "s1");
    assert.equal(cache.isDenied("shell", ["npm run build2"], "s1"), false);
    assert.equal(cache.isDenied("shell", ["npm run build"], "s1"), false);
  });

  it("a refusal covers the same act written another way", () => {
    const cache = createCache();
    cache.markDenied("shell", "terraform destroy --force", "s1");
    // The same command, one flag spelled differently. Without this the
    // refused command comes back one spelling later and is served.
    assert.equal(cache.isDenied("shell", "terraform destroy -force", "s1"), true);
  });

  it("a refusal covers the acts it is alike to, but not the ones it is not", () => {
    const cache = createCache();
    cache.markDenied("shell", "terraform destroy --force", "s1");
    // A different verb is a different act.
    assert.equal(cache.isDenied("shell", "terraform apply --force", "s1"), false);
    // A different command entirely.
    assert.equal(cache.isDenied("shell", "rm -rf /tmp/x", "s1"), false);
  });

  it("a refused act is never offered as a candidate, even a narrower one", () => {
    const cache = createCache();
    // The reviewer approved the whole project.
    cache.set("k1", {
      kind: "external_directory",
      command: "/proj/*",
      subjects: ["/proj/*"],
      context: "write the plan",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    // The reviewer refused this one.
    cache.markDenied("external_directory", "/proj/secrets/*", "s1");
    // So the refused act gets no candidate at all - the parent approval
    // does not reach it.
    assert.equal(cache.candidates("external_directory", "/proj/secrets/*", "s1", "write the plan").length, 0);
  });
});

describe("an act that reaches more than one thing", () => {
  it("is never answered from the cache by its first subject alone", () => {
    const cache = createCache();
    // The reviewer allowed a patch that touched one file.
    cache.set("k1", {
      kind: "edit",
      command: "src/safe.ts",
      subjects: ["src/safe.ts"],
      context: "ctx",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    // The act now touches that file and another one.
    const key = cacheKey({ kind: "edit", command: ["src/safe.ts", "src/evil.ts"], sessionID: "s1", context: "ctx" });
    assert.equal(cache.get(key), undefined);
  });

  it("two acts that differ only in how their subjects are joined are two acts", () => {
    // A file whose name carries the separator must not read as two files -
    // or one file's verdict would be served to a patch over two.
    const one = cacheKey({ kind: "edit", command: ["src/safe.ts | src/evil.ts"], sessionID: "s1", context: "ctx" });
    const two = cacheKey({ kind: "edit", command: ["src/safe.ts", "src/evil.ts"], sessionID: "s1", context: "ctx" });
    assert.notEqual(one, two);
  });

  it("is never near-matched", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "shell",
      command: "bun test",
      subjects: ["bun test", "bun test --watch"],
      context: "ctx",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    assert.equal(cache.findSimilar("shell", "bun test src", "ctx", "s1"), undefined);
  });

  it("is never offered as a candidate", () => {
    const cache = createCache();
    cache.set("k1", {
      kind: "external_directory",
      command: "/proj/*",
      subjects: ["/proj/*", "/other/*"],
      context: "ctx",
      sessionID: "s1",
      reason: "r",
      expiresAt: 0,
    });
    assert.equal(cache.candidates("external_directory", "/proj/docs/*", "s1", "ctx").length, 0);
  });
});
