/**
 * The reviewer's memory of the shell commands it already cleared.
 *
 * **Only an allowance is kept.** A denial says "this command is dangerous",
 * and a danger that the user has since cleared with their own words must not
 * be remembered as a denial - so a denial is re-reviewed, and only an
 * allowance is served from here. An allowance that turns out to be wrong
 * costs one more review; a wrong denial stops work the user asked for.
 *
 * **The cache is in memory and bounded.** A session is short, so an LRU with a
 * fixed number of entries is enough, and nothing is written to disk.
 *
 * **A shell command only.** A read or a write is not judged the same way: the
 * target is the thing that matters there, not the shape of the command, so
 * two similar-looking reads are two different acts.
 */
import { createHash } from "node:crypto";

export interface CacheEntry {
  /** What was judged: a shell command, or a URL. */
  kind: "shell" | "webfetch";
  /** The shell command as it was judged, or the normalized URL. */
  command: string;
  /** The user's newest message, which is what the command was for. */
  context: string;
  /** The session the judgment was made in. */
  sessionID: string;
  /** The reason the reviewer gave. */
  reason: string;
  /** When the entry stops being usable. */
  expiresAt: number;
}

export interface SemanticCache {
  /** The entry for this exact command in this exact context. */
  get(key: string): CacheEntry | undefined;
  set(key: string, entry: CacheEntry): void;
  /** An entry that is similar enough to stand in for the key. */
  findSimilar(kind: "shell" | "webfetch", command: string, context: string, sessionID: string): CacheEntry | undefined;
  /**
   * Records that a command was run again.
   *
   * **A command the agent keeps running is a command this task keeps
   * needing**, so its entry lives longer - and the entry that answered it is
   * the one whose lifetime grows.
   */
  hit(command: string, sessionID: string, matched?: CacheEntry): void;
  readonly size: number;
  readonly threshold: number;
}

/**
 * The similarity two commands need to share a verdict.
 *
 * **Ninety percent by default.** The bar is high because a wrong match is a
 * command that runs without being judged. The exact repeats - the ones that
 * cost the most tokens - do not go through this bar at all: they hit the key.
 */
export const SIMILARITY_THRESHOLD = 0.9;

/**
 * The lifetime a command gets the first time it is cleared.
 *
 * **A minute is short on purpose.** A first sighting is the least evidence
 * there is that the command belongs to this session's task, so its entry is
 * kept only until the task moves on.
 */
export const BASE_TTL_MS = 60_000;

/** The longest lifetime any entry gets, however popular its command is. */
export const MAX_TTL_MS = 30 * 60_000;

/** How many entries the cache holds. */
export const CACHE_LIMIT = 200;

/**
 * The threshold the cache runs with.
 *
 * **A number the user wrote is a number they meant.** Only a value that is
 * not a threshold at all falls back on the default.
 */
export function resolveThreshold(value?: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return SIMILARITY_THRESHOLD;
  if (value <= 0 || value > 1) return SIMILARITY_THRESHOLD;
  return value;
}

/**
 * The lifetime a command gets, from how often it is run.
 *
 * **Popularity is the evidence.** A command the agent runs again and again is
 * a command this task keeps needing, and a clear verdict about it stays
 * useful for longer - so the lifetime grows with the number of times the
 * command has been seen.
 *
 * **The growth is logarithmic.** The first run buys a minute, the second
 * doubles it, and the fourth triples it: the difference between one sighting
 * and five is large, while the difference between fifty and a hundred is not
 * worth an unbounded lifetime.
 *
 * **The ceiling holds.** No command lives forever, because the request it was
 * judged under does not live forever either.
 */
export function ttlForPopularity(seen: number, base = BASE_TTL_MS, max = MAX_TTL_MS): number {
  const growth = 1 + Math.log2(Math.max(1, seen));
  return Math.min(max, Math.round(base * growth));
}

/**
 * The shape a command takes before it is compared.
 *
 * **Spacing and case are noise.** `cd /tmp && ls` and `cd /tmp&&ls` are the
 * same command, and a comparison that cannot see that would miss the repeats
 * the cache is for.
 */
export function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * The subject a command is remembered under.
 *
 * **Only a string is a subject.** A request that carries no command at all -
 * an action that is not a shell command or a URL - has nothing to remember,
 * and asking for its text is a crash, not a cache miss.
 */
export function subjectOf(text: unknown): string {
  return typeof text === "string" ? normalize(text) : "";
}

/**
 * The character pairs of a string.
 */
function bigrams(text: string): Set<string> {
  const pairs = new Set<string>();
  for (let index = 0; index < text.length - 1; index++) {
    pairs.add(text.slice(index, index + 2));
  }
  if (text.length === 1) pairs.add(text);
  return pairs;
}

/**
 * How similar two texts are, from zero to one.
 *
 * **The measure is mechanical.** It counts the character pairs two strings
 * share. It cannot tell that two different commands mean the same thing,
 * only that they are written alike.
 */
export function similarity(left: string, right: string): number {
  const a = normalize(left);
  const b = normalize(right);
  if (a === b) return 1;

  const pairsA = bigrams(a);
  const pairsB = bigrams(b);
  if (pairsA.size === 0 || pairsB.size === 0) return 0;

  let shared = 0;
  for (const pair of pairsA) {
    if (pairsB.has(pair)) shared++;
  }

  return (2 * shared) / (pairsA.size + pairsB.size);
}

