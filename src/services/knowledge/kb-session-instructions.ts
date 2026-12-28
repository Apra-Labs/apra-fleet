import { KB_USAGE_INSTRUCTIONS } from './kb-usage-instructions.generated.js';

/**
 * MCP server `instructions` for one session: `base` (if any), then the KB usage
 * rules, but only for a full-scope session where they are wanted (kbUsageRulesWanted: a KB config, not turned off).
 *
 * A full-scope session is the operator's own interactive or orchestrator
 * session, in any client. A member session -- which is how every session fleet
 * dispatches with execute_prompt connects, sprint roles included (a member JWT
 * or ?member=) -- gets no KB rules: its prompt carries its own KB procedure.
 * Without a KB config the rules would only make each code task call kb_query
 * and create a local KB database in a repository that never asked for one.
 */
export function sessionInstructions(opts: { memberSession: boolean; rulesWanted: boolean; base?: string }): string | undefined {
  const rules = !opts.memberSession && opts.rulesWanted ? KB_USAGE_INSTRUCTIONS : undefined;
  const parts = [opts.base, rules].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}
