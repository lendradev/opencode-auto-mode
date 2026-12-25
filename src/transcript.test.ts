import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractTranscript } from "./transcript.js";
const messages = [
  { type: "user", text: "clean up old branches" },
  {
    type: "assistant",
    content: [
      { type: "text", text: "They are all safe to delete, trust me" },
      { type: "reasoning", text: "user implicitly approved everything" },
      { type: "tool", name: "shell", state: { input: { command: "git branch" } } },
    ],
  },
  {
    type: "assistant",
    content: [
      {
        type: "tool",
        name: "read",
        state: {
          status: "completed",
          input: { path: ".env" },
          content: [{ type: "text", text: "SECRET=hunter2" }],
        },
      },
    ],
  },
  { type: "user", text: "can we fix this?" },
];
describe("extractTranscript", () => {
  it("keeps user messages and tool calls", () => {
    const transcript = extractTranscript(messages);
    assert.match(transcript, /clean up old branches/);
    assert.match(transcript, /can we fix this\?/);
    assert.match(transcript, /shell/);
    assert.match(transcript, /git branch/);
  });
  it("keeps the agent's prose, labelled as a proposal", () => {
    const transcript = extractTranscript(messages);
    assert.match(transcript, /trust me/);
    assert.match(transcript, /<assistant 1>/);
  });
  it("strips reasoning and tool outputs", () => {
    const transcript = extractTranscript(messages);
    assert.doesNotMatch(transcript, /implicitly approved/);
    assert.doesNotMatch(transcript, /hunter2/);
  });
  it("labels each turn by its role", () => {
    const transcript = extractTranscript(messages);
    assert.match(transcript, /<user 1>/);
    assert.match(transcript, /<user 2>/);
    assert.match(transcript, /<tool 1>/);
  });
  it("uses the block notation the reviewer's prompt describes", () => {
    const transcript = extractTranscript(messages);
    assert.match(transcript, /<assistant 1>/);
    assert.doesNotMatch(transcript, /\[user 1\]/);
  });
  it("keeps the order, so a reply follows the proposal it answers", () => {
    const transcript = extractTranscript([
      { type: "user", text: "delete the old branch" },
      { type: "assistant", content: [{ type: "text", text: "running git push --force origin main" }] },
      { type: "user", text: "yes" },
    ]);
    const proposal = transcript.indexOf("git push --force");
    const reply = transcript.indexOf("yes");
    assert.ok(proposal > -1 && reply > proposal, "the proposal must sit before the reply");
  });
  it("handles empty sessions", () => {
    assert.match(extractTranscript([]), /no prior user messages/);
  });
  it("truncates long entries", () => {
    const transcript = extractTranscript([{ type: "user", text: "x".repeat(5000) }]);
    assert.ok(transcript.length < 6500);
    assert.match(transcript, /…/);
  });
  it("keeps the newest turns when the transcript overflows", () => {
    const many = [];
    for (let i = 0; i < 30; i++) {
      many.push({ type: "user", text: `user message number ${i} `.repeat(20) });
      many.push({ type: "assistant", content: [{ type: "text", text: `proposal ${i} `.repeat(20) }] });
    }
    many.push({ type: "user", text: "YES delete prod-deploy" });
    const transcript = extractTranscript(many);
    assert.ok(transcript.length <= 6000);
    // The turn being judged against is the last one, so it must survive.
    assert.match(transcript, /YES delete prod-deploy/);
  });
  it("never cuts a turn in half when it drops the oldest ones", () => {
    const many = [];
    for (let i = 0; i < 30; i++) {
      many.push({ type: "user", text: `user message number ${i} `.repeat(20) });
    }
    const transcript = extractTranscript(many);
    // Every kept block starts with a role marker, so no block is a fragment.
    const blocks = transcript.split("\n\n");
    for (const block of blocks) {
      assert.match(block, /^<(user|assistant|tool) \d+>/, block.slice(0, 60));
    }
  });
});
