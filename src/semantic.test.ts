import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildMatchPrompt, MAX_PROMPT_CHARS, parseMatch } from "./semantic.js";
import type { CacheEntry } from "./cache.js";

const candidate = (overrides: Partial<CacheEntry> = {}): CacheEntry => ({
  kind: "external_directory",
  command: "/home/lendra/Projects/documentation/*",
  context: "write the plan",
  sessionID: "s1",
  reason: "planning docs, no destructive action",
  expiresAt: Date.now() + 60_000,
  ...overrides,
});

describe("match prompt", () => {
  it("asks one question about the act and the candidates", () => {
    const prompt = buildMatchPrompt(
      { action: "external_directory", subject: "/home/lendra/Projects/documentation/*", request: "write the plan" },
      [candidate()],
    );
    assert.match(prompt, /THE ACT NOW/);
    assert.match(prompt, /CANDIDATES/);
    assert.match(prompt, /MATCH <n>/);
    assert.match(prompt, /NONE/);
    // The model is told it does not decide safety - it only compares acts.
    assert.match(prompt, /do not decide whether an act is safe/i);
  });

  it("carries the act, the request and every candidate", () => {
    const prompt = buildMatchPrompt(
      { action: "edit", subject: "docs/a.md", request: "write the plan" },
      [candidate({ command: "docs/b.md", reason: "same directory" })],
    );
    assert.match(prompt, /docs\/a\.md/);
    assert.match(prompt, /write the plan/);
    assert.match(prompt, /docs\/b\.md/);
    assert.match(prompt, /same directory/);
  });

  it("stays inside its budget when the candidates are many", () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      candidate({ command: `docs/${index}-${"x".repeat(400)}.md`, reason: "y".repeat(400) }),
    );
    const prompt = buildMatchPrompt({ action: "edit", subject: "docs/a.md", request: "r" }, many);
    assert.ok(prompt.length <= MAX_PROMPT_CHARS, `prompt was ${prompt.length} chars`);
    // The act and the question always survive the cut.
    assert.match(prompt, /docs\/a\.md/);
    assert.match(prompt, /NONE/);
  });
});

describe("parseMatch", () => {
  it("reads a candidate number", () => {
    const list = [candidate(), candidate({ command: "other" })];
    assert.equal(parseMatch("MATCH 2", list).index, 1);
    assert.equal(parseMatch("match 1", list).index, 0);
  });

  it("reads NONE as no match", () => {
    const list = [candidate()];
    assert.equal(parseMatch("NONE", list).index, undefined);
    assert.equal(parseMatch("none", list).index, undefined);
  });

  it("reads a number that names no candidate as no match", () => {
    const list = [candidate()];
    assert.equal(parseMatch("MATCH 9", list).index, undefined);
    assert.equal(parseMatch("MATCH 0", list).index, undefined);
    assert.equal(parseMatch("", list).index, undefined);
  });

  it("keeps the model's own words for the log", () => {
    const list = [candidate()];
    assert.equal(parseMatch("NONE - different directory", list).verdict, "NONE - different directory");
  });
});
