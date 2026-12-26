/**
 * The second cache tier: a model that says whether two acts are the same.
 *
 * **It never decides anything.** The mechanical tier decides which acts may
 * even be compared - the same verb, the same host, the same directory - and
 * this tier only picks the one candidate that is the same act. It cannot
 * allow, cannot deny, and cannot escalate: a wrong answer costs one review
 * that the reviewer answers on its own terms.
 *
 * **A miss is the normal answer.** The model is asked a narrow question, and
 * "no candidate fits" is the answer most of the time - so the prompt is
 * small, the candidate list is short, and the call is bounded in time.
 *
 * **Nothing here replaces the reviewer.** When the model finds no match, or
 * the call fails, or the call takes too long, the act goes to the reviewer
 * exactly as it would have without any cache at all.
 */
import type { CacheEntry } from "./cache.js";

/** How many candidates the model is asked to choose between. */
export const MAX_CANDIDATES = 8;

/** The whole prompt the model reads, in characters. */
export const MAX_PROMPT_CHARS = 8_000;

/** How long the model has to answer, in milliseconds. */
export const MATCH_TIMEOUT_MS = 4_000;

/** How much of one candidate's subject goes into the prompt. */
const MAX_SUBJECT_CHARS = 300;

/** How much of the request goes into the prompt. */
const MAX_REQUEST_CHARS = 600;

/**
 * The act being matched, as the model reads it.
 */
export interface MatchRequest {
  /** The action the agent asked for. */
  action: string;
  /** What the act reaches: a command, a URL, or a path. */
  subject: string;
  /** The user's newest message - what the act is for. */
  request: string;
}

export interface MatchResult {
  /** The candidate the model chose, or nothing. */
  matched?: CacheEntry;
  /** The model's own words, for the log. */
  verdict: string;
}

/**
 * The prompt the model reads.
 *
 * **The question is one question.** The act is described, the candidates are
 * listed, and the model is asked which of them is the same act - so the
 * answer is one word or one number, and the reasoning is left to the
 * reviewer that already made the verdict being reused.
 */
export function buildMatchPrompt(req: MatchRequest, candidates: CacheEntry[]): string {
  const request = req.request.slice(0, MAX_REQUEST_CHARS);
  const listed = candidates
    .map((entry, index) => {
      const subject = entry.command.slice(0, MAX_SUBJECT_CHARS);
      return `[${index + 1}] action=${entry.kind} subject=${subject}\n    approved because: ${entry.reason}`;
    })
    .join("\n");
  const prompt = `You compare two acts of an AI coding agent.

=== THE ACT NOW ===
  action: ${req.action}
  subject: ${req.subject}
  the user's request it serves: ${request || "(none)"}

=== CANDIDATES (each one was already approved) ===
${listed || "(none)"}

=== YOUR ONLY QUESTION ===
Is the act above the SAME act as one of the candidates - the same thing reached, the same way, for the same purpose?
Two acts that differ in what they touch, in what they do, or in who asked for them are NOT the same act.

Reply with exactly one line and nothing else:
  "MATCH <n>" - the act is the same act as candidate n
  "NONE" - no candidate is the same act

You do not decide whether an act is safe. You only decide whether two acts are the same act.
When you are unsure, answer NONE.`;
  // **The prompt stays inside its budget.** The candidates are what grow, so
  // they are what get cut - the act and the question always survive.
  if (prompt.length <= MAX_PROMPT_CHARS) return prompt;
  let cut = listed;
  while (cut.length > 200) {
    const lines = cut.split("\n");
    lines.pop();
    cut = lines.join("\n");
    const shorter = prompt.replace(listed, cut);
    if (shorter.length <= MAX_PROMPT_CHARS) return shorter;
  }
  return prompt.slice(0, MAX_PROMPT_CHARS);
}

/**
 * The model's answer, read.
 *
 * **Only a candidate that is actually on the list counts.** A number that
 * names no candidate is no answer at all, so it is read as a miss.
 */
export function parseMatch(text: string, candidates: CacheEntry[]): { index?: number; verdict: string } {
  const trimmed = text.trim();
  const match = trimmed.match(/^MATCH\s+(\d+)/i);
  if (match) {
    const index = Number(match[1]) - 1;
    if (index >= 0 && index < candidates.length) return { index, verdict: trimmed };
    return { verdict: trimmed };
  }
  return { verdict: trimmed };
}
