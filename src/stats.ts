import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Counters {
  /** Tier 1 - auto-allow, no model call. */
  tier1: number;
  /** Tier 2 - auto-deny, no model call. */
  tier2: number;
  /** Tier 3 - reached the LLM reviewer. */
  tier3: number;
  /** Final effect allow. */
  allowed: number;
  /** Final effect deny. */
  denied: number;
  /** Final effect ask - escalated to the user. */
  escalated: number;
  /** Left alone: the host's own rules already said deny. */
  skipped: number;
  /** Answered from the cache instead of from the model. */
  cached: number;
  /** Answered from the cache by the model's own match. */
  semantic: number;
  /** Code Mode programs reviewed as one action. */
  programs: number;
  /** Calls inside a reviewed program, allowed on the program's verdict. */
  inherited: number;
}

export function emptyCounters(): Counters {
  return {
    tier1: 0,
    tier2: 0,
    tier3: 0,
    allowed: 0,
    denied: 0,
    escalated: 0,
    skipped: 0,
    cached: 0,
    semantic: 0,
    programs: 0,
    inherited: 0,
  };
}

const DIR = path.join(os.tmpdir(), "opencode-auto-mode", "stats");
const WRITE_DELAY_MS = 1_000;

/**
 * A session id is opaque, so it does not decide a path.
 */
function fileName(sessionID: string): string {
  return `${sessionID.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
}

function countersFile(sessionID: string): string {
  return path.join(DIR, fileName(sessionID));
}

interface StoredCounters {
  version: 1;
  sessionID: string;
  counters: Counters;
}

/**
 * The counters, per session.
 *
 * **One file per session.** The TUI half runs in another process and cannot ask
 * the server half for the numbers, so the server half writes them out and the
 * TUI half reads the file.
 *
 * **The writes are batched.** A burst of decisions becomes one write, so a
 * busy session does not turn into a stream of disk writes.
 */
export class Stats {
  private readonly sessions = new Map<string, Counters>();
  private readonly dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  private load() {
    try {
      if (!fs.existsSync(DIR)) return;
      for (const name of fs.readdirSync(DIR)) {
        if (!name.endsWith(".json")) continue;
        const stored = this.readStored(path.join(DIR, name));
        if (!stored) continue;
        this.sessions.set(stored.sessionID, { ...emptyCounters(), ...stored.counters });
      }
    } catch {
      // Counters that cannot be read are zero counters.
    }
  }

  private readStored(file: string): StoredCounters | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as StoredCounters;
      if (parsed?.version !== 1 || !parsed.counters) return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  private counters(sessionID: string): Counters {
    let counters = this.sessions.get(sessionID);
    if (!counters) {
      counters = emptyCounters();
      this.sessions.set(sessionID, counters);
    }
    return counters;
  }

  /**
   * Records one decision.
   *
   * **The tier says where the decision came from, the effect says what
   * happened.** A tier 1 hit is an allow; a tier 3 hit may be any of the
   * three effects, so the two are counted separately.
   */
  record(
    sessionID: string,
    tier: 1 | 2 | 3,
    effect: "allow" | "deny" | "ask" | "skip",
    cached = false,
    extra?: { program?: boolean; inherited?: boolean; semantic?: boolean },
  ) {
    const counters = this.counters(sessionID);
    if (tier === 1) counters.tier1++;
    else if (tier === 2) counters.tier2++;
    else counters.tier3++;
    if (effect === "allow") counters.allowed++;
    else if (effect === "deny") counters.denied++;
    else if (effect === "ask") counters.escalated++;
    else counters.skipped++;
    if (cached) counters.cached++;
    if (extra?.semantic) counters.semantic++;
    if (extra?.program) counters.programs++;
    if (extra?.inherited) counters.inherited++;
    this.dirty.add(sessionID);
    this.schedule();
    return counters;
  }

  read(sessionID: string): Counters {
    return { ...emptyCounters(), ...(this.sessions.get(sessionID) ?? {}) };
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, WRITE_DELAY_MS);
    this.timer.unref?.();
  }

  /** Writes the counters of the sessions that changed. */
  flush() {
    if (this.dirty.size === 0) return;
    const sessions = [...this.dirty];
    this.dirty.clear();
    try {
      fs.mkdirSync(DIR, { recursive: true });
      for (const sessionID of sessions) {
        const counters = this.sessions.get(sessionID);
        if (!counters) continue;
        const file = countersFile(sessionID);
        const payload: StoredCounters = { version: 1, sessionID, counters };
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(payload));
        // The rename is atomic, so a reader never sees a half-written file.
        fs.renameSync(temporary, file);
      }
    } catch {
      // Counters are a convenience. Failing to persist them is not an error.
    }
  }
}

/**
 * The counters of one session, read from disk.
 *
 * **The TUI half runs in another process.** It reads the session's file the
 * server half writes.
 */
export function readCounters(sessionID: string): Counters {
  try {
    const stored = JSON.parse(fs.readFileSync(countersFile(sessionID), "utf8")) as StoredCounters;
    if (stored?.version !== 1 || !stored.counters) return emptyCounters();
    return { ...emptyCounters(), ...stored.counters };
  } catch {
    return emptyCounters();
  }
}
