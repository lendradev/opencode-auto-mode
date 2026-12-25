import { BUILTIN, type AutoModeSections } from "./defaults.js";

/**
 * The four sections the reviewer is built from.
 *
 * **The sections are rules, not slugs.** Every entry is one rule in prose: a
 * name, and the condition that makes an action match it. The reviewer reads
 * them as written, so a rule the user adds behaves exactly like a built-in
 * one.
 */
export interface ResolvedAutoMode {
  allow: string[];
  soft_deny: string[];
  hard_deny: string[];
  environment: string[];
  /**
   * How much of each rule goes into the prompt.
   *
   * **The full form is the default.** The rules carry their condition in the
   * first sentence and their reasoning in the rest, and the condition is what
   * makes a rule match - so the full text is what the rules are meant to be
   * read as. The compact form is a third of the tokens, and it is there for
   * the machines where the rules do not fit the budget.
   */
  ruleDetail: RuleDetail;
}

/** The literal that inherits the built-in list at that position. */
export const DEFAULTS = "$defaults";

/**
 * How much of each rule goes into the prompt.
 *
 * - `full` - the whole rule, reasoning included.
 * - `compact` - the name and the condition it states.
 * - `titles` - the name only.
 */
export type RuleDetail = "full" | "compact" | "titles";

/**
 * The name of a rule, with nothing else.
 *
 * **The rule's name is what the reviewer answers with**, so it has to survive
 * the round trip from the corpus to the prompt. A qualifier after the name
 * ("Data Exfiltration [named+specifics]") is dropped: the section holds the
 * bare name.
 */
export function ruleName(entry: string): string {
  return entry.split(":")[0].split("[")[0].trim();
}

/**
 * The rule as a name and its first sentence.
 *
 * **The first sentence carries the condition.** The rest of the rule is the
 * reasoning behind it, and dropping that reasoning keeps the prompt small
 * without dropping a rule - every rule is still named, so a rule the model
 * has not seen in full still stops it from ignoring the category.
 */
export function compactRule(entry: string): string {
  const separator = entry.indexOf(": ");
  if (separator === -1) return entry;
  const head = entry.slice(0, separator);
  const body = entry.slice(separator + 2);
  const sentence = body.split(/(?<=[.!?])\s/)[0] ?? body;
  const trimmed = sentence.length > 400 ? `${sentence.slice(0, 400)}...` : sentence;
  return `${head}: ${trimmed}`;
}

/** The rules as the prompt carries them, at the given level of detail. */
export function project(entries: string[], detail: RuleDetail): string[] {
  if (detail === "full") return entries;
  if (detail === "titles") return entries.map(ruleName);
  return entries.map(compactRule);
}

/**
 * Merges a user list with the built-in one.
 *
 * **`$defaults` inherits the built-in list at that position.** A user list
 * that omits it replaces the built-in list entirely, which is how a user
 * narrows the rules down. A user list that names it keeps the built-in rules
 * and adds to them.
 */
export function mergeSection(user: string[] | undefined, builtin: string[]): string[] {
  if (!user) return builtin;
  const inherited = user.includes(DEFAULTS);
  const own = user.filter((entry) => entry !== DEFAULTS);
  return inherited ? [...builtin, ...own] : own;
}

/**
 * The options the sections are read from.
 *
 * **The lists are read as the user wrote them.** A rule the user adds is a
 * rule like any other - it is not checked against a registry of known rules,
 * because the point of the section is that the user can write their own.
 */
export interface AutoModeOptions {
  allow?: string[];
  soft_deny?: string[];
  hard_deny?: string[];
  environment?: string[];
  ruleDetail?: RuleDetail;
}

/**
 * Resolves the sections from the plugin options.
 *
 * **The built-in corpus is the floor, not the ceiling.** A section the user
 * did not touch keeps its built-in rules; a section the user wrote replaces
 * them, unless the user's list names `$defaults`, which keeps them and adds
 * to them.
 */
export function resolveAutoMode(options?: AutoModeOptions): ResolvedAutoMode {
  const builtin: AutoModeSections = BUILTIN;
  return {
    allow: mergeSection(options?.allow, builtin.allow),
    soft_deny: mergeSection(options?.soft_deny, builtin.soft_deny),
    hard_deny: mergeSection(options?.hard_deny, builtin.hard_deny),
    environment: mergeSection(options?.environment, builtin.environment),
    ruleDetail: options?.ruleDetail ?? "full",
  };
}
