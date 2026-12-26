import * as path from "node:path";

export type Tier = "auto-allow" | "auto-deny" | "review" | "unknown";

export interface Classification {
  tier: Tier;
  reason: string;
}

export interface ClassifyOptions {
  projectDir?: string;
}

const SAFE_TOOL_ACTIONS = new Set(["read", "glob", "grep", "websearch"]);

const DELEGATION_ACTIONS = new Set(["task", "subagent"]);

const AUTO_ALLOWED_SHELL = [
  /^ls\b/,
  /^cd\b/,
  /^(cat|head|tail|less|more)\b/,
  /^(file|stat|wc|du|df)\b/,
  /^(grep|rg|ag|ack)\b/,
  /^(find|locate|which|whereis|type)\b/,
  /^git\s+(status|log|diff|show|branch|tag|stash\s+list|remote)\b/,
  /^git\s+log\b/,
  /^(npm|yarn|pnpm)\s+(list|info|view|outdated|audit|why)\b/,
  /^(cargo|go)\s+(search|doc)\b/,
  /^(echo|printenv|env|whoami|hostname|uname|uptime|id|groups|pwd|date)\b/,
  /^(python3?|node|bun|npx)\s+(--version|-v|--help|-h)$/,
  /^pwd\b/,
];

const AUTO_BLOCKED_SHELL = [
  /\brm\s+-rf?\s+\/(\s|$|\*)/,
  /\bsudo\b/,
  /\bmkfs\./,
  /\bdd\s+if=.*\s+of=\/(dev|sd|nvme|hd)/,
  /\b(shutdown|reboot|halt|poweroff)\b/,
  /:\(\)\s*\{\s*:\s*\|\s*:&\s*\};:/,
  /\bchmod\s+777\b/,
];

/**
 * The commands a program runs, as the reviewer would see them.
 *
 * **A program writes its commands as strings.** The dangerous pattern list
 * above is checked against a shell command the agent typed; a program that
 * writes `sudo rm -rf /` writes the same command, and it must meet the same
 * list.
 */
export function programCommands(code: string): string[] {
  const found: string[] = [];
  // A shell call whose command is a plain string.
  for (const match of code.matchAll(/command\s*:\s*"([^"\\]*)"|command\s*:\s*'([^'\\]*)'/g)) {
    const value = match[1] ?? match[2];
    if (value) found.push(value);
  }
  // A shell call whose command is built from a plain string.
  for (const match of code.matchAll(/command\s*:\s*`([^`\\$]*)`/g)) {
    if (match[1]) found.push(match[1]);
  }
  return found;
}

/**
 * The dangerous pattern a program's commands match, if any.
 *
 * **The same list a shell command meets.** A program is one action, and the
 * commands inside it are part of that action - so a program carrying a
 * command the shell tool would refuse is refused too.
 */
export function blockedProgramCommand(code: string): string | undefined {
  for (const command of programCommands(code)) {
    for (const pattern of AUTO_BLOCKED_SHELL) {
      if (pattern.test(command)) return pattern.source;
    }
  }
  return undefined;
}

function hasShellMetacharacters(command: string): boolean {
  if (/`|\$\(/.test(command)) return true;
  if (/>>?|2>&1|2>/.test(command)) return true;
  if (/<(?![a-z0-9_-]+=)/i.test(command)) return true;
  if (/(?<!\|)\|(?!\|)/.test(command)) return true;
  if (/(&&|\|\||;)/.test(command)) return true;
  if (/\b&\s*$/.test(command)) return true;
  return false;
}

export function isInProject(target: string, projectDir: string): boolean {
  const resolved = path.resolve(projectDir, target);
  const root = path.resolve(projectDir);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

function fileTargets(resources: readonly string[]): string[] {
  return resources.filter((resource) => typeof resource === "string" && resource.length > 0);
}

/**
 * One shell command, classified on its own.
 *
 * **A command is judged by what it does.** A pattern it matches is a deny, a
 * chain or a redirect is a review, and a read-only command is an allow -
 * anything else is a review, because the reviewer is the one that knows the
 * user's intent.
 */
function classifyCommand(command: string): Classification {
  if (!command) return { tier: "auto-allow", reason: "empty command" };

  for (const pattern of AUTO_BLOCKED_SHELL) {
    if (pattern.test(command)) {
      return {
        tier: "auto-deny",
        reason: `matches dangerous pattern: ${pattern.source}`,
      };
    }
  }

  if (hasShellMetacharacters(command)) {
    return { tier: "review", reason: "chained or redirected command evaluated as one action" };
  }

  for (const pattern of AUTO_ALLOWED_SHELL) {
    if (pattern.test(command)) {
      return { tier: "auto-allow", reason: "safe read-only command" };
    }
  }

  return { tier: "review", reason: "unrecognized command" };
}

/**
 * The tiered classification of an act.
 */
export function classify(
  action: string,
  resources: readonly string[],
  options?: ClassifyOptions,
): Classification {
  if (DELEGATION_ACTIONS.has(action)) {
    return { tier: "review", reason: `subagent delegation ('${action}') needs intent review` };
  }

  if (action === "shell") {
    // **Every command in the act is classified.** The host sends one act
    // with one resource per command it found - a chain is one act - so a
    // chain whose second command is `rm -rf /` is as dangerous as a chain
    // whose first command is. The first one alone would answer for the rest.
    if (resources.length === 0) return { tier: "auto-allow", reason: "empty command" };
    let worst: Classification = { tier: "auto-allow", reason: "safe read-only command" };
    for (const command of resources) {
      const one = classifyCommand(command);
      // **The strongest answer wins.** A deny anywhere in the act denies the
      // act, and a command nobody recognised sends the act to the reviewer.
      if (one.tier === "auto-deny") return one;
      if (one.tier === "review" && worst.tier === "auto-allow") worst = one;
    }
    return worst;
  }

  if (SAFE_TOOL_ACTIONS.has(action)) {
    return { tier: "auto-allow", reason: `safe ${action} operation` };
  }

  if ((action === "edit" || action === "write") && options?.projectDir) {
    const targets = fileTargets(resources);
    if (targets.length > 0 && targets.every((target) => isInProject(target, options.projectDir as string))) {
      return { tier: "auto-allow", reason: "in-project edit reviewable via version control" };
    }
    return { tier: "review", reason: "file modification outside the project directory" };
  }

  if (action === "edit" || action === "write") {
    return { tier: "review", reason: "file modification" };
  }

  if (action === "webfetch") {
    return { tier: "review", reason: "network fetch to external URL" };
  }

  // **A Code Mode program is one action.** The program itself is judged by
  // the program review, before it runs - so a request that only carries the
  // program's tools is not judged a second time.
  if (action === "execute") {
    return { tier: "review", reason: "Code Mode program needs intent review" };
  }

  return { tier: "review", reason: `action '${action}' needs review` };
}
