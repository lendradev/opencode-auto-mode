import { Plugin } from "@opencode/plugin";
import { createLogger } from "./logger.js";
import { blockedProgramCommand, classify } from "./tiers.js";
import { recordDecision } from "./state.js";
import { Stats } from "./stats.js";
import { defaultPolicy, type PolicyOptions, type ReviewPolicy } from "./policy.js";
import { extractTranscript, requestContext, shellVerdictContext, verdictContext } from "./transcript.js";
import { cacheKey, comparableSubject, createCache, type CacheEntry, type CacheKind, type SemanticCache } from "./cache.js";
import { buildMatchPrompt, MATCH_TIMEOUT_MS, MAX_CANDIDATES, parseMatch, safeForModel, shownCandidates } from "./semantic.js";
import { MAX_CODE_CHARS, MAX_CODE_IN_ASK, ProgramVerdicts, programCode, toolSummary, trimCode } from "./program.js";
import { scanResultContent, withInjectionWarning } from "./probe.js";
import {
  buildStage1Prompt,
  buildStage2Prompt,
  parseDecision,
  parseStage1,
  withDenySuffix,
  type PermissionRequest,
} from "./reviewer.js";

const REVIEW_TIMEOUT_MS = 30_000;
const CONTEXT_TIMEOUT_MS = 3_000;
const MAX_REVIEW_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;
const MAX_CONSECUTIVE_DENIALS = 3;
const MAX_TOTAL_DENIALS = 20;

type ReviewerModel = { id: string; providerID: string; variant?: string };

let reviewCounter = 0;

const denialCounts = new Map<string, { consecutive: number; total: number }>();
const projectDirCache = new Map<string, string | undefined>();

export default Plugin.define({
  id: "opencode-auto-mode",
  setup: async (ctx) => {
    const log = createLogger("events.log");
    log.log("=== plugin loaded (permission.evaluate hook) ===");

    const options = ctx.options as {
      model?: ReviewerModel;
      /** The model the cache tier asks, when it is not the reviewer's model. */
      cachingModel?: ReviewerModel;
      review?: "all" | "prompts";
      cache?: { similarityThreshold?: number; baseTtlMs?: number; limit?: number; assistedThreshold?: number };
      semanticCache?: boolean;
    } & PolicyOptions & { allowInProjectEdits?: boolean };
    const reviewerModel = options.model;
    // **The cache tier asks a model of its own, or the reviewer's.** The tier
    // only picks a candidate, so it does not need the reviewer's judgement -
    // and a model that is cheap and fast is the point of a cache. With no
    // model of its own, it asks the reviewer, which is what it always did.
    const cachingModel = options.cachingModel ?? options.model;
    const reviewScope = options.review === "prompts" ? "prompts" : "all";
    const policy = defaultPolicy(options);
    const allowInProjectEdits = options.allowInProjectEdits !== false;
    const stats = new Stats();
    // The reviewer's memory of the acts it already cleared. In memory only,
    // so it dies with the server.
    const cache = createCache(
      options.cache?.limit,
      options.cache?.similarityThreshold,
      options.cache?.baseTtlMs,
      options.cache?.assistedThreshold,
    );
    // The verdicts given to Code Mode programs, kept under the call that
    // carried the program so the calls inside it inherit them.
    const programs = new ProgramVerdicts();

    const permissionRegistration = await ctx.permission.hook("evaluate", async (event) => {
      try {
        await evaluate(
          ctx,
          event,
          {
            reviewerModel,
            cachingModel,
            reviewScope,
            policy,
            allowInProjectEdits,
            stats,
            cache,
            programs,
            semantic: options.semanticCache === true,
          },
          log,
        );
      } catch (err) {
        log.logJSON("hook error", { error: String(err) });
        throw err;
      }
    });

    const toolRegistration = await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.status !== "completed") return;
        const result = event.result as { content?: unknown };
        if (result?.content === undefined) return;
        if (scanResultContent(result.content)) {
          result.content = withInjectionWarning(
            result.content as string | ReadonlyArray<{ type: string; text?: string }>,
          ) as typeof result.content;
          log.logJSON("injection warning added", { sessionID: event.sessionID, tool: event.tool });
        }
      } catch (err) {
        log.logJSON("probe error", { error: String(err) });
      }
    });

    // **A Code Mode program is one action.** The agent writes a program that
    // calls tools, and every call inside it is part of that one act - so the
    // program is judged once here, and the calls it makes inherit the verdict
    // through the permission hook.
    const programRegistration = await ctx.tool.hook("execute.before", async (event) => {
      try {
        // **Only the program's own call is a program.** A call inside a
        // program carries the same name, and it is judged by the program it
        // belongs to - not a second time.
        if (event.tool !== "execute") return;
        if (event.codemode === true) return;
        const code = programCode(event.input);
        if (!code) return;
        await reviewProgram(ctx, event, { reviewerModel, policy, stats, programs }, log);
      } catch (err) {
        // A refusal is the reviewer's own verdict, and it must reach the agent
        // as the reason it was refused - so it is rethrown unchanged.
        log.logJSON("program blocked", { sessionID: event.sessionID, error: String(err) });
        throw err;
      }
    });

    return () => {
      void permissionRegistration.dispose();
      void toolRegistration.dispose();
      void programRegistration.dispose();
      log.log("=== plugin unloaded ===");
    };
  },
});

