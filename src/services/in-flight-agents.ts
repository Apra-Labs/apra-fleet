// In-flight agent dispatches tracked across prompt executions.
// Shared between execute_prompt, stop_prompt, and tools checking agent busy state.

/** Also remembers whose dispatch ended, for what this server may say of an idle member. */
class InFlight extends Set<string> {
  readonly ended = new Set<string>();

  override delete(id: string): boolean {
    const had = super.delete(id);
    if (had) this.ended.add(id);
    return had;
  }
}

export const inFlightAgents = new InFlight();
