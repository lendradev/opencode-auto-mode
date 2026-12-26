/**
 * The reviewer's memory of what it already cleared.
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
 * **A subject is what the act reaches.** A shell command is judged by the
 * command it runs, a URL by the page it names, a file by the file it changes,
 * and a directory by the directory it opens. Two acts share a verdict only
 * when they reach the same subject.
 */
import { createHash } from "node:crypto";

/** What an act is remembered under. */
export type CacheKind = "shell" | "webfetch" | "external_directory" | "edit" | "write";

/** The kinds whose subject is a path on disk. */
export const FILE_KINDS = ["external_directory", "edit", "write"] as const;

export type FileKind = (typeof FILE_KINDS)[number];

export function isFileKind(kind: CacheKind): kind is FileKind {
  return (FILE_KINDS as readonly string[]).includes(kind);
}

export interface CacheEntry {
  /** What was judged: a shell command, a URL, or a path on disk. */
  kind: CacheKind;
  /** The shell command as it was judged, the normalized URL, or the path. */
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
  findSimilar(kind: CacheKind, command: string, context: string, sessionID: string): CacheEntry | undefined;
  /**
   * The entries a second, semantic lookup may choose between.
   *
   * **Only what the mechanical gate lets through.** An act of one kind can
   * only be the same act as another act of the same kind, and the subject
   * decides that: the same verb for a command, the same host for a URL, the
   * same tree for a file. The list is what the model is asked to choose from
   * - it never widens it.
   *
   * **A candidate is scoped to the request it was judged under.** A verdict
   * made for one request is not a verdict for another, so only the entries
   * judged under the request being served now are offered.
   */
  candidates(kind: CacheKind, subject: string, sessionID: string, request: string, limit?: number): CacheEntry[];
  /**
   * Records that the reviewer refused an act.
   *
   * **A refusal is remembered even though an allowance is the only thing
   * served from the cache.** The refusal is not an answer - it is a fact
   * about this act, and it stops the act from being served by an allowance
   * made for something else. The user may still clear it in words, and the
   * reviewer judges that again.
   */
  markDenied(kind: CacheKind, subject: string, sessionID: string): void;
  /** Whether the reviewer refused this act before. */
  isDenied(kind: CacheKind, subject: string, sessionID: string): boolean;
  /**
   * Forgets that the reviewer refused an act.
   *
   * **The user's own words can clear a refusal.** When the reviewer allows
   * the act again - because the user said so - the refusal is no longer
   * true, and the act may be served from the cache again.
   */
  clearDenied(kind: CacheKind, subject: string, sessionID: string): void;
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
 * A path on disk, as the cache compares it.
 *
 * **The separators are one thing.** A path written with a backslash and the
 * same path written with a slash name the same place, so they are folded
 * before the path is compared - and a trailing separator is dropped, so a
 * directory and the directory's own glob are one subject.
 *
 * **The case and the spacing are left alone.** A path on a case-sensitive
 * filesystem is a different file when one letter differs, and two files that
 * differ only in case must never share a verdict - so nothing here folds
 * what the filesystem would treat as different.
 */
export function fileSubject(text: string): string {
  return text
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

/**
 * The place an act on a path reaches.
 *
 * **A glob names the directory it opens, a path names the directory it sits
 * in.** The host writes a directory act as `<dir>/*` and a file act as the
 * file itself, so both are reduced to the directory they touch - and an act
 * on `docs/a.md` and an act on `docs/*` then reach the same place.
 */
export function place(subject: string): string {
  const folded = fileSubject(subject);
  if (folded.endsWith("/*")) return folded.slice(0, -2);
  const slash = folded.lastIndexOf("/");
  if (slash <= 0) return folded;
  return folded.slice(0, slash);
}

/**
 * Whether two places are the same place, or one holds the other.
 *
 * **A directory holds the files in it.** An act that opens `docs/*` and an
 * act that writes `docs/a.md` reach the same tree, so they are worth putting
 * in front of the model - while an act on `secrets/*` and one on `docs/*`
 * are two different trees and never are.
 *
 * **A path that walks out of itself is never the same place.** `docs/../..`
 * names somewhere else entirely, and a cache that treats it as the tree it
 * was written in would hand a verdict about one tree to another - so such a
 * path only ever matches itself, character for character.
 */
export function samePlace(left: string, right: string): boolean {
  if (left === right) return true;
  if (left === "" || right === "") return false;
  if (walksOut(left) || walksOut(right)) return false;
  const shorter = left.length < right.length ? left : right;
  const longer = left.length < right.length ? right : left;
  return longer.startsWith(`${shorter}/`);
}

/**
 * Whether a path steps out of the tree it is written in.
 *
 * **A `..` segment is the only way out.** Every other segment names a place
 * inside the tree, so this is the one thing the comparison has to refuse.
 */
function walksOut(subject: string): boolean {
  return subject.split("/").some((segment) => segment === "..");
}

/**
 * The directory a URL sits in.
 *
 * **The path's own directory, not the whole site.** Two pages of one
 * documentation site are both documentation, so they are worth putting in
 * front of the model - but a page of the site and a download from it are not
 * the same kind of act.
 *
 * **A normalized URL has no scheme.** The cache remembers a URL by the page
 * it names, and that form carries no `https://` - so the host is read off the
 * front of it, and only a URL that still carries a scheme is parsed.
 */
export function urlDirectory(url: string): string {
  const withoutScheme = url.replace(/^[a-z]+:\/\//i, "");
  const slash = withoutScheme.indexOf("/");
  if (slash === -1) return withoutScheme.toLowerCase();
  const host = withoutScheme.slice(0, slash);
  const rest = withoutScheme.slice(slash + 1).split("?")[0];
  const parts = rest.split("/").filter(Boolean);
  return `${host.toLowerCase()}/${parts.slice(0, -1).join("/")}`;
}

/**
 * A subject, in the form the cache remembers it.
 *
 * **One form per kind.** A URL loses its scheme and its trailing slash, a
 * path loses its duplicate separators, and a command keeps its words. The
 * cache compares subjects, so both sides of a comparison have to be in this
 * form - otherwise a URL is compared against a URL that looks nothing like it.
 */
export function comparableSubject(kind: CacheKind, resource: string): string {
  if (kind === "webfetch") return normalizeUrl(resource);
  if (kind === "shell") return subjectOf(resource);
  return fileSubject(resource);
}

/**
 * A subject, in the form a refusal is remembered under.
 *
 * **A directory and its own glob are one act.** The host writes a directory
 * act as `<dir>/*`, but the same directory can be written bare - and a
 * refusal for one has to be a refusal for the other, or the act walks back
 * in through the other spelling.
 */
function deniedSubject(kind: CacheKind, subject: string): string {
  const folded = comparableSubject(kind, subject);
  if (kind !== "external_directory") return folded;
  return folded.replace(/\/\*$/, "");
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
  kind: CacheKind;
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

  // **The acts the reviewer refused.** A refusal is not an answer, so it is
  // never served - but it is a fact, and it stops the act from being served
  // by an allowance made for something else.
  const denied = new Map<string, number>();

  const alive = (entry: CacheEntry) => entry.expiresAt > Date.now();

  const popularityKey = (sessionID: string, command: string) => `${sessionID}\u0000${normalize(command)}`;

  /**
   * The key a refusal is remembered under.
   *
   * **The act and the session, and nothing else.** A refusal is about this
   * act - the same act in another session is another session's business, and
   * the same act under another request is still the same act.
   *
   * **A directory and the directory's own glob are one act.** The host
   * writes a directory act as `<dir>/*`, but the same directory can be
   * written bare - so the trailing glob is folded away, and a refusal for
   * one is a refusal for the other.
   */
  const deniedKey = (kind: CacheKind, subject: string, sessionID: string) =>
    `${sessionID}\u0000${kind}\u0000${deniedSubject(kind, subject)}`;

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
    markDenied(kind, subject, sessionID) {
      denied.set(deniedKey(kind, subject, sessionID), Date.now() + base);
    },
    isDenied(kind, subject, sessionID) {
      const key = deniedKey(kind, subject, sessionID);
      const at = denied.get(key);
      if (at === undefined) return false;
      if (at <= Date.now()) {
        denied.delete(key);
        return false;
      }
      return true;
    },
    clearDenied(kind, subject, sessionID) {
      denied.delete(deniedKey(kind, subject, sessionID));
    },
    findSimilar(kind, command, context, sessionID) {
      let best: CacheEntry | undefined;
      let bestScore = bar;
      // **Both sides are compared in the form they are remembered in.** The
      // entry holds a URL without its scheme and a path with its separators
      // folded, so a raw resource compared against it would never look alike
      // to itself.
      const subject = comparableSubject(kind, command);
      const verbs = commandVerbs(subject);
      for (const [key, entry] of [...entries.entries()]) {
        if (!alive(entry)) {
          entries.delete(key);
          continue;
        }
        // A judgment stays inside its session, and inside its kind - a URL is
        // not a shell command, however similar the characters look.
        if (entry.sessionID !== sessionID) continue;
        if (entry.kind !== kind) continue;
        // **A refused act is never answered from the cache.** The reviewer
        // refused it once, so it goes back to the reviewer.
        if (this.isDenied(kind, entry.command, sessionID)) continue;
        // **A path is its own identity.** `plan.md` and `plan2.md` are alike
        // in their characters and different files on disk, and `/docs/*` and
        // `/docs2/*` are alike in their characters and different trees - so a
        // path only ever answers for itself. The near match is for commands,
        // whose identity is what they do rather than what they are named.
        if (isFileKind(kind)) {
          if (entry.command !== subject) continue;
          if (similarity(entry.context, context) < bar) continue;
          return entry;
        }
        // Both sides have to match: the command, and the request it was for.
        const commandScore = similarity(entry.command, subject);
        if (commandScore < bestScore) continue;
        if (similarity(entry.context, context) < bar) continue;
        // The verbs have to match too - a URL has none, so a URL is matched on
        // its own text alone.
        if (kind === "shell" && verbs.join(" ") !== commandVerbs(entry.command).join(" ")) continue;
        // **A URL is judged by the site it is fetched from.** Two pages of
        // one documentation site are alike enough to compare, but a page of
        // the site and a download from it are not.
        if (kind === "webfetch" && urlDirectory(entry.command) !== urlDirectory(subject)) continue;
        if (commandScore > bestScore) {
          best = entry;
          bestScore = commandScore;
        }
      }
      return best;
    },
    candidates(kind, subject, sessionID, request: string, limit = 8) {
      const found: CacheEntry[] = [];
      const wanted = kind === "shell" ? commandVerbs(subject) : [];
      for (const [key, entry] of [...entries.entries()]) {
        if (!alive(entry)) {
          entries.delete(key);
          continue;
        }
        if (entry.sessionID !== sessionID) continue;
        if (entry.kind !== kind) continue;
        // **A refused act is never a candidate.** The reviewer refused this
        // act once, so it does not get an allowance made for something else
        // - it goes to the reviewer, which judges it again.
        if (this.isDenied(kind, entry.command, sessionID)) continue;
        // **A verdict is scoped to the request it was made under.** The
        // request being served now has to be the one the candidate was
        // judged for - so a candidate made under a different request never
        // reaches the model. A verdict made under no request at all is no
        // verdict to reuse.
        if (!entry.context) continue;
        if (similarity(entry.context, request) < bar) continue;
        // **The mechanical gate.** Two acts may only be compared when they
        // reach the same place and act the same way. A command matches a
        // command with the same verbs, a URL a URL on the same site, a file a
        // file in the same tree. Everything else never reaches the model.
        if (kind === "shell" && wanted.join(" ") !== commandVerbs(entry.command).join(" ")) continue;
        if (kind === "webfetch" && urlDirectory(entry.command) !== urlDirectory(subject)) continue;
        if (isFileKind(kind) && !samePlace(place(entry.command), place(subject))) continue;
        found.push(entry);
        if (found.length >= limit) break;
      }
      return found;
    },
    get size() {
      return entries.size;
    },
    get threshold() {
      return bar;
    },
  };
}