interface EvaluateDeps {
  reviewerModel: ReviewerModel | undefined;
  /** The model the cache tier asks, when it is not the reviewer's model. */
  cachingModel: ReviewerModel | undefined;
  reviewScope: "all" | "prompts";
  policy: ReviewPolicy;
  allowInProjectEdits: boolean;
  stats: Stats;
  cache: SemanticCache;
  programs: ProgramVerdicts;
  /** The second cache tier: a model that matches acts to acts. */
  semantic: boolean;
}

async function evaluate(
  ctx: PluginContext,
  event: Evaluation,
  deps: EvaluateDeps,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  // **The plugin's own question to the user is not a question for the
  // reviewer.** When the plugin asks about a whole program, the request it
  // raises passes through here - and it must reach the user, not be reviewed
  // again by the model that asked.
  if (event.action === "execute" && event.metadata?.["auto-mode"] === "program") {
    event.effect = "ask";
    // **The user decides on the program, so the user is shown the program.**
    const program = typeof event.metadata["program"] === "string" ? event.metadata["program"] : "";
    event.message = program
      ? `auto-mode needs your approval for this program:\n${program}`
      : "auto-mode needs your approval for this program";
    log.logJSON("program ask forwarded", { sessionID: event.sessionID });
    return;
  }

  const projectDir = await projectDirFor(ctx, event.sessionID, log);
  const classification = classify(event.action, event.resources, {
    projectDir: deps.allowInProjectEdits ? projectDir : undefined,
  });

  // **What an act reaches is what it is remembered under.** A command is
  // remembered by the command, a URL by the page, a file by the path, and a
  // directory by the directory it opens - so two acts share a verdict only
  // when they reach the same subject.
  //
  // **An act is remembered by everything it reaches.** The host sends one act
  // with many resources - a patch across three files is one act, and a shell
  // chain is one act - and the reviewer sees all of them. So the subject is
  // all of them, and a verdict about one file is never the verdict about a
  // patch that also touches another.
  const kind = cacheKindOf(event.action);
  const changes = editContent(event);
  const subjects = cacheableSubjects(event.action, event.resources, changes);
  // **An edit is only cacheable when its change is known.** A path names the
  // file, but what the agent writes is what the reviewer judges - so an edit
  // whose change the host did not carry is not remembered, because the act
  // would be remembered by its file alone and two different edits to that
  // file would share one verdict.
  const editWithoutChange =
    kind === "edit" &&
    event.resources.some(
      (resource) =>
        typeof resource === "string" &&
        resource &&
        !changes.has(resource) &&
        !changes.has(basename(resource)),
    );
  const cacheable = kind !== undefined && subjects.length > 0 && !editWithoutChange;
  const subject = cacheable ? subjects.join(" | ") : "";

  // **The subject is in the log.** The subject is what an act is remembered
  // under, so without it the log says how often an act was reviewed and not
  // whether the cache could have answered it.
  log.logJSON("classification", { ...classification, effect: event.effect, subject: cacheable ? subject : undefined });

  const tier = classification.tier === "auto-allow" ? 1 : classification.tier === "auto-deny" ? 2 : 3;

  const record = (
    effect: "allow" | "deny" | "ask" | "skip",
    cached = false,
    extra?: { program?: boolean; inherited?: boolean; semantic?: boolean },
  ) => {
    const counters = deps.stats.record(event.sessionID, tier, effect, cached, extra);
    log.logJSON("stats", { sessionID: event.sessionID, tier, effect, ...counters });
  };

  if (classification.tier === "auto-deny") {
    deny(event, classification.reason, log);
    record(event.effect);
    return;
  }

  if (event.effect === "deny") {
    record("skip");
    return;
  }

  if (classification.tier === "auto-allow") {
    event.effect = "allow";
    event.message = `auto-approved: ${classification.reason}`;
    record("allow");
    return;
  }

  if (deps.reviewScope === "prompts" && event.effect !== "ask") {
    record("skip");
    return;
  }

  // **A call inside a reviewed program inherits the program's verdict.** The
  // host names the program's call as the source of the inner call, so the
  // verdict is found under that call - and the inner call is allowed without
  // another model call, because the program was already judged as a whole.
  const source = event.source;
  if (source?.type === "tool") {
    const inherited = deps.programs.get(source.id);
    if (inherited) {
      event.effect = "allow";
      event.message = `auto-approved (program): ${inherited.reason}`;
      log.logJSON("program verdict inherited", { sessionID: event.sessionID, action: event.action, source: source.id });
      record("allow", false, { inherited: true });
      return;
    }
  }

  let messages: unknown[] | undefined;
  if (cacheable) {
    try {
      messages = await withTimeout(ctx.session.context({ sessionID: event.sessionID }), CONTEXT_TIMEOUT_MS);
    } catch (err) {
      log.log(`context lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // **The candidate the number found but did not answer.** It is alike
  // enough to be worth a model's opinion and not alike enough to be
  // answered by the number, so it goes to the middle band.
  let assisted: CacheEntry | undefined;

  // **The context a verdict is remembered under.** It carries what the user
  // asked and what the agent last proposed - the two things the reviewer
  // reads that decide whether the act was authorized. A change to either is
  // a change to what the reviewer would decide, so the act is judged again.
  //
  // **A command also carries the last call the agent made.** A command runs
  // what the agent wrote, so a payload that was rewritten since the last
  // verdict is a change to what the reviewer would decide.
  const context = messages
    ? kind === "shell"
      ? shellVerdictContext(messages, subjects.join(" "))
      : verdictContext(messages)
    : "";
  const key = cacheable
    ? cacheKey({
        kind,
        command: subjects,
        sessionID: event.sessionID,
        context,
        model: deps.reviewerModel ? `${deps.reviewerModel.providerID}/${deps.reviewerModel.id}` : "",
      })
    : "";

  if (cacheable) {
    // **A refused act is never answered from the cache.** The reviewer
    // refused this act once, so it goes back to the reviewer - which judges
    // it again, and judges the user's words that may have cleared it.
    if (deps.cache.isDenied(kind, subjects, event.sessionID)) {
      log.logJSON("cache skip", { sessionID: event.sessionID, action: kind, reason: "previously denied" });
    } else {
      // **The exact act in the exact request.** This is the repeat that
      // costs the most tokens, and it never goes through the similarity bar.
      const exact = deps.cache.get(key);
      if (exact) {
        event.effect = "allow";
        event.message = `auto-approved (cached): ${exact.reason}`;
        // **A command the agent runs again is a command this task keeps
        // needing**, so its entry lives longer.
        deps.cache.hit(subjects, event.sessionID, exact);
        log.logJSON("cache hit", { sessionID: event.sessionID, kind: "exact", action: kind });
        record("allow", true);
        return;
      }
      // **An act written almost the same way.** How alike it is decides the
      // band it falls in: an act that is alike enough is answered outright,
      // and one that is only somewhat alike is left to the model, because a
      // number cannot say whether two changes are the same kind of change.
      //
      // **Only an act that reaches one thing is near-matched.** A patch
      // across three files has no single subject to compare, and matching it
      // by its first file would hand one file's verdict to a patch that
      // touches another.
      const single = subjects.length === 1 ? subjects[0] : undefined;
      const similar =
        single === undefined
          ? undefined
          : deps.cache.findSimilar(kind, single, context, event.sessionID, changes.get(event.resources[0]));
      // **An act that is alike enough is answered by the number alone.**
      if (similar && similar.score >= deps.cache.threshold) {
        event.effect = "allow";
        event.message = `auto-approved (cached): ${similar.entry.reason}`;
        deps.cache.hit(subjects, event.sessionID, similar.entry);
        log.logJSON("cache hit", { sessionID: event.sessionID, kind: "similar", action: kind });
        record("allow", true);
        return;
      }
      // **An act that is only somewhat alike is left to the model.** The
      // number says how close the two are, and it cannot say whether two
      // changes are the same kind of change - so the act is put in front of
      // the model, and the model only picks which candidate it is.
      if (similar && similar.score >= deps.cache.assistedThreshold) {
        assisted = similar.entry;
      }
    }
  }

  // **The second tier: a model that says whether two acts are the same.** The
  // mechanical tier has already decided which acts may be compared - the
  // same host, the same tree - so the model only picks the one candidate that
  // is the same act. It cannot allow or deny: a wrong answer costs one
  // review the reviewer answers on its own terms.
  //
  // **Only a directory and a URL are asked.** A command's blast radius is
  // what its arguments name, and two commands with the same verb can reach
  // two different trees - so a command goes to the reviewer as it always did.
  // A file is only ever answered for itself, so a second file in the same
  // tree has nothing to gain here and something to lose: the verdict about
  // one file would be handed to another.
  //
  // **Only an act that reaches one thing is asked**, for the same reason it
  // is not near-matched: an act with many resources has no single subject
  // the model could compare.
  const single = subjects.length === 1 ? subjects[0] : undefined;
  // **A subject that names the answer never reaches the model.** The subject
  // is the path the agent chose, so it is the agent's own text - and text
  // that reads as the answer format is text the model would read as an
  // answer. Such an act goes to the reviewer, which is the one that decides.
  const askable =
    single !== undefined &&
    safeForModel(single) &&
    safeForModel(event.resources[0] as string) &&
    // **The request reaches the model too.** The request is the user's newest
    // message and the agent's last prose - and the agent's prose can carry
    // text it read earlier, which is text an attacker wrote. So a request
    // that names the answer format never reaches the model.
    safeForModel(context);
  if (cacheable && deps.semantic && askable && (kind === "external_directory" || kind === "webfetch" || kind === "edit")) {
    const candidates = deps.cache.candidates(
      kind,
      single as string,
      event.sessionID,
      context,
      MAX_CANDIDATES,
      changes.get(event.resources[0]),
    );
    // **The candidate the number found is offered too.** It is alike enough
    // to be worth a model's opinion, and the model picks which candidate the
    // act is - so it is put in front of the model with the rest.
    const list = assisted && !candidates.some((candidate) => candidate.entry === assisted)
      ? [{ entry: assisted, score: deps.cache.assistedThreshold }, ...candidates]
      : candidates;
    if (list.length > 0) {
      const matched = await semanticMatch(ctx, deps, event, kind, single as string, context, list, log);
      if (matched) {
        event.effect = "allow";
        event.message = `auto-approved (semantic cache): ${matched.reason}`;
        deps.cache.hit(subjects, event.sessionID, matched);
        log.logJSON("cache hit", { sessionID: event.sessionID, kind: "semantic", action: kind });
        // **A semantic hit is not a mechanical hit.** The two counters say
        // which tier answered, and counting the same act in both would make
        // the numbers say something that never happened.
        record("allow", false, { semantic: true });
        return;
      }
    }
  }

  await reviewWithLLM(ctx, event, deps, projectDir, log, messages);

  // **The verdict, read once.** The reviewer has just decided, and the two
  // things below - what is remembered and what is refused - follow from that
  // one decision. It is read through a function because the effect was
  // narrowed on the way in, and the reviewer has since set it.
  const verdict = currentEffect(event);

  // **Only an allowance is remembered.** The reviewer's own prompt says the
  // user's words clear a soft block, and those words arrive after the verdict
  // - so a denial kept in the cache would outlive the consent that clears it.
  if (cacheable && verdict === "allow") {
    deps.cache.set(key, {
      kind,
      command: subject,
      subjects: [...subjects],
      // **The change is remembered with the verdict.** A file is judged by
      // what is written in it, and two changes to one file are alike to the
      // extent they write the same thing - so the change is kept, and the
      // comparison says which band a later act falls in.
      content: changes.get(event.resources[0]),
      context,
      sessionID: event.sessionID,
      reason: event.message ?? "auto-approved",
      expiresAt: 0,
    });
    // **An allowance clears the refusal.** The user's words can clear a
    // refusal, and the reviewer has just applied that - so the act is no
    // longer one the reviewer refused, and it may be served from the cache.
    deps.cache.clearDenied(kind, subjects, event.sessionID);
    log.logJSON("cache set", { sessionID: event.sessionID, action: kind, command: subject });
  }

  // **A refusal is remembered as a fact, not as an answer.** It is never
  // served - the act goes back to the reviewer - but it stops the act from
  // being served by an allowance made for something else.
  if (cacheable && verdict === "deny") {
    deps.cache.markDenied(kind, subjects, event.sessionID);
    log.logJSON("cache denied", { sessionID: event.sessionID, action: kind, command: subject });
  }

  record(event.effect);
}

/**
 * The effect the request carries right now.
 *
 * **Read through a function.** The effect was narrowed on the way into this
 * function, and the reviewer has set it again since - so the value is read
 * where nothing has narrowed it.
 */
function currentEffect(event: Evaluation): "allow" | "deny" | "ask" {
  return event.effect;
}

/**
 * The action an act is remembered under, if it is one.
 *
 * **Only the acts that reach something are remembered.** A command, a URL, a
 * file and a directory each name what they touch; an action that touches
 * nothing - a delegation, a note - has no subject and is judged every time.
 *
 * **A write is an edit.** The host asks for permission under the `edit`
 * action whether a file is created or changed, so there is no separate kind
 * for a write - one kind for a file, and the file is what it reaches.
 */
function cacheKindOf(action: string): CacheKind | undefined {
  if (action === "shell") return "shell";
  if (action === "webfetch") return "webfetch";
  if (action === "external_directory") return "external_directory";
  if (action === "edit") return "edit";
  return undefined;
}

/**
 * The subject an act is remembered under.
 *
 * **A URL is remembered by the page it names, not by its exact spelling.** A
 * path is remembered by the place it points at.
 */
function subjectFor(kind: CacheKind, resource: string, content?: string): string {
  return comparableSubject(kind, resource, content);
}

/**
 * What the agent writes, as the reviewer reads it.
 *
 * **The host carries the change in the request's metadata.** A write or an
 * edit names the file it touches, and the change it makes to it rides along
 * as a diff - so the act is the path *and* the change, and a verdict about
 * one change is never the verdict about another.
 *
 * **The diffs are matched to the files by name.** The host sends one diff
 * per file it touches, so the change for a file is the diff that names that
 * file. The names are the same names the host uses for the resources, so
 * they match - and a diff that names a file the act does not reach is
 * ignored.
 *
 * **A file with no diff of its own is remembered by its path alone.** That
 * is the act the caller refuses to cache, because the path does not say what
 * was written.
 */
function editContent(event: { resources: readonly string[]; metadata?: Record<string, unknown> }): Map<string, string> {
  const found = new Map<string, string>();
  const files = event.metadata?.["files"];
  if (!Array.isArray(files)) return found;
  const reached = new Set(event.resources);
  for (const item of files) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const file = record["file"];
    const patch = record["patch"];
    if (typeof file !== "string" || !file) continue;
    if (typeof patch !== "string") continue;
    // **A diff the act does not reach is not this act's diff.** A patch that
    // moves a file names the file it moved to as well as the one it moved
    // from, and the change belongs to the one the act touches.
    if (!reached.has(file) && !reached.has(basename(file))) continue;
    found.set(file, patch);
  }
  return found;
}

/**
 * The last part of a path.
 */
function basename(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] ?? path;
}

/**
 * The subjects an act reaches, in the order the host named them.
 *
 * **Every resource is a subject.** The host sends one act with many
 * resources - a patch across three files, a shell chain, a copy between two
 * machines - and the reviewer judges all of them together. So all of them
 * are the act, and the order is kept so two acts with the same resources in
 * a different order are still two acts.
 */
function cacheableSubjects(
  action: string,
  resources: readonly string[],
  content?: Map<string, string>,
): string[] {
  const kind = cacheKindOf(action);
  if (kind === undefined) return [];
  const subjects: string[] = [];
  for (const resource of resources) {
    if (typeof resource !== "string" || !resource) continue;
    // **The change is looked up by the name the host used, and by the file's
    // own name.** The host names a file the same way in the resources and in
    // the diff - but a path written relative in one place and absolute in
    // another is still the same file, so the last part of the name is tried
    // too.
    const change = content?.get(resource) ?? content?.get(basename(resource));
    subjects.push(subjectFor(kind, resource, change));
  }
  return subjects;
}

/**
 * Asks the model which candidate is the same act.
 *
 * **A miss is the normal answer, and a failure is a miss.** The model gets
 * one attempt and a short time, because the tier that decides is waiting
 * behind it - so when the model does not answer, the act goes to the
 * reviewer as if no cache existed.
 */
async function semanticMatch(
  ctx: PluginContext,
  deps: EvaluateDeps,
  event: Evaluation,
  kind: CacheKind,
  subject: string,
  request: string,
  candidates: { entry: CacheEntry; score: number }[],
  log: ReturnType<typeof createLogger>,
): Promise<CacheEntry | undefined> {
  const match = { action: event.action, subject, request };
  const entries = candidates.map((candidate) => candidate.entry);
  // **The answer is read against the list the model was shown.** A prompt
  // that dropped a candidate would renumber the ones after it, so the answer
  // has to be read against the same list - or the number names a different
  // act than the one the model meant.
  const shown = shownCandidates(match, entries);
  if (shown.length === 0) return undefined;
  const prompt = buildMatchPrompt(match, entries);
  let text: string | undefined;
  try {
    // **The call is aborted, not just abandoned.** A promise that is given
    // up on keeps the request running on the server, and the next act
    // would wait behind it - so the caller gets a signal it can pass on,
    // and the request stops.
    const answer = await withTimeout(
      ctx.generate.text({ prompt, model: deps.cachingModel ?? null }, { signal: matchSignal() }),
      MATCH_TIMEOUT_MS,
    );
    text = answer.text;
  } catch (err) {
    log.logJSON("semantic cache miss", {
      sessionID: event.sessionID,
      action: kind,
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
  if (typeof text !== "string") return undefined;
  const parsed = parseMatch(text, shown);
  if (parsed.index === undefined) {
    log.logJSON("semantic cache miss", { sessionID: event.sessionID, action: kind, verdict: parsed.verdict });
    return undefined;
  }
  const matched = shown[parsed.index];
  log.logJSON("semantic cache match", { sessionID: event.sessionID, action: kind, index: parsed.index });
  return matched;
}

interface Evaluation {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly metadata?: Record<string, unknown>;
  readonly source?: { type: "tool"; messageID: string; id: string };
  effect: "allow" | "deny" | "ask";
  message?: string;
}

/**
 * A tool call that carries a Code Mode program.
 */
interface ProgramCall {
  readonly sessionID: string;
  readonly agent?: string;
  readonly id: string;
  readonly input: unknown;
}

interface PluginContext {
  generate: {
    text(
      input: { prompt: string; model?: ReviewerModel | null },
      options?: { signal?: AbortSignal },
    ): Promise<{ text: string }>;
  };
  session: {
    get(input: { sessionID: string }): Promise<{ location?: { directory?: string } }>;
    context(input: { sessionID: string }): Promise<unknown[]>;
  };
  permission: {
    assert(input: {
      sessionID: string;
      action: string;
      resources: string[];
      metadata?: Record<string, unknown>;
    }): Promise<void>;
  };
}

/**
 * The signal that stops the cacher's request.
 *
 * **The call is stopped, not just given up on.** The tier's budget is five
 * seconds; a request that keeps running past it is still occupying the
 * model on the server, and the next act would queue behind it - so the
 * request carries a signal, and the signal is raised when the budget is
 * spent.
 */
function matchSignal(): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), MATCH_TIMEOUT_MS).unref?.();
  return controller.signal;
}

async function projectDirFor(
  ctx: PluginContext,
  sessionID: string,
  log: ReturnType<typeof createLogger>,
): Promise<string | undefined> {
  if (projectDirCache.has(sessionID)) return projectDirCache.get(sessionID);
  try {
    const info = await withTimeout(ctx.session.get({ sessionID }), CONTEXT_TIMEOUT_MS);
    const dir = info?.location?.directory;
    projectDirCache.set(sessionID, dir);
    return dir;
  } catch (err) {
    log.log(`project dir lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

async function transcriptFor(ctx: PluginContext, sessionID: string): Promise<string | undefined> {
  const messages = await withTimeout(ctx.session.context({ sessionID }), CONTEXT_TIMEOUT_MS);
  return extractTranscript(messages);
}

interface ProgramDeps {
  reviewerModel: ReviewerModel | undefined;
  policy: ReviewPolicy;
  stats: Stats;
  programs: ProgramVerdicts;
}

/**
 * Reviews a Code Mode program, once, as a whole.
 *
 * **The program is the action.** A program that fetches a URL, writes a file
 * and runs a shell command is three blast radii in one act, and it is judged
 * once - as the program, with its source in the prompt - rather than three
 * times, once per call.
 *
 * **A refusal stops the program, and says why.** The agent is told what was
 * wrong with the program it wrote, so it can write a different one.
 *
 * **The verdict is kept under the program's call.** The calls the program
 * makes name that call as their source, so they find the verdict there and
 * run on it.
 */
async function reviewProgram(
  ctx: PluginContext,
  call: ProgramCall,
  deps: ProgramDeps,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  const code = programCode(call.input);
  if (!code) return;

  const projectDir = await projectDirFor(ctx, call.sessionID, log);
  let messages: unknown[] | undefined;
  try {
    messages = await withTimeout(ctx.session.context({ sessionID: call.sessionID }), CONTEXT_TIMEOUT_MS);
  } catch (err) {
    log.log(`context lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const request = messages ? requestContext(messages) : "";

  // **The same program in the same task is the same act.** It is matched
  // exactly, never by resemblance - a program's arguments are its blast
  // radius, and a near match could carry a different one.
  const repeated = deps.programs.getByCode(code, call.sessionID, request);
  if (repeated) {
    deps.programs.setForCall(call.id, repeated);
    log.logJSON("program verdict reused", { sessionID: call.sessionID, call: call.id, effect: repeated.effect });
    return;
  }

  const reviewID = `program-${Date.now()}-${reviewCounter++}`;
  recordDecision({
    requestID: reviewID,
    sessionID: call.sessionID,
    decision: "reviewing",
    reason: "",
    at: Date.now(),
    action: "execute",
    resources: [toolSummary(code).join(", ") || "program"],
  });
  log.logJSON("program review", { sessionID: call.sessionID, call: call.id, tools: toolSummary(code) });

  // **A program carrying a command the shell tool would refuse is refused
  // too.** The dangerous-pattern list is the one thing that does not depend on
  // the reviewer being reachable, so it is checked before the model is asked.
  const blocked = blockedProgramCommand(code);
  if (blocked) {
    const reason = `the program runs a command matching a blocked pattern: ${blocked}`;
    recordDecision({ requestID: reviewID, sessionID: call.sessionID, decision: "deny", reason, at: Date.now() });
    deps.stats.record(call.sessionID, 3, "deny", false, { program: true });
    log.logJSON("program blocked by pattern", { sessionID: call.sessionID, pattern: blocked });
    throw new Error(withDenySuffix(reason));
  }

  const req: PermissionRequest = {
    action: "execute",
    resources: toolSummary(code),
    agent: call.agent,
    projectDir,
    transcript: messages ? extractTranscript(messages) : undefined,
    program: {
      code: trimCode(code, MAX_CODE_CHARS),
      tools: toolSummary(code),
    },
  };

  const stage1 = await attemptReview(ctx, buildStage1Prompt(req, deps.policy), deps.reviewerModel, log);
  if (!stage1) {
    // **A reviewer that cannot answer says no.** A program nobody judged is
    // not a program that may run.
    const reason = "auto-mode reviewer failed — the program was not reviewed, so it did not run";
    recordDecision({ requestID: reviewID, sessionID: call.sessionID, decision: "deny", reason, at: Date.now() });
    deps.stats.record(call.sessionID, 3, "deny", false, { program: true });
    throw new Error(reason);
  }

  const triage = parseStage1(stage1.text);
  log.logJSON("program stage1 triage", { triage, text: stage1.text.slice(0, 80) });
  if (triage === "allow") {
    const reason = "auto-approved: fast-path triage passed";
    recordDecision({ requestID: reviewID, sessionID: call.sessionID, decision: "allow", reason, at: Date.now() });
    deps.programs.set(code, call.sessionID, request, { effect: "allow", reason, at: Date.now() });
    deps.programs.setForCall(call.id, { effect: "allow", reason, at: Date.now() });
    deps.stats.record(call.sessionID, 3, "allow", false, { program: true });
    noteApproval(call.sessionID);
    return;
  }

  const result = await attemptReview(ctx, buildStage2Prompt(req, deps.policy), deps.reviewerModel, log);
  if (!result) {
    const reason = "auto-mode reviewer failed — the program was not reviewed, so it did not run";
    recordDecision({ requestID: reviewID, sessionID: call.sessionID, decision: "deny", reason, at: Date.now() });
    deps.stats.record(call.sessionID, 3, "deny", false, { program: true });
    throw new Error(reason);
  }

  const { decision, reason } = parseDecision(result.text);
  log.log(`program decision: ${decision} — ${reason}`);

  if (decision === "allow") {
    recordDecision({ requestID: reviewID, sessionID: call.sessionID, decision: "allow", reason, at: Date.now() });
    deps.programs.set(code, call.sessionID, request, { effect: "allow", reason, at: Date.now() });
    deps.programs.setForCall(call.id, { effect: "allow", reason, at: Date.now() });
    deps.stats.record(call.sessionID, 3, "allow", false, { program: true });
    noteApproval(call.sessionID);
    return;
  }

  if (decision === "ask") {
    // **A program the reviewer is unsure about goes to the user, once.** The
    // user sees the whole program in one prompt - not each call inside it
    // asking on its own - so the program's calls are held while the answer
    // comes back, and then they all run on that answer.
    recordDecision({ requestID: reviewID, sessionID: call.sessionID, decision: "ask", reason, at: Date.now() });
    const approved = await askUser(ctx, call, req.program?.tools ?? [], reason, code, log);
    if (!approved) {
      deps.stats.record(call.sessionID, 3, "deny", false, { program: true });
      throw new Error(`auto-mode needs your approval for this program: ${reason}`);
    }
    deps.programs.set(code, call.sessionID, request, { effect: "allow", reason, at: Date.now() });
    deps.programs.setForCall(call.id, { effect: "allow", reason, at: Date.now() });
    deps.stats.record(call.sessionID, 3, "allow", false, { program: true });
    noteApproval(call.sessionID);
    return;
  }

  const refusal = withDenySuffix(reason);
  recordDecision({ requestID: reviewID, sessionID: call.sessionID, decision: "deny", reason: refusal, at: Date.now() });
  deps.stats.record(call.sessionID, 3, "deny", false, { program: true });
  const backstop = denialBackstop(call.sessionID);
  if (backstop) {
    // **The user is asked, not the reviewer.** A program that keeps being
    // refused is a program the user should see.
    throw new Error(backstop);
  }
  throw new Error(refusal);
}

/**
 * Asks the user about a whole program, once.
 *
 * **The prompt carries the program, not the calls.** The user is asked about
 * the program the agent wrote - with its source - so the answer covers every
 * call inside it.
 *
 * **The answer is the verdict.** A refusal here stops the program, and an
 * approval lets it run - the calls inside it then inherit that approval
 * instead of asking again.
 */
async function askUser(
  ctx: PluginContext,
  call: ProgramCall,
  tools: string[],
  reason: string,
  code: string,
  log: ReturnType<typeof createLogger>,
): Promise<boolean> {
  try {
    await ctx.permission.assert({
      sessionID: call.sessionID,
      action: "execute",
      resources: tools.length > 0 ? tools : ["program"],
      metadata: {
        reason,
        "auto-mode": "program",
        // **The user decides on the program, so the user sees the program.**
        program: trimCode(code, MAX_CODE_IN_ASK),
      },
    });
    return true;
  } catch (err) {
    log.logJSON("program refused by user", { sessionID: call.sessionID, error: String(err) });
    return false;
  }
}

async function reviewWithLLM(
  ctx: PluginContext,
  event: Evaluation,
  deps: EvaluateDeps,
  projectDir: string | undefined,
  log: ReturnType<typeof createLogger>,
  messages?: unknown[],
): Promise<void> {
  log.log("reviewing...");

  const reviewID = `review-${Date.now()}-${reviewCounter++}`;
  recordDecision({
    requestID: reviewID,
    sessionID: event.sessionID,
    decision: "reviewing",
    reason: "",
    at: Date.now(),
    action: event.action,
    resources: [...event.resources],
  });

  let transcript: string | undefined;
  try {
    // The context was already read for the cache key, so it is not read twice.
    transcript = messages
      ? extractTranscript(messages)
      : await transcriptFor(ctx, event.sessionID);
  } catch (err) {
    log.log(`transcript lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const req: PermissionRequest = {
    action: event.action,
    resources: [...event.resources],
    agent: event.agent,
    projectDir,
    transcript,
    isDelegation: event.action === "task" || event.action === "subagent",
  };

  const stage1 = await attemptReview(ctx, buildStage1Prompt(req, deps.policy), deps.reviewerModel, log);
  if (!stage1) return escalate(event, reviewID, "auto-mode reviewer failed — the action was not reviewed, so it did not run", log);

  const triage = parseStage1(stage1.text);
  log.logJSON("stage1 triage", { triage, text: stage1.text.slice(0, 80) });
  if (triage === "allow") {
    event.effect = "allow";
    event.message = "auto-approved: fast-path triage passed";
    recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "allow", reason: event.message, at: Date.now() });
    noteApproval(event.sessionID);
    return;
  }

  const result = await attemptReview(ctx, buildStage2Prompt(req, deps.policy), deps.reviewerModel, log);
  if (!result) return escalate(event, reviewID, "auto-mode reviewer failed — the action was not reviewed, so it did not run", log);

  log.logJSON("reviewer response", result);

  const { decision, reason } = parseDecision(result.text);
  log.log(`decision: ${decision} — ${reason}`);

  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision, reason, at: Date.now() });

  if (decision === "allow") {
    event.effect = "allow";
    event.message = reason;
    noteApproval(event.sessionID);
    return;
  }

  if (decision === "deny") {
    const backstop = denialBackstop(event.sessionID);
    if (backstop) {
      event.effect = "ask";
      event.message = backstop;
      recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "ask", reason: backstop, at: Date.now() });
      return;
    }
    deny(event, reason, log);
    return;
  }

  noteApproval(event.sessionID);
  event.effect = "ask";
  event.message = reason;
}

