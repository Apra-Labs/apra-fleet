// Per-member KB-off marker for a sprint launched with the knowledge bank off.
//
// An execute_prompt dispatched with kb_off: true marks its member KB-off for
// exactly the lifetime of that dispatch (set when the call starts, released in
// a finally when it ends, however it ends). While the marker is set:
//   - a MEMBER session opened for that member (the per-folder ?member= entry an
//     agent session connects through) registers no kb_* tool, so it lists none
//     (src/services/tool-registry.ts scopeGatedServer);
//   - a kb_* call that still arrives from a member session of that member (one
//     opened before the marker was set, e.g. a long-lived channel session) is
//     refused with E-KB-OFF naming the KB-off sprint (wrapTool).
// Engine-origin member sessions (origin=engine) are not affected: the engine
// itself skips every KB call in a KB-off sprint, and its own member calls for
// another sprint must not be refused.
//
// The marker is in-memory state of THIS server, keyed on the member id: it
// gates only sessions this server answers, i.e. LOCAL members. It cannot
// outlive the dispatch that set it, and a server restart clears it. A remote
// member's session connects to the member's own server, which never sees the
// marker; there the dispatch itself carries the gate: a provider with a
// per-dispatch tool deny flag (Claude --disallowedTools) is handed
// kbOffDeniedToolNames(). A provider without one is logged here, and the
// sprint engine warns on any kb_* call the dispatch's session_stats delta shows.

import { registeredKbToolNames } from './kb-tool-profile.js';
import { MEMBER_MCP_SERVER_NAME } from './member-config-io.js';

export const KB_OFF_ERROR_CODE = 'E-KB-OFF';

/** Every kb_* tool as the dispatched session names it, under the apra-fleet
 *  server name. The retired apra-fleet-member name is not listed: fleet no
 *  longer registers it (compose prunes it), and each extra name lengthens a
 *  command that must fit cmd.exe's 8191-character line. */
export function kbOffDeniedToolNames(): string[] {
  return registeredKbToolNames().map(tool => `mcp__${MEMBER_MCP_SERVER_NAME}__${tool}`);
}

export interface MemberKbOffState {
  /** The sprint identity the KB-off dispatch carried (execute_prompt sprint_id), if any. */
  sprintId?: string;
}

const active = new Map<string, Map<symbol, MemberKbOffState>>();

/**
 * Mark `memberId` KB-off until the returned release function is called.
 * Several overlapping holds are counted: the member stays KB-off until every
 * hold is released. The release is idempotent.
 */
export function beginMemberKbOff(memberId: string, sprintId?: string): () => void {
  const token = Symbol('kb-off');
  let holds = active.get(memberId);
  if (!holds) {
    holds = new Map();
    active.set(memberId, holds);
  }
  holds.set(token, sprintId ? { sprintId } : {});
  return () => {
    const current = active.get(memberId);
    if (!current) return;
    current.delete(token);
    if (current.size === 0) active.delete(memberId);
  };
}

/** The member's KB-off state, or undefined when no KB-off dispatch is running on it. */
export function memberKbOffState(memberId: string | undefined): MemberKbOffState | undefined {
  if (memberId === undefined) return undefined;
  const holds = active.get(memberId);
  if (!holds || holds.size === 0) return undefined;
  for (const state of holds.values()) if (state.sprintId) return state;
  return holds.values().next().value;
}

/** True for a kb_* tool name. */
export function isKbToolName(name: string): boolean {
  return name.startsWith('kb_');
}

/** The refusal text for a kb_* call from a member session during a KB-off dispatch. */
export function kbOffRefusalText(toolName: string, state: MemberKbOffState): string {
  const sprint = state.sprintId ? ` (sprint ${state.sprintId})` : '';
  return `${KB_OFF_ERROR_CODE}: ${toolName} refused -- the knowledge bank is OFF for the sprint running on this member${sprint}, `
    + 'which was launched with kb=off. kb_* tools are not served to its member sessions; continue without the knowledge bank.';
}

/** Test-only: drop every hold. */
export function __clearAllMemberKbOff(): void {
  active.clear();
}
