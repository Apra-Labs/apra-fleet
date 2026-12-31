// Which KB reads count as usage (use_count, last_accessed, and so kb_stats
// retrieval.hit_rate / entries_retrieved / total_uses).
//
// Only reads made by an AGENT session count. Reads the sprint engine makes for
// its own bookkeeping -- demotion and promotion candidate reads, bible/recheck
// reads, the knowledge-block priming it fetches to inject into a prompt -- do
// not: counting them would report the engine's own lookups as entries agents
// found useful.
//
// How the server tells them apart (memory-contract v1 spec 4.6, "Usage
// counting"): by caller kind, never by a caller-supplied flag on a tool. Every
// engine KB call reaches the fleet server through an engine-origin member
// session (origin=engine on the member MCP URL: the engine's memberCall and the
// `apra-fleet call` verb). The tool wrapper (src/services/tool-registry.ts) runs
// every call from such a session inside runWithoutUsageCounting, and the store
// (SqliteProvider.query / touch) skips the bump while that is in effect.
//
// Over an http KB provider the store is the KB server: HttpKbProvider sends
// count_usage=false on GET /api/kb/query and count_usage: false in the
// POST /api/kb/prime body while counting is off, and the server (reference:
// src/commands/kb-server.ts) runs that read with counting off.

import { AsyncLocalStorage } from 'node:async_hooks';

const notCounted = new AsyncLocalStorage<true>();

/** Run `fn` with KB usage counting off: reads inside it bump no use_count/last_accessed. */
export function runWithoutUsageCounting<T>(fn: () => T): T {
  return notCounted.run(true, fn);
}

/** Run `fn` with counting off when `counted` is false; otherwise just run it. */
export function runWithUsageCounting<T>(counted: boolean, fn: () => T): T {
  return counted ? fn() : runWithoutUsageCounting(fn);
}

/** False inside runWithoutUsageCounting (an engine read): the read must not be counted. */
export function usageCounted(): boolean {
  return notCounted.getStore() !== true;
}