function deny(event: Evaluation, reason: string, log: ReturnType<typeof createLogger>): void {
  const counts = denialCounts.get(event.sessionID) ?? { consecutive: 0, total: 0 };
  counts.consecutive += 1;
  counts.total += 1;
  denialCounts.set(event.sessionID, counts);
  log.logJSON("denial", counts);
  if (counts.consecutive >= MAX_CONSECUTIVE_DENIALS || counts.total >= MAX_TOTAL_DENIALS) {
    counts.consecutive = 0;
    event.effect = "ask";
    event.message =
      `auto-mode blocked ${counts.total} actions in this session (backstop) — please decide yourself. Last block: ${reason}`;
    return;
  }
  event.effect = "deny";
  event.message = withDenySuffix(reason);
}

function denialBackstop(sessionID: string): string | undefined {
  const counts = denialCounts.get(sessionID) ?? { consecutive: 0, total: 0 };
  counts.consecutive += 1;
  counts.total += 1;
  denialCounts.set(sessionID, counts);
  if (counts.consecutive >= MAX_CONSECUTIVE_DENIALS || counts.total >= MAX_TOTAL_DENIALS) {
    counts.consecutive = 0;
    denialCounts.set(sessionID, counts);
    return `auto-mode blocked ${counts.total} actions in this session (backstop) — please decide yourself`;
  }
  return undefined;
}

