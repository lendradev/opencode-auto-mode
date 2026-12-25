import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultPolicy } from "./policy.js";
describe("defaultPolicy", () => {
  it("ships the built-in rule corpus", () => {
    const policy = defaultPolicy();
    assert.ok(policy.trusted.length > 0);
    assert.ok(policy.blocks.length > 0);
    assert.ok(policy.exceptions.length > 0);
    assert.ok(policy.hardBlocks.length > 0);
    assert.match(policy.hardBlocks.join("\n"), /Data Exfiltration/i);
    assert.match(policy.blocks.join("\n"), /Irreversible Local Destruction/i);
  });
  it("prefers caller overrides", () => {
    const policy = defaultPolicy({
      trusted: ["my org"],
      blocks: ["no deploys on fridays"],
      exceptions: [],
    });
    assert.deepEqual(policy.trusted, ["my org"]);
    assert.deepEqual(policy.blocks, ["no deploys on fridays"]);
    assert.ok(policy.exceptions.length > 0);
  });
  it("keeps the hard block section when the user overrides the soft one", () => {
    const policy = defaultPolicy({ blocks: ["no deploys on fridays"] });
    assert.deepEqual(policy.blocks, ["no deploys on fridays"]);
    assert.match(policy.hardBlocks.join("\n"), /Data Exfiltration/);
  });
});
