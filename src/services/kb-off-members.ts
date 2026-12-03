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
// The marker is in-memory server state keyed on the member id, so it works for
// every provider and for local and remote members alike (the gate is the
// server's tool registration, not anything on the member), it cannot outlive
// the dispatch that set it, and a server restart clears it.

export const KB_OFF_ERROR_CODE = 'E-KB-OFF';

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