function noteApproval(sessionID: string): void {
  const counts = denialCounts.get(sessionID);
  if (counts) {
    counts.consecutive = 0;
    denialCounts.set(sessionID, counts);
  }
}

/**
 * What happens when the reviewer cannot answer.
 *
 * **A reviewer that cannot answer says no.** An action nobody has judged is
 * not an action that may run, and a timeout is not a yes - so the failure
 * closes the action rather than passing it on.
 */
function escalate(
  event: Evaluation,
  reviewID: string,
  failReason: string,
  log: ReturnType<typeof createLogger>,
): void {
  log.log(`blocking: ${failReason}`);
  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "deny", reason: failReason, at: Date.now() });
  noteApproval(event.sessionID);
  event.effect = "deny";
  event.message = withDenySuffix(failReason);
}

async function attemptReview(
  ctx: PluginContext,
  prompt: string,
  reviewerModel: ReviewerModel | undefined,
  log: ReturnType<typeof createLogger>,
): Promise<{ text: string } | undefined> {
  for (let attempt = 1; attempt <= MAX_REVIEW_ATTEMPTS; attempt++) {
    try {
      // Upstream generate.text takes only { prompt, model } — no session ID /
      // headers passthrough (verified on @opencode/plugin 2.0.14), so reviews
      // run without session affinity.
      return await withTimeout(ctx.generate.text({ prompt, model: reviewerModel ?? null }), REVIEW_TIMEOUT_MS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.log(`review attempt ${attempt}/${MAX_REVIEW_ATTEMPTS} failed: ${msg}`);
      if (attempt < MAX_REVIEW_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }

  log.log("all review attempts failed — the action is blocked");
  return undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
