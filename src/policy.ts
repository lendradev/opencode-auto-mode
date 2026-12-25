import { resolveAutoMode, type AutoModeOptions, type ResolvedAutoMode, type RuleDetail } from "./automode/sections.js";

/**
 * The policy the reviewer judges against.
 *
 * **The rules are the sections.** `trusted` is the environment - what the
 * session may reach. `blocks` is the soft block section - the destructive acts
 * a user's own words can clear. `hardBlocks` is the hard block section - the
 * security boundaries they cannot.
 */
export interface ReviewPolicy {
  trusted: string[];
  blocks: string[];
  hardBlocks: string[];
  exceptions: string[];
  /**
   * How much of each rule goes into the prompt.
   *
   * **It rides with the policy** because the prompt is built from the policy,
   * and a rule dropped from the prompt is a rule the reviewer cannot apply.
   */
  ruleDetail: RuleDetail;
}

/**
 * The options the policy is read from.
 *
 * **The user's own lists replace the built-in ones.** `trusted`, `blocks` and
 * `exceptions` keep their old meaning: a list the user writes replaces the
 * built-in list at that slot, and a list the user does not write keeps it.
 */
export interface PolicyOptions extends AutoModeOptions {
  trusted?: string[];
  blocks?: string[];
  exceptions?: string[];
}

/**
 * The built-in policy.
 *
 * **The sections are the source.** The corpus in `src/automode/defaults.ts` is
 * the rule set the reviewer reads; this function only folds the user's own
 * overrides on top of it.
 */
export function defaultPolicy(options?: PolicyOptions): ReviewPolicy {
  const autoMode: ResolvedAutoMode = resolveAutoMode(options);
  return {
    trusted: options?.trusted?.length ? options.trusted : autoMode.environment,
    blocks: options?.blocks?.length ? options.blocks : autoMode.soft_deny,
    hardBlocks: autoMode.hard_deny,
    exceptions: options?.exceptions?.length ? options.exceptions : autoMode.allow,
    ruleDetail: autoMode.ruleDetail,
  };
}
