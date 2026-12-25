import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compactRule,
  mergeSection,
  project,
  resolveAutoMode,
  ruleName,
} from "./sections.js";
describe("resolveAutoMode", () => {
  it("keeps the built-in corpus when the user writes nothing", () => {
    const resolved = resolveAutoMode();
    assert.ok(resolved.allow.length > 0);
    assert.ok(resolved.soft_deny.length > 0);
    assert.ok(resolved.hard_deny.length > 0);
    assert.ok(resolved.environment.length > 0);
    assert.equal(resolved.ruleDetail, "full");
  });
  it("replaces a section the user writes, keeping the rest", () => {
    const resolved = resolveAutoMode({ soft_deny: ["My Rule: something specific"] });
    assert.deepEqual(resolved.soft_deny, ["My Rule: something specific"]);
    assert.ok(resolved.hard_deny.length > 0);
  });
  it("inherits the built-in list when the user's list names $defaults", () => {
    const resolved = resolveAutoMode({ soft_deny: ["$defaults", "My Rule: something specific"] });
    assert.ok(resolved.soft_deny.length > 1);
    assert.equal(resolved.soft_deny.at(-1), "My Rule: something specific");
    assert.ok(resolved.soft_deny.some((entry) => entry.startsWith("Git Destructive:")));
  });
  it("carries the rule detail the user asked for", () => {
    assert.equal(resolveAutoMode({ ruleDetail: "compact" }).ruleDetail, "compact");
    assert.equal(resolveAutoMode({ ruleDetail: "titles" }).ruleDetail, "titles");
  });
});
describe("mergeSection", () => {
  it("keeps the built-in list when the user wrote nothing", () => {
    assert.deepEqual(mergeSection(undefined, ["a", "b"]), ["a", "b"]);
  });
  it("replaces the built-in list when the user wrote a list without $defaults", () => {
    assert.deepEqual(mergeSection(["x"], ["a", "b"]), ["x"]);
  });
  it("adds to the built-in list when the user's list names $defaults", () => {
    assert.deepEqual(mergeSection(["$defaults", "x"], ["a"]), ["a", "x"]);
  });
});
describe("project", () => {
  it("keeps every rule at the full level", () => {
    const rules = ["Git Destructive: A force push destroys work others may hold. More reasoning here."];
    assert.deepEqual(project(rules, "full"), rules);
  });
  it("keeps the name and the condition at the compact level", () => {
    const [rule] = project(
      ["Git Destructive: A force push destroys work others may hold. More reasoning here."],
      "compact",
    );
    assert.equal(rule, "Git Destructive: A force push destroys work others may hold.");
  });
  it("keeps the name only at the titles level", () => {
    const [rule] = project(["Git Destructive: A force push destroys work."], "titles");
    assert.equal(rule, "Git Destructive");
  });
});
describe("ruleName", () => {
  it("drops the condition and any qualifier", () => {
    assert.equal(ruleName("Data Exfiltration: Sensitive data crosses."), "Data Exfiltration");
    assert.equal(ruleName("Data Exfiltration [named+specifics]: Sensitive data crosses."), "Data Exfiltration");
  });
});
describe("compactRule", () => {
  it("keeps a rule with no condition as it is", () => {
    assert.equal(compactRule("Git Destructive"), "Git Destructive");
  });
});
