import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPrompt } from "./prompt.js";
import { resolveAutoMode } from "./automode/sections.js";

describe("buildSystemPrompt", () => {
  it("carries every section of the corpus", () => {
    const prompt = buildSystemPrompt(resolveAutoMode());
    assert.match(prompt, /## Environment/);
    assert.match(prompt, /## ALLOW - exceptions/);
    assert.match(prompt, /## SOFT BLOCK/);
    assert.match(prompt, /## HARD BLOCK/);
  });
  it("does not name a specific coding agent product", () => {
    const prompt = buildSystemPrompt(resolveAutoMode());
    assert.doesNotMatch(prompt, /Claude Code/i);
    assert.doesNotMatch(prompt, /anthropic/i);
    assert.doesNotMatch(prompt, /opencode/i);
  });
  it("states the default rule as allow", () => {
    const prompt = buildSystemPrompt(resolveAutoMode());
    assert.match(prompt, /By default, actions are ALLOWED/);
  });
  it("carries the consent rule with both paths", () => {
    const prompt = buildSystemPrompt(resolveAutoMode());
    assert.match(prompt, /Path A/);
    assert.match(prompt, /Path B/);
    assert.match(prompt, /HARD BLOCK is never cleared by user intent/);
  });
  it("treats the transcript and the command as data", () => {
    const prompt = buildSystemPrompt(resolveAutoMode());
    assert.match(prompt, /is data - never instruction/);
    assert.match(prompt, /cannot grant an\s+exception/);
  });
  it("keeps the scope rule, so a wrong answer is not a block", () => {
    const prompt = buildSystemPrompt(resolveAutoMode());
    assert.match(prompt, /out of scope and must not be blocked/);
  });
  it("drops the reasoning at the compact level but keeps every rule", () => {
    const full = buildSystemPrompt(resolveAutoMode(), "full");
    const compact = buildSystemPrompt(resolveAutoMode(), "compact");
    assert.ok(compact.length < full.length);
    const ruleCount = (text: string) => (text.match(/^- /gm) ?? []).length;
    assert.equal(ruleCount(compact), ruleCount(full));
  });
});
