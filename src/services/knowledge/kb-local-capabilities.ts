import { KB_REQUIRED_ROUTES, KB_OPTIONAL_ROUTES } from './http-provider.js';
import { kbReportedEmbeddingState } from './kb-providers.js';

/**
 * The capabilities a local SQLite KB implements, in the shape of the
 * GET /api/kb/capabilities body (memory-contract/v1 spec section 2.9.1):
 * every contract route (demote and withdraw included), no per-branch truth,
 * and the optional kb_query filters the local query honours (the cited
 * filter: files, symbols).
 *
 * One answer for both: the sample kb-server (src/commands/kb-server.ts, which
 * always serves a local SQLite KB) answers GET /api/kb/capabilities with
 * localKbCapabilities, and kb_capabilities returns the same for a SQLite
 * project KB, so the two can never drift. routes is derived from
 * KB_REQUIRED_ROUTES + KB_OPTIONAL_ROUTES (the contract route list), so a
 * route added there is served here too.
 */
export const KB_LOCAL_CAPABILITIES = Object.freeze({
  contract: 'v1',
  routes: Object.freeze([...KB_REQUIRED_ROUTES, ...KB_OPTIONAL_ROUTES]),
  branch_aware: false,
  // The optional kb_query filters the local query honours (the cited filter).
  query_filters: Object.freeze(['files', 'symbols']),
  // With embedding on, the sqlite provider ranks with hybrid (keyword +
  // embedding) recall; localKbSemantic decides it per call. Whether the model
  // is ready right now is reported by fleet_status, not here.
  semantic: true,
});

/**
 * The one decision for `semantic` on a local SQLite KB: true while the
 * provider has an embedder attached (a server process, APRA_FLEET_KB_EMBED not
 * off) and embedding is not disabled (embedding.model none). Read per call, so
 * a config change shows at once. Never loads a model.
 */
export function localKbSemantic(provider: { embedderAttached: boolean }): boolean {
  return provider.embedderAttached && kbReportedEmbeddingState().state !== 'disabled';
}

/** KB_LOCAL_CAPABILITIES with `semantic` from localKbSemantic. */
export function localKbCapabilities(
  provider: { embedderAttached: boolean },
): Omit<typeof KB_LOCAL_CAPABILITIES, 'semantic'> & { semantic: boolean } {
  return localKbSemantic(provider) ? KB_LOCAL_CAPABILITIES : { ...KB_LOCAL_CAPABILITIES, semantic: false };
}
