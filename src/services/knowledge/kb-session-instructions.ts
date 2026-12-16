import { KB_USAGE_INSTRUCTIONS } from './kb-usage-instructions.generated.js';

/**
 * MCP server `instructions` for one session: `base` (if any), then the KB usage
 * rules for a full-scope session only. A full-scope session is the operator's
 * own interactive or orchestrator session, in any client. A member session --
 * which is how every session fleet dispatches with execute_prompt connects,
 * sprint roles included (a member JWT or ?member=) -- gets no KB rules: its
 * prompt carries its own KB procedure.
 */
export function sessionInstructions(opts: { memberSession: boolean; base?: string }): string | undefined {
  const parts = [opts.base, opts.memberSession ? undefined : KB_USAGE_INSTRUCTIONS].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}
