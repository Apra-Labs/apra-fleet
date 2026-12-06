/**
 * What this process is, for KB embedding: decided once at its entry point,
 * never inferred from the environment.
 *
 * - 'server': a long-lived fleet server (`apra-fleet run`, stdio or http) or
 *   KB server (`apra-fleet kb-server`). Only a server attaches the embedder
 *   to its KB providers, so only a server loads or downloads a model, starts
 *   the embed worker or claims a vector index rebuild.
 * - 'cli' (the default): every short-lived process -- `apra-fleet kb import`
 *   (the post-merge git hook), `kb invalidate`, `kb directives`, any other CLI
 *   verb. Its KB providers are keyword-only and never start background
 *   embedding; whatever they write is queued (kb_embed_pending) and embedded
 *   by the next server that opens the KB.
 *
 * The default is the safe one: a new entry point that forgets to declare a
 * role stays keyword-only instead of spawning a model load it would kill on
 * exit. Explicit diagnostics (`kb embed-check`, `kb model import`) drive the
 * embedder or model store directly and do not go through this gate.
 */
export type KbProcessRole = 'server' | 'cli';

let role: KbProcessRole = 'cli';

/** Set by an entry point before it opens any KB provider. */
export function setKbProcessRole(next: KbProcessRole): void {
  role = next;
}

export function kbProcessRole(): KbProcessRole {
  return role;
}