/**
 * The verbs a command runs.
 *
 * **A similarity score does not know what a command does.** `cat .env.local`
 * and `mv .env.local .env.cache` are alike in their characters and opposites
 * in what they do, so the verbs are compared separately - and a command that
 * acts in a different way than the one it is matched against is not the same
 * act, whatever its characters look like.
 */
export function commandVerbs(command: string): string[] {
  const verbs = new Set<string>();
  for (const part of normalize(command).split(/\s*(?:\|\||&&|[;|])\s*/)) {
    const words = part.split(" ").filter(Boolean);
    const verb = words.find((word) => !word.startsWith(">") && !word.startsWith("<")) ?? "";
    if (!verb || verb.startsWith(">") || verb.startsWith("<")) continue;
    if (verb === "2" || verb === "1") continue;
    verbs.add(verb);
  }
  return [...verbs].sort();
}

/**
 * The key a judgment is remembered under.
 *
 * **The context is hashed, not stored.** The key only has to tell two
 * different situations apart.
 */
export function cacheKey(parts: {
  kind: "shell" | "webfetch";
  command: string;
  sessionID: string;
  context: string;
  model?: string;
}): string {
  const hash = createHash("sha256");
  hash.update(parts.kind);
  hash.update("\u0000");
  hash.update(parts.command);
  hash.update("\u0000");
  hash.update(parts.sessionID);
  hash.update("\u0000");
  hash.update(parts.model ?? "");
  hash.update("\u0000");
  hash.update(parts.context);
  return hash.digest("hex");
}

/**
 * A URL, reduced to what says which page it is.
 *
 * **The host and the path say which page; the rest says which view of it.** A
 * trailing slash and the order of the query parameters are the same page
 * written twice, so they are folded away - and the query's values stay, because
 * `?page=1` and `?page=2` are two different pages.
 *
 * **The fragment is dropped.** It is never sent to the server, so two URLs
 * that differ only in it fetch the same thing.
 */
export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const query = [...parsed.searchParams.entries()].sort(([a, av], [b, bv]) =>
      a === b ? av.localeCompare(bv) : a.localeCompare(b),
    );
    const search = query.map(([key, value]) => `${key}=${value}`).join("&");
    return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}${search ? `?${search}` : ""}`;
  } catch {
    return normalize(url);
  }
}

/**
 * The cache, held in memory.
 *
 * **The least recently used entry is dropped when the cache is full.** A
 * session runs a handful of commands at a time, so the bound is generous
 * enough that nothing is dropped in practice.
 */
export function createCache(limit = CACHE_LIMIT, threshold?: number, baseTtlMs?: number): SemanticCache {
  const entries = new Map<string, CacheEntry>();
  const bar = resolveThreshold(threshold);
  const base = typeof baseTtlMs === "number" && Number.isFinite(baseTtlMs) && baseTtlMs > 0
    ? baseTtlMs
    : BASE_TTL_MS;

  // How often each command has been seen, per session. The count is what the
  // lifetime grows with, so it has to outlive the entry it belongs to.
  const seen = new Map<string, number>();

  const alive = (entry: CacheEntry) => entry.expiresAt > Date.now();

  const popularityKey = (sessionID: string, command: string) => `${sessionID}\u0000${normalize(command)}`;

  /**
   * Counts a sighting and returns the lifetime it earns.
   *
   * **The count is per session and per command.** The same command in another
   * session is another session's business.
   */
  const sighting = (sessionID: string, command: string) => {
    const key = popularityKey(sessionID, command);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count;
  };

  /** Gives an entry the lifetime its command's popularity earns. */
  const extend = (entry: CacheEntry) => {
    const count = sighting(entry.sessionID, entry.command);
    entry.expiresAt = Date.now() + ttlForPopularity(count, base);
    return entry;
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (!alive(entry)) {
        entries.delete(key);
        return undefined;
      }
      // Re-insert so the most recently used entry is the last one to go.
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },
    set(key, entry) {
      const stamped: CacheEntry = { ...entry, expiresAt: 0 };
      extend(stamped);
      if (entries.has(key)) entries.delete(key);
      entries.set(key, stamped);
      while (entries.size > limit) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    hit(command, sessionID, matched) {
      // **The command that was run counts as a sighting**, and the entry
      // that answered it gets the longer life the sighting earns. The entry
      // is the one for the command it was matched to, so a near match grows
      // the entry the near match found.
      const count = sighting(sessionID, command);
      if (!matched) return;
      matched.expiresAt = Date.now() + ttlForPopularity(count, base);
    },
    findSimilar(kind, command, context, sessionID) {
      let best: CacheEntry | undefined;
      let bestScore = bar;
      const verbs = commandVerbs(command);
      for (const [key, entry] of [...entries.entries()]) {
        if (!alive(entry)) {
          entries.delete(key);
          continue;
        }
        // A judgment stays inside its session, and inside its kind - a URL is
        // not a shell command, however similar the characters look.
        if (entry.sessionID !== sessionID) continue;
        if (entry.kind !== kind) continue;
        // Both sides have to match: the command, and the request it was for.
        const commandScore = similarity(entry.command, command);
        if (commandScore < bestScore) continue;
        if (similarity(entry.context, context) < bar) continue;
        // The verbs have to match too - a URL has none, so a URL is matched on
        // its own text alone.
        if (kind === "shell" && verbs.join(" ") !== commandVerbs(entry.command).join(" ")) continue;
        if (commandScore > bestScore) {
          best = entry;
          bestScore = commandScore;
        }
      }
      return best;
    },
    get size() {
      return entries.size;
    },
    get threshold() {
      return bar;
    },
  };
}