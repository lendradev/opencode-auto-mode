/**
 * The Code Mode program, as the reviewer reads it.
 *
 * **A program is one action, not many.** The agent writes a JavaScript program
 * that calls tools, and every call it makes is part of that one act - so the
 * program is judged once, as a whole, and the calls inside it ride on that
 * verdict.
 *
 * **The source is the evidence.** The reviewer cannot see what a program will
 * do until it reads it, so the code goes into the prompt, and the tools the
 * program calls are listed separately - a program that fetches a URL and
 * writes a file is a program with two blast radii, and the reviewer should
 * see both without hunting for them.
 */
import { createHash } from "node:crypto";

/** How much of the program goes into the prompt. */
export const MAX_CODE_CHARS = 6_000;

/** How much of the program goes into the question the user is asked. */
export const MAX_CODE_IN_ASK = 2_000;

/**
 * The program, cut to what fits.
 *
 * **The head and the tail are kept.** A program that is too long is cut in
 * the middle, because the danger is as likely to sit in the last line - the
 * one that does the destructive thing - as in the first.
 */
export function trimCode(code: string, max: number): string {
  if (code.length <= max) return code;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${code.slice(0, head)}\n... (${code.length - max} characters cut) ...\n${code.slice(code.length - tail)}`;
}

/**
 * The program's source, if the call carries one.
 *
 * **Only code is judged.** A call with no code in it is not a program, and
 * there is nothing to judge. The host hands the program over as an object
 * with a `code` field, or - for a freeform call - as the code itself.
 */
export function programCode(input: unknown): string | undefined {
  if (typeof input === "string") return input.trim() ? input : undefined;
  if (typeof input !== "object" || input === null) return undefined;
  const code = (input as { code?: unknown }).code;
  return typeof code === "string" && code.trim() ? code : undefined;
}

/**
 * The tools the program calls.
 *
 * **The names are a summary, not a verdict.** They tell the reviewer where to
 * look; the arguments in the source are what decide.
 */
export function toolSummary(code: string): string[] {
  const found = new Set<string>();
  // `tools.shell({...})` and `tools["ns"]["name"]({...})` both name a tool.
  for (const match of code.matchAll(/\btools\.([A-Za-z0-9_]+)\s*\(/g)) found.add(match[1]);
  for (const match of code.matchAll(/\btools\[\s*["']([^"']+)["']\s*\]\s*\(/g)) found.add(match[1]);
  for (const match of code.matchAll(/\btools\[\s*["']([^"']+)["']\s*\]\s*\[\s*["']([^"']+)["']\s*\]\s*\(/g)) {
    found.add(`${match[1]}.${match[2]}`);
  }
  for (const match of code.matchAll(/\bfetch\s*\(/g)) found.add("fetch");
  for (const match of code.matchAll(/\bBun\.(write|file|Glob)\b/g)) found.add(`Bun.${match[1]}`);
  return [...found].sort();
}

/** What the reviewer decided about a program. */
export type ProgramEffect = "allow" | "ask";

export interface ProgramVerdict {
  /** What the reviewer decided. */
  effect: ProgramEffect;
  /** Why. */
  reason: string;
  /** When the verdict was given. */
  at: number;
}

/**
 * The verdicts given to programs.
 *
 * **A verdict lives under the call that carried the program.** The program's
 * inner calls name the program's call as their source, so a verdict stored
 * under that call is what they inherit - and it is dropped when the program
 * ends, because a verdict about one program says nothing about the next one.
 *
 * **A program that repeats is answered from the second time.** The same
 * program in the same task is the same act, and it is matched exactly: a
 * near-match on source could hide a changed argument, and a program's
 * arguments are its blast radius.
 */
export class ProgramVerdicts {
  private readonly byCall = new Map<string, ProgramVerdict>();
  private readonly byCode = new Map<string, ProgramVerdict>();
  private readonly ttlMs: number;

  constructor(ttlMs = 10 * 60_000) {
    this.ttlMs = ttlMs;
  }

  private alive(verdict: ProgramVerdict): boolean {
    return Date.now() - verdict.at <= this.ttlMs;
  }

  /** The key a program's source is remembered under. */
  static codeKey(code: string, sessionID: string, context: string): string {
    const hash = createHash("sha256");
    hash.update(code);
    hash.update("\u0000");
    hash.update(sessionID);
    hash.update("\u0000");
    hash.update(context);
    return hash.digest("hex");
  }

  /** The verdict for a program that repeats. */
  getByCode(code: string, sessionID: string, context: string): ProgramVerdict | undefined {
    const key = ProgramVerdicts.codeKey(code, sessionID, context);
    const verdict = this.byCode.get(key);
    if (!verdict) return undefined;
    if (!this.alive(verdict)) {
      this.byCode.delete(key);
      return undefined;
    }
    return verdict;
  }

  set(code: string, sessionID: string, context: string, verdict: ProgramVerdict): void {
    this.byCode.set(ProgramVerdicts.codeKey(code, sessionID, context), verdict);
  }

  /** The verdict for a call, if one was given and is still alive. */
  get(callID: string): ProgramVerdict | undefined {
    const verdict = this.byCall.get(callID);
    if (!verdict) return undefined;
    if (!this.alive(verdict)) {
      this.byCall.delete(callID);
      return undefined;
    }
    return verdict;
  }

  setForCall(callID: string, verdict: ProgramVerdict): void {
    this.byCall.set(callID, verdict);
  }

  delete(callID: string): void {
    this.byCall.delete(callID);
  }

  get size(): number {
    return this.byCall.size;
  }
}
