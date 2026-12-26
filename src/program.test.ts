import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ProgramVerdicts, programCode, toolSummary, trimCode } from "./program.js";
import { normalizeUrl, subjectOf } from "./cache.js";

describe("program", () => {
  it("the source of a program is found in the call's input", () => {
    assert.equal(programCode({ code: "return 1" }), "return 1");
    assert.equal(programCode({ code: "   " }), undefined);
    assert.equal(programCode({}), undefined);
    // A freeform call hands the code over as the input itself.
    assert.equal(programCode("return 1"), "return 1");
    assert.equal(programCode("   "), undefined);
  });

  it("the tools a program calls are listed", () => {
    const code = `
      const r = await tools["aimem"]["memory_recall"]({ query: "x" });
      await tools.shell({ command: "ls" });
      const res = await fetch("https://example.com");
      await Bun.write("/tmp/x", "y");
    `;
    const summary = toolSummary(code);
    assert.ok(summary.includes("aimem.memory_recall"));
    assert.ok(summary.includes("shell"));
    assert.ok(summary.includes("fetch"));
    assert.ok(summary.includes("Bun.write"));
  });

  it("a verdict is kept under the call that carried the program", () => {
    const verdicts = new ProgramVerdicts();
    verdicts.setForCall("call_1", { effect: "allow", reason: "reads a file", at: Date.now() });
    assert.equal(verdicts.get("call_1")?.effect, "allow");
    assert.equal(verdicts.get("call_2"), undefined);
  });

  it("the same program in the same task keeps its verdict", () => {
    const verdicts = new ProgramVerdicts();
    verdicts.set("return 1", "s1", "do the thing", { effect: "allow", reason: "safe", at: Date.now() });
    assert.ok(verdicts.getByCode("return 1", "s1", "do the thing"));
    // Another session, or another request, is another program.
    assert.equal(verdicts.getByCode("return 1", "s2", "do the thing"), undefined);
    assert.equal(verdicts.getByCode("return 1", "s1", "something else"), undefined);
    // Different source, different program.
    assert.equal(verdicts.getByCode("return 2", "s1", "do the thing"), undefined);
  });

  it("an expired verdict is not an answer", () => {
    const verdicts = new ProgramVerdicts(-1);
    verdicts.setForCall("call_1", { effect: "allow", reason: "safe", at: Date.now() });
    assert.equal(verdicts.get("call_1"), undefined);
  });

  it("a long program keeps its head and its tail", () => {
    const code = `${"a".repeat(100)}DANGER`;
    const trimmed = trimCode(code, 50);
    assert.ok(trimmed.length < code.length);
    // The last line is where the destructive thing usually sits, so it is kept.
    assert.match(trimmed, /DANGER/);
    assert.match(trimmed, /characters cut/);
  });
  it("a short program is not cut", () => {
    assert.equal(trimCode("return 1", 100), "return 1");
  });
});

describe("url normalization", () => {
  it("a request with no command has no subject", () => {
    // A request for an action that is not a command carries no text, and
    // asking for its text is a crash, not a cache miss.
    assert.equal(subjectOf(undefined), "");
    assert.equal(subjectOf(null), "");
    assert.equal(subjectOf(42), "");
    assert.equal(subjectOf("  Bun Test  "), "bun test");
  });

  it("a URL is remembered by the page it names", () => {
    assert.equal(normalizeUrl("https://Example.com/pricing/"), "https://example.com/pricing");
    assert.equal(normalizeUrl("https://example.com/pricing"), "https://example.com/pricing");
  });

  it("the transport is part of which page it is", () => {
    // The host's own wildcard keeps http and https apart, so the cache does
    // too - a page fetched over one transport is not the same page.
    assert.notEqual(normalizeUrl("http://example.com/x"), normalizeUrl("https://example.com/x"));
  });

  it("the query's order does not make a new page", () => {
    assert.equal(
      normalizeUrl("https://example.com/s?a=1&b=2"),
      normalizeUrl("https://example.com/s?b=2&a=1"),
    );
  });

  it("a different query value is a different page", () => {
    assert.notEqual(normalizeUrl("https://example.com/s?a=1"), normalizeUrl("https://example.com/s?a=2"));
  });

  it("the fragment is dropped, because it is never sent", () => {
    assert.equal(normalizeUrl("https://example.com/s#top"), "https://example.com/s");
  });

  it("a URL that cannot be parsed keeps its text", () => {
    assert.equal(normalizeUrl("not a url"), "not a url");
  });
});
