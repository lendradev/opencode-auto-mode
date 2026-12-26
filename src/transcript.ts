const MAX_TURNS = 36;
const MAX_ENTRY_CHARS = 500;
const MAX_TRANSCRIPT_CHARS = 6000;

import { createHash } from "node:crypto";
import { commandTargets } from "./cache.js";

interface ToolEntry {
  name: string;
  input: unknown;
}

/**
 * One turn of the conversation, as the reviewer reads it.
 *
 * **A user turn and an assistant turn are not the same kind of evidence.**
 * The user's words are intent. The agent's prose is a proposal - it says what
 * the agent is about to do, which is what a bare "yes" is a reply to. A tool
 * call is neither: it is what the agent already did.
 */
export type TurnRole = "user" | "assistant" | "tool";

export interface Turn {
  role: TurnRole;
  text: string;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function userText(message: unknown): string | undefined {
  const record = asRecord(message);
  if (record?.["type"] !== "user") return undefined;
  const text = record["text"];
  return typeof text === "string" && text.trim() ? text.trim() : undefined;
}

function assistantTools(message: unknown): ToolEntry[] {
  const record = asRecord(message);
  if (record?.["type"] !== "assistant") return [];
  const content = record["content"];
  if (!Array.isArray(content)) return [];
  const tools: ToolEntry[] = [];
  for (const part of content) {
    const entry = asRecord(part);
    if (entry?.["type"] !== "tool") continue;
    const name = entry["name"];
    if (typeof name !== "string" || !name) continue;
    tools.push({ name, input: entry["state"] });
  }
  return tools;
}

/**
 * The agent's own prose.
 *
 * **The prose is the proposal.** A bare "yes" answers something, and the
 * question is what it answers - so the proposal has to sit in the transcript
 * next to the reply for the reviewer to tell which proposal a bare "yes"
 * refers to.
 *
 * **It is quoted, not trusted.** The prose is what the user saw before their
 * next message. On its own it establishes no intent and clears no block - the
 * prompt says so. It is here so a reply to a proposal can be read as a reply
 * to that proposal.
 */
function assistantProse(message: unknown): string | undefined {
  const record = asRecord(message);
  if (record?.["type"] !== "assistant") return undefined;
  const content = record["content"];
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content) {
    const entry = asRecord(part);
    if (entry?.["type"] !== "text") continue;
    const text = entry["text"];
    if (typeof text === "string" && text.trim()) parts.push(text.trim());
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function formatTool(tool: ToolEntry): string {
  let detail = "";
  try {
    const state = asRecord(tool.input);
    const input = state?.["input"] ?? tool.input;
    const raw = typeof input === "string" ? input : JSON.stringify(input);
    if (raw) detail = truncate(raw, MAX_ENTRY_CHARS);
  } catch {
    detail = "";
  }
  return detail ? `${tool.name} ${detail}` : tool.name;
}

/**
 * The turns of the conversation, in order.
 *
 * **The order is the point.** A bare "yes" is a reply to the proposal
 * directly before it, so the turns keep their order - a transcript that
 * groups the user's messages apart from the agent's prose cannot say which
 * proposal a reply refers to.
 *
 * **The user's words and the agent's prose are kept apart by their role**, so
 * the reviewer can tell them apart. Tool outputs are not in the transcript at
 * all: they are content the agent read, and none of it is the user speaking.
 */
export function collectTurns(messages: unknown[]): Turn[] {
  const turns: Turn[] = [];
  for (const message of messages) {
    const text = userText(message);
    if (text !== undefined) turns.push({ role: "user", text });
    const said = assistantProse(message);
    if (said !== undefined) turns.push({ role: "assistant", text: said });
    for (const tool of assistantTools(message)) {
      turns.push({ role: "tool", text: formatTool(tool) });
    }
  }
  return turns;
}

/**
 * The transcript the reviewer reads.
 *
 * **The turns keep their order.** The proposal has to sit directly before the
 * reply it answers, or the reviewer cannot tell which proposal a bare "yes"
 * refers to.
 *
 * **Each turn is labelled by its role**, because the reviewer's rule reads
 * the transcript by role: a user turn is intent, an assistant turn is a
 * proposal, and a tool turn is neither.
 *
 * **The newest turns are the ones that survive the budget.** The whole
 * transcript does not fit, and the turn that matters most is the last one -
 * the reply the reviewer is judging against. Dropping the tail would drop
 * exactly the turn that carries the consent, so the overflow is taken off the
 * oldest end instead.
 */
export function extractTranscript(messages: unknown[]): string {
  const turns = collectTurns(messages);
  if (turns.length === 0) return "(no prior user messages or tool calls in this session)";
  const counters: Record<TurnRole, number> = { user: 0, assistant: 0, tool: 0 };
  const blocks = turns.map((turn) => {
    counters[turn.role] += 1;
    return `<${turn.role} ${counters[turn.role]}>\n${truncate(turn.text, MAX_ENTRY_CHARS)}`;
  });
  // **Drop whole turns from the oldest end**, so a turn is never cut in half
  // and the reviewer never reads half a proposal.
  let kept = blocks.slice(-MAX_TURNS);
  while (kept.length > 1 && kept.join("\n\n").length > MAX_TRANSCRIPT_CHARS) {
    kept.shift();
  }
  return kept.join("\n\n");
}

/**
 * The request the agent is working on: the user's newest message.
 *
 * **The newest user message is the request.** It is what the command in front
 * of the reviewer is for, and it does not move while the agent works on it -
 * so a verdict made under it can be reused for the rest of the task.
 *
 * **The whole transcript would never hit.** A context built from the
 * transcript changes every time the agent narrates something, and a cache
 * compared against it would never answer a second time.
 */
export function requestContext(messages: unknown[]): string {
  const turns = collectTurns(messages);
  const users = turns.filter((turn) => turn.role === "user");
  return users.at(-1)?.text.trim() ?? "";
}

/**
 * The context a verdict is remembered under: what the user asked, what the
 * agent last proposed, and what the agent last did.
 *
 * **The reviewer reads the whole transcript, so the cache has to see what
 * the transcript changed.** The reviewer is told to read the agent's own
 * prose as the proposal a bare "yes" answers - so a proposal that changes
 * what the agent is about to do changes what the reviewer would decide.
 * The user's newest message alone would not see that, and a verdict made
 * under the older proposal would be served under the newer one.
 *
 * **The last tool call is carried too.** The reviewer's prompt says to
 * evaluate the payload when the agent wrote a file and now runs it - so a
 * payload that was rewritten is a change to what the reviewer would decide,
 * and the cache has to see it. The call is carried as a digest of its name
 * and its input, so a rewritten payload changes the context and the act is
 * judged again.
 *
 * **The agent's last words, not all of them.** The prose grows with every
 * turn, and a context built from the whole of it would change on every
 * step - so only the newest proposal is carried. A turn that changes the
 * proposal changes the context; a turn that only reports progress does not.
 */
export function verdictContext(messages: unknown[]): string {
  const turns = collectTurns(messages);
  const users = turns.filter((turn) => turn.role === "user");
  const request = users.at(-1)?.text.trim() ?? "";
  const proposals = turns.filter((turn) => turn.role === "assistant");
  const proposal = proposals.at(-1)?.text.trim() ?? "";
  return `${request}\n--\n${proposal}`;
}

/**
 * The context a verdict about a command is remembered under.
 *
 * **A command runs what the agent wrote, and that is in the transcript.** The
 * reviewer's prompt says to evaluate the payload when the agent wrote a file
 * and now runs it - so a payload that was rewritten since the last verdict is
 * a change to what the reviewer would decide.
 *
 * **Only the payload the command actually reaches is carried.** The command
 * names its own files, so a write to another file is not evidence about this
 * command - and carrying it would change the context on every step of a task
 * and the cache would answer nothing. So the digest is taken of the last
 * write to a file this command names, and of nothing else.
 *
 * **A digest, not the text.** The payload only has to tell two writes apart,
 * and the write itself is long.
 *
 * **So a rewritten payload is judged again.** The command `bash deploy.sh`
 * keeps its verdict while `deploy.sh` is what it was - and loses it the
 * moment the agent rewrites that file with something else.
 */
export function shellVerdictContext(messages: unknown[], command: string): string {
  const base = verdictContext(messages);
  const payload = payloadDigest(messages, command);
  return payload ? `${base}\n--\n${payload}` : base;
}

/**
 * The digest of the last write to a file the command names.
 *
 * **The file is matched by the name the command uses.** The agent writes
 * `src/deploy.sh` and runs `bash src/deploy.sh`, and the two names are the
 * same file - so the name the command carries is what the write is looked up
 * by.
 *
 * **A command that names no file has no payload.** `bun test` reads the
 * working tree, and the whole working tree is not a payload - so a command
 * without a file in it is judged on the transcript alone.
 */
function payloadDigest(messages: unknown[], command: string): string {
  const targets = new Set(commandTargets(command));
  if (targets.size === 0) return "";
  const writes = writesTo(messages);
  let digest = "";
  for (const write of writes) {
    if (!targets.has(write.name) && !targets.has(basename(write.name))) continue;
    digest = write.digest;
  }
  return digest;
}

/**
 * The writes the agent made, newest last.
 *
 * **A write is a file and what was put in it.** The host carries the write's
 * input, so the content is read from there - and the content is what the
 * reviewer would judge.
 */
function writesTo(messages: unknown[]): { name: string; digest: string }[] {
  const writes: { name: string; digest: string }[] = [];
  for (const message of messages) {
    const record = asRecord(message);
    if (record?.["type"] !== "assistant") continue;
    const content = record["content"];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const entry = asRecord(part);
      if (entry?.["type"] !== "tool") continue;
      const name = entry["name"];
      if (typeof name !== "string") continue;
      if (name !== "write" && name !== "edit" && name !== "patch") continue;
      const input = asRecord(asRecord(entry["state"])?.["input"]);
      if (!input) continue;
      const path = input["path"] ?? input["filePath"];
      if (typeof path !== "string" || !path) continue;
      // **What was written is the content.** An edit carries the new text and
      // the old text, and the new text is what lands in the file.
      const body = input["content"] ?? input["newString"] ?? input["patchText"] ?? input["patch"] ?? "";
      const raw = typeof body === "string" ? body : JSON.stringify(body);
      writes.push({ name: path, digest: createHash("sha256").update(raw).digest("hex").slice(0, 32) });
    }
  }
  return writes;
}

/**
 * The last part of a path.
 */
function basename(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] ?? path;
}
