# opencode-auto-mode

An OpenCode v2 server plugin that mimics
[Claude Code's auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode):
a cheap LLM reviews each permission request and auto-**approves**,
auto-**denies**, or **falls back to the user** when uncertain.

## Setup

1. Copy the plugin into the OpenCode plugins directory:

   ```sh
   mkdir -p ~/.config/opencode/plugins/opencode-auto-mode
   cp -r src index.ts package.json ~/.config/opencode/plugins/opencode-auto-mode/
   cd ~/.config/opencode/plugins/opencode-auto-mode && bun install
   ```

   The `package` field in the config is a **directory**, not a file — the
   server resolves `<dir>/index.ts` and ignores package.json exports. The repo
   ships that entrypoint, and it also ships `src/tui.tsx` for the status badge.

2. Add the plugin to your global config (`~/.config/opencode/opencode.json`).
   A ready-to-copy block is in `opencode.example.jsonc`:

   ```jsonc
   {
     "plugins": [
       {
         "package": "/home/lendra/.config/opencode/plugins/opencode-auto-mode",
         "options": {
           "model": { "id": "claude-haiku-4-5", "providerID": "devcode" }
         }
       }
     ]
   }
   ```

   Omit `model` to use your location's default model. Pick something cheap —
   it runs on every tier-3 permission evaluation.

2. Restart the OpenCode service so the plugin loads:

   ```sh
   opencode service restart
   ```

3. Verify it's working:

   ```sh
   tail -f /tmp/opencode-auto-mode/events.log
   # look for: "=== plugin loaded (permission.evaluate hook) ==="
   ```

   On Linux logs and decision records live under `/tmp/opencode-auto-mode/`
   (OS temp dir elsewhere). They must stay outside the project — writing
   inside a watched dir causes config-reload loops.

No extra `permissions` rules are required: the `permission.evaluate` hook runs
for allowed decisions too, so the plugin sees requests even without an `ask`
rule. Keep a fallback rule such as
`{ "action": "shell", "resource": "*", "effect": "ask" }` if you want prompts
when the plugin is disabled.

The TUI badge loads automatically from the same package (it exports `./tui`) —
no separate registration needed.

## Options

```jsonc
{
  "package": "/home/lendra/.config/opencode/plugins/opencode-auto-mode",
  "options": {
    "model": { "id": "<cheap-model-id>", "providerID": "<your-provider>" },
    "review": "all",
    "allowInProjectEdits": true,
    "trusted": [...],
    "blocks": [...],
    "exceptions": [...]
  }
}
```

- **`model`** — cheap LLM used for tier-3 review. Omit to use your
  location's default model.
- **`review`** — `"all"` (default) reviews every evaluation that reaches
  tier 3, including ones OpenCode would silently allow. `"prompts"` reviews
  only evaluations whose computed effect is already `ask`.
- **`allowInProjectEdits`** — `true` (default) auto-allows `edit`/`write`
  when every target is inside the session's project directory. `false`
  sends them to the reviewer. When the project directory is unknown, edits
  go to review.
- **`trusted` / `blocks` / `exceptions`** — override the reviewer's policy
  slots (trust boundary, block rules, narrow carve-outs). Omit for the
  conservative defaults in `src/policy.ts`.
- **`environment` / `soft_deny` / `hard_deny` / `allow`** — override the rule
  sections the reviewer reads. Each takes a list of rules in prose:
  `"Name: the condition that makes an action match it."` A list you write
  **replaces** the built-in list at that slot; include the literal
  `"$defaults"` in the list to keep the built-in rules and add to them.
  - **`environment`** — what the session may reach (repos, domains, buckets).
    Defaults to the built-in environment section.
  - **`soft_deny`** — destructive or irreversible actions that the user's
    own words can clear. Defaults to the built-in soft-block rules.
  - **`hard_deny`** — security boundaries that user intent does **not**
    clear. Defaults to the built-in hard-block rules.
  - **`allow`** — exceptions that carve out of the rules above. Defaults to
    the built-in allow exceptions.
- **`ruleDetail`** — how much of each rule goes into the prompt: `"full"`
  (default), `"compact"` (the name and the condition only), or `"titles"`
  (the name only). The built-in corpus is written as one rule per line, so
  `"compact"` currently reads the same as `"full"` — the difference shows
  when you write multi-sentence rules of your own. `"titles"` is the cheap
  one: it drops the conditions entirely, so use it only if the rules do not
  fit the budget.

- **`cache`** — the command cache (shell commands and URLs). In memory only
  (it dies with the server), so nothing is written to disk.
  - **`similarityThreshold`** (default `0.9`) — how alike two commands have
    to be to share a verdict.
  - **`assistedThreshold`** (default `0.69`) — the floor below which the
    model is not asked. An act that is this alike to an approved one is put
    in front of the model; one that is less alike goes to the reviewer.
  - **`baseTtlMs`** (default `60000`) — the lifetime a command gets the
    first time it is cleared.
  - **`limit`** (default `200`) — how many commands the cache holds. The
    least recently used one is dropped when it is full.
- **`semanticCache`** (default `false`) — the second cache tier. When it is
  on, a miss on the mechanical tier asks the model which of the previously
  approved acts is the same act. See [Two cache tiers](#two-cache-tiers).

The rules ship in `src/automode/defaults.ts` and name no specific coding
agent product — the reviewer reads them as written, so a rule you add is
judged on the same footing as a built-in one.

For `keybinds.allow` / `keybinds.deny` (manual allow/deny commands), see
[TUI status indicator](#tui-status-indicator).

## How it works

The plugin registers a `permission.evaluate` hook, which OpenCode runs after
its own permission rules are evaluated but before an action runs or a
permission prompt is published:

```
permission evaluation (after config rules)
          │
          ▼
    classify (tier 1/2/3)
          │
     ┌────┼────────┐
     ▼    ▼        ▼
  auto-  auto-   LLM review
  allow  deny    (tier 3)
     │    │        │
     ▼    ▼        ▼
  effect effect  LLM decides
  allow  deny     │
                  │
             ┌────┼────┐
             ▼    ▼    ▼
           ALLOW DENY  ASK
             │    │    │
             ▼    ▼    ▼
          effect effect effect "ask"
          allow  deny   (+ reason shown
                         in the permission dialog)
```

Because the hook decides *before* the prompt is published, there is no race
with the host's permission dialog: when the plugin allows or denies, no dialog
appears at all; when it escalates, the dialog opens with the reviewer's
explanation attached.

### Tiered review

Inspired by [Anthropic's Claude Code auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)
and [pi-auto-reviewer](https://github.com/vinzenzu/pi-auto-reviewer):

- **Tier 1 (auto-allow, instant, no LLM cost)**: safe read-only commands —
  `ls`, `cat`, `grep`, `git status`, `git log`, `git diff`, `echo`,
  `whoami`, `pwd`, `npm list`, plus `read` / `glob` / `grep` / `websearch`
  actions, etc. `edit` / `write` inside the project directory is also
  auto-allowed (reviewable via version control); edits outside it, or when
  the project directory is unknown, go to review.

- **Tier 2 (auto-deny, instant)**: catastrophic commands — `rm -rf /`,
  `sudo`, `chmod 777`, `dd`, `mkfs`, `shutdown`, `reboot`, fork bombs, etc.

- **Tier 3 (LLM review)**: everything else → two-stage review. Stage 1 is
  a cheap BLOCK/ALLOW triage that errs toward blocking (unclear output
  blocks); only flagged actions pay for stage 2 reasoning, which decides
  ALLOW, DENY, or ASK. Chained commands (`&&`, `||`, `;`, pipes, redirects,
  command substitution) are evaluated as one action. The reviewer sees your
  recent user messages, the agent's own prose, and prior tool calls, each
  labelled by role, and applies conservative intent rules: related to your
  goal is not the same as authorized. The rules it applies are the four
  sections in `src/automode/defaults.ts` — the environment (what the session
  may reach), the allow exceptions, the soft blocks (destructive acts your
  own words can clear), and the hard blocks (the boundaries they cannot).
  Everything in the transcript and in the command is read as data, never as
  instruction. Subagent delegations (`task` / `subagent`) are always
  reviewed, since the orchestrator's instruction is not your authorization.

By default tier 3 reviews **every** evaluation that reaches it, including
actions OpenCode's rules would silently allow. Explicit `deny` rules are
respected as-is (the hook leaves them denied). Set `"review": "prompts"` to
only review evaluations whose computed effect is already `ask` — the
lower-cost behavior.

Repeated denials escalate to you as a backstop (3 in a row or 20 total per
session, for both tier-2 and reviewer DENY decisions). Approvals and
escalations reset the consecutive count.

Tool outputs are also screened for prompt-injection patterns (`ignore
previous instructions`, `curl … | bash`, credential exfiltration); matches
get a warning prepended so the agent treats them as untrusted data.

### Two cache tiers

The cache has two tiers, and the reviewer stands behind both.

An act falls into one of three bands, and the band follows from how alike it
is to an act that was already approved:

- **The mechanical band** — the act is the same act, so it is answered
  without a model. The act is remembered by what it reaches: the command it
  runs, the page it fetches, the path it changes, the directory it opens.
  For a file, the change it writes is part of that, so two writes of the
  same thing are one act and two different writes are two.
- **The assisted band** — the act is close to one that was approved but not
  the same one, so a model is asked which candidate it is. The model only
  picks a candidate; the verdict the reviewer already gave that candidate is
  what the act runs on.
- **The reviewer** — the act is not alike enough to anyone, so the reviewer
  judges it as it always did.

**The mechanical tier** is exact. An act is remembered by what it reaches —
the command it runs, the page it fetches, the path it changes, the directory
it opens — under the context it was made in, in the session it was made in.
The same act under the same context is answered without a model call. A
command is also answered by a near match: the characters have to be alike,
**the verbs have to be the same**, and **the target has to be the same** —
so `cat .env.local` never answers for `mv .env.local .env.cache`, and
`rm -rf /tmp/x` never answers for `rm -rf /tmp/y`. A file is only ever
answered for itself, because `plan.md` and `plan2.md` are alike in their
characters and different files on disk.

**An edit is remembered by what it changes, not only by the file.** The
reviewer judges the change the agent makes, so a verdict about adding a
comment is never the verdict about rewriting the file — and an edit whose
change the host did not carry is not remembered at all. Two changes to one
file are compared by how alike they are, and that number decides the band:
the same change is the mechanical band, a close change is the assisted band,
and a different change is the reviewer's.

**An act that reaches more than one thing is never matched by any of it.**
The host sends one act with many resources — a patch across three files, a
shell chain, a copy between two machines — and the reviewer judges all of
them together. So the act is remembered by all of them, and it is never
near-matched, never offered to the model, and never answered by a verdict
that was made about one of its parts.

**The context is what the reviewer reads.** The cache remembers a verdict
under the user's newest message **and** the agent's last proposal — the two
things that decide whether the act was authorized. A proposal that changes
what the agent is about to do changes what the reviewer would decide, so the
act is judged again. A command also carries the payload it runs: the digest
of the last write to a file the command names, so a script the agent rewrote
is judged again instead of running on the verdict of the version before it.

**The semantic tier** (opt-in, `"semanticCache": true`) is a model call that
answers one question: is this act the same act as one of the ones already
approved?

- **The mechanical gate decides what may be compared.** A candidate must be
  of the same kind, in the same session, judged under the same context, and
  its place must **cover** the act's place — the same way the host's own
  wildcard reads, where `/proj/*` covers `/proj/docs/*` and not the other
  way round. An approval to open `docs/` is never handed to an act that asks
  for the whole project. Only what passes the gate is put in front of the
  model, and the model never widens that list.
- **The model never decides anything.** It cannot allow and cannot deny: it
  picks a candidate, and the verdict the reviewer already gave that candidate
  is what the act runs on. A wrong answer costs one review the reviewer
  answers on its own terms.
- **A subject that names the answer never reaches the model.** The subject is
  the path the agent chose, so it is the agent's own text — and text that
  reads as the answer format (`MATCH`, `NONE`) or as a heading of the prompt
  is text the model would read as such. Such an act goes to the reviewer.
- **Neither does the request.** The request is the user's newest message and
  the agent's last prose — and the prose can carry text the agent read
  earlier, which is text somebody else wrote. A request that names the
  answer format never reaches the model either.
- **A command is never asked.** A command's blast radius is what its
  arguments name, and two commands with the same verb can reach two different
  trees — so a command goes to the reviewer exactly as it always did.
- **A file is never asked either.** A file answers only for itself, so a
  second file in the same tree has nothing to gain here and something to
  lose: the verdict about one file would be handed to another. Only a
  directory act and a URL act are asked.
- **A path is answered only for itself.** `/docs/*` and `/docs2/*` are alike
  in their characters and different trees, so the mechanical tier does not
  near-match a path either — the directory tier is what covers the tree.
- **The call is bounded.** The prompt is capped at 8000 characters, the
  candidate list at 8, and the call at 4 seconds. A timeout, a failure, or
  an answer that names no candidate is a miss, and the act goes to the
  reviewer as if no cache existed.
- **The tier asks the model you gave it.** Set `"cachingModel"` and the tier
  asks that model; leave it out and it asks the reviewer's model. The tier
  only picks a candidate, so it does not need the reviewer's judgement — and
  a cheap fast model is the point of a cache. The reviewer stays on its own
  model, so the same act is judged the same way however the two are served.

**A refusal is remembered as a fact, not as an answer.** It is never served,
but it stops the act from being served by an allowance made for something
else. It holds **every subject of the act it was made for** — a refused chain
refuses each of its commands — and it covers the acts that are the same act,
so a refusal for `terraform destroy --force` covers
`terraform destroy -force`. It lives as long as the longest allowance, and it
slides with the act it keeps meeting, so it cannot lapse while an allowance
for the same act is still alive. When the reviewer allows the act again —
because the user's own words cleared the refusal — the refusal is forgotten.

### Shell command cache

A shell command the reviewer already cleared is not reviewed again while the
cache entry lives. That is where the tokens go: the same command run ten
times costs one review, not ten.

**Only an allowance is remembered.** A denial says "this command is
dangerous", and the reviewer's own rules say the user's own words can clear
a soft block — so a denial kept in the cache would outlive the consent that
clears it. A denial is always judged again.

**A file answers only for itself.** A file's name is its identity on disk, so
`plan.md` and `plan2.md` never share a verdict even when they sit in one
directory. A path is answered for itself too: `/docs/*` and `/docs2/*` are
alike in their characters and different trees. A directory act is matched by
the tree it opens, so an approval to open `docs/*` covers the files inside it
and nothing else.

**A URL is remembered by the page it names.** The scheme, the host, the path
and the query's values decide which page it is; a trailing slash and the order of the
query parameters do not. `https://example.com/pricing` and
`https://example.com/pricing/` are one page, so the second fetch of it costs
no review.

**The entry is scoped to the context.** A verdict is matched against the
context it was made under — the user's newest message and the agent's last
proposal — the session it was made in, and the model that made it. A command
judged under one context does not answer another.

**The lifetime grows with popularity.** A command the agent runs again and
again is a command this task keeps needing, so its entry lives longer — one
minute on the first sighting, twice that on the second, and so on, up to
30 minutes.

**A near match still checks the verbs.** `cat .env.local` and
`mv .env.local .env.cache` are alike in their characters and opposites in
what they do, so the verbs have to match too.

### Code Mode programs

OpenCode's Code Mode lets the agent write a JavaScript program that calls
several tools in one go. The plugin treats that program as **one action**:
it is reviewed once, as the program, with its source in the prompt — and the
calls it makes inherit that verdict instead of being reviewed one by one.

**The program is reviewed before it runs.** The plugin hooks
`tool.execute.before` for the `execute` tool, so the program is judged while
the agent is still writing it. A refusal stops the program and tells the
agent why, so it can write a different one.

**The calls inside it are not reviewed again.** The host names the program's
call as the source of each inner call, and the verdict is kept under that
call — so an inner call is allowed on the program's verdict, with no second
model call.

**A program the reviewer is unsure about is one question, not many.** The
plugin asks the user about the whole program — with its source shown — and
the calls inside it wait for that one answer.

**A repeated program is answered from the second time.** The same source in
the same task is the same act, and it is matched exactly: a near match on
source could hide a changed argument, and a program's arguments are its blast
radius.

### Failure handling

- Up to 3 review attempts with a 1-second delay between attempts and a 30s
  timeout per attempt (handles startup races where model connections aren't
  ready yet). Session/project context lookups time out after 3s and continue
  without that context.
- **On all failures the action is blocked, not passed on.** A reviewer that
  cannot answer has not approved anything, so the action does not run. The
  reason reaches the agent, which can try a different path.

### What the model rules do not cover

The reviewer judges by rules, and the rules are prose — so they cover what
someone thought to write down. A few things are checked without the model,
because they must not depend on the model being reachable:

- **The dangerous-pattern list** (`rm -rf /`, `sudo`, `mkfs`, `dd of=/dev/…`,
  `shutdown`, `chmod 777`) is matched against a shell command the agent typed
  **and against the commands a Code Mode program writes down**. A program that
  writes `sudo rm -rf /` meets the same list a shell call does.
- **A command assembled at run time** (`command: assemble(parts)`) cannot be
  matched against any pattern, because its value is not known until it runs.
  The reviewer judges the program instead — and a value that could become
  anything is a reason to block on its own.

## TUI status indicator

The same package ships a TUI plugin (`./tui` entrypoint, `src/tui.tsx`) that
shows what auto-mode is doing while you work. The CLI loads it automatically
from the server plugin — no separate registration needed:

- A small badge in the top-right corner of the screen (above dialogs):
  spinner + `auto-mode reviewing` while the reviewer LLM is thinking,
  spinner + `auto-mode needs your approval` when it escalates to you. The
  badge clears as soon as the permission is answered.
- `allow` / `deny` commands (command palette + keybindings) so you can
  answer an escalated permission yourself at any time. They are only enabled
  once a real permission request exists (not while the reviewer is still
  thinking).
- A block in the sidebar with the session's counters: how many decisions the
  plugin made, how many were allowed, blocked, escalated, and how they split
  over tier 1, 2 and 3. See [Stats](#stats).

For CLI-only usage against a remote server, register the package in `cli.json`
so the badge stays active locally:

```jsonc
// ~/.config/opencode/cli.json
{
  "plugins": [
    { "package": "/home/lendra/.config/opencode/plugins/opencode-auto-mode", "options": {} }
  ]
}
```

For local development, point the package field at the local checkout:

```jsonc
{
  "plugins": [
    { "package": "/path/to/opencode-auto-mode/src/tui.tsx", "options": {} }
  ]
}
```

- **`keybinds.allow` / `keybinds.deny`** — keybindings for the manual
  allow/deny commands (defaults: `ctrl+alt+a` / `ctrl+alt+d`).

## Files

| File | Purpose |
|------|---------|
| `opencode.example.jsonc` | Ready-to-copy config block: plugin registration and options |
| `src/index.ts` | Server plugin: registers `permission.evaluate` + `tool.execute.before` (Code Mode program review) + `tool.execute.after` (injection screen) hooks, fetches transcript/project context, runs two-stage LLM review with denial backstop |
| `src/tui.tsx` | TUI plugin: shows review-in-progress / needs-approval status in a top-right badge, plus manual allow/deny commands and keybindings |
| `src/tiers.ts` | Command classification: auto-allow, auto-deny, or defer to LLM review (incl. in-project fast path) |
| `src/semantic.ts` | The second cache tier: the prompt that asks the model which approved act an act is, and the answer's reader |
| `src/reviewer.ts` | Two-stage review prompts (triage + reasoning) with intent/block policy, and ALLOW/DENY/ASK parsing |
| `src/prompt.ts` | The reviewer's framing: threat model, untrusted-content rules, the user-intent consent rule, and the output contract |
| `src/automode/defaults.ts` | The rule corpus: environment, allow exceptions, soft blocks, hard blocks |
| `src/automode/sections.ts` | Section resolution from plugin options (`$defaults` inheritance, rule detail level) |
| `src/policy.ts` | The policy slots the reviewer judges against (built on the sections, overridable via options) |
| `src/transcript.ts` | The transcript builder: user messages, the agent's prose, and tool calls, each labelled by role |
| `src/probe.ts` | Heuristic prompt-injection screen for tool outputs |
| `src/state.ts` | Decision records under the OS temp dir (`/tmp/opencode-auto-mode/state.json` on Linux) — the channel that feeds the TUI badge during review |
| `src/stats.ts` | Per-session counters: tier 1/2/3 hits and the final effect (allow / deny / escalate / skipped / cached) — written per session so the TUI half can read them |
| `src/cache.ts` | The command cache: an LRU of cleared acts, matched by subject, request, session and model, with a lifetime that grows with how often the act is run, and the registry of the acts the reviewer refused |
| `src/program.ts` | Code Mode programs: the source the reviewer reads, the tools a program calls, and the verdicts kept under each program |
| `src/logger.ts` | File logger under the OS temp dir (`events.log`) — must stay outside the project to avoid triggering an infinite config reload loop |

## Stats

The plugin counts what it did, per session. The TUI shows it in the sidebar,
and the log carries every decision:

```sh
grep '"stats"' /tmp/opencode-auto-mode/events.log
```

```
stats: {"sessionID":"ses_...","tier":3,"effect":"allow","tier1":4,"tier2":0,"tier3":1,"allowed":5,"denied":0,"escalated":0,"skipped":0}
```

- **`tier1` / `tier2` / `tier3`** — which tier the decision came from. Tier 1
  is auto-allow, tier 2 is auto-deny, tier 3 is the LLM reviewer.
- **`allowed` / `denied` / `escalated`** — the final effect. Tier 3 can end in
  any of them.
- **`skipped`** — the plugin left it alone: the host's own rules already
  said deny, or `review: "prompts"` did not cover it.
- **`cached`** — answered from the cache without a model call: the same act
  again under the same request. See [Shell command cache](#shell-command-cache).
- **`semantic`** — answered from the cache by the model: the act was close
  enough to an approved one that a model said which one it was. See
  [Two cache tiers](#two-cache-tiers). It is counted apart from `cached`,
  because the two tiers cost different things — one is free, the other is a
  model call.
- **`programs`** — Code Mode programs reviewed as one action. See
  [Code Mode programs](#code-mode-programs).
- **`inherited`** — calls inside a reviewed program, allowed on the
  program's verdict.

Counters live in `/tmp/opencode-auto-mode/stats/<session>.json` and are
written in batches, so a busy session does not turn into a stream of writes.

## Logs

```sh
tail -f /tmp/opencode-auto-mode/events.log
```

## Limitations

- **Review latency on allowed actions**: by default tier 3 reviews every
  evaluation, including ones OpenCode would have allowed silently — expect a
  reviewer round-trip on those. Use `"review": "prompts"` for the
  lower-cost scope.
- **Log path**: logs and decision records are written under the OS temp dir
  (`/tmp/opencode-auto-mode/` on Linux) to avoid triggering config reload
  loops. Writing inside `.opencode/` or the project root causes the server to
  detect a file change and reload the plugin in an infinite loop.

## Development

```sh
bun install
bun run typecheck
bun test
```

To test local changes, register the checkout directly in your global config:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugins": [
    {
      // Local directory (not a file path — the server resolves <dir>/index.ts
      // and ignores package.json exports). The repo ships that entrypoint.
      "package": "/path/to/opencode-auto-mode",
      "options": { "model": { "id": "...", "providerID": "..." } }
    }
  ]
}
```

The plugin tracks the published docs at
<https://opencode.ai/v2/docs/build/plugins> and
<https://opencode.ai/v2/docs/build/plugins/cli>.