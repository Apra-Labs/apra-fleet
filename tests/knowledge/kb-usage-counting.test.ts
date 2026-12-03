import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// KB usage telemetry counts agent-session reads only (memory-contract v1 spec
// 4.6, "Usage counting"). An engine read -- every call from an engine-origin
// member session, such as the engine's demotion-candidate kb_query or its
// knowledge-block priming -- bumps no use_count / last_accessed, so kb_stats
// retrieval.hit_rate / entries_retrieved / total_uses exclude it.
//
// Two layers: the store (SqliteProvider.query / touch / stats, under
// runWithoutUsageCounting) and the tool wrapper (registerAllTools runs a call
// from an engine-origin session with counting off, and any other session's
// call with counting on). The http KB server path is in
// kb-usage-counting-http.test.ts.

const seen = vi.hoisted(() => ({ counted: [] as boolean[] }));

vi.mock('../../src/tools/kb-query.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/tools/kb-query.js')>();
  const { usageCounted } = await import('../../src/services/knowledge/kb-usage-counting.js');
  return {
    ...actual,
    kbQuery: vi.fn(async () => {
      seen.counted.push(usageCounted());
      return '{"l1_results":[]}';
    }),
  };
});

import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import { runWithoutUsageCounting, runWithUsageCounting, usageCounted } from '../../src/services/knowledge/kb-usage-counting.js';
import { registerAllTools } from '../../src/services/tool-registry.js';
import { memberToolScope, FULL_TOOL_SCOPE, type ToolScope } from '../../src/services/tool-scope.js';
import type { KBEntryInput } from '../../src/services/knowledge/types.js';

function makeInput(overrides: Partial<KBEntryInput> = {}): KBEntryInput {
  return {
    type: 'knowledge',
    title: 'Widget cache keys by tenant',
    summary: 'The widget cache is keyed by tenant id.',
    content: 'The widget cache keys every entry by tenant id so tenants never share a row.',
    source_files: ['src/widget.ts'],
    symbols: ['widgetCache'],
    tags: [],
    content_hash: '',
    content_hash_type: 'sha256',
    flagged_for_review: false,
    author: 'test-agent',
    source: 'doer',
    confidence: 'INFERRED',
    ...overrides,
  };
}

let provider: SqliteProvider;

beforeEach(async () => {
  provider = new SqliteProvider(':memory:');
  await provider.init();
});

afterEach(() => {
  provider.close();
});

async function usage(id: string): Promise<{ use_count: number; last_accessed: string | undefined }> {
  const e = (await provider.list({})).find(x => x.id === id)!;
  return { use_count: e.use_count, last_accessed: e.last_accessed ?? undefined };
}

describe('usage counting context', () => {
  it('counts by default, not inside runWithoutUsageCounting, and restores afterwards', async () => {
    expect(usageCounted()).toBe(true);
    await runWithoutUsageCounting(async () => {
      await Promise.resolve();
      expect(usageCounted()).toBe(false);
    });
    expect(usageCounted()).toBe(true);
    expect(runWithUsageCounting(true, () => usageCounted())).toBe(true);
    expect(runWithUsageCounting(false, () => usageCounted())).toBe(false);
  });
});

describe('SqliteProvider: engine reads are not counted', () => {
  it('an engine kb_query-style read (FTS, ids, touch) bumps no use_count or last_accessed', async () => {
    const { id } = await provider.capture(makeInput());
    await runWithoutUsageCounting(async () => {
      expect((await provider.query({ query: 'widget tenant' })).results.map(r => r.id)).toContain(id);
      expect((await provider.query({ ids: [id] })).results.map(r => r.id)).toEqual([id]);
      expect(await provider.touch([id])).toBe(0);
    });
    expect(await usage(id)).toEqual({ use_count: 0, last_accessed: undefined });
  });

  it('an agent read still bumps use_count and stamps last_accessed', async () => {
    const { id } = await provider.capture(makeInput());
    await provider.query({ query: 'widget tenant' });
    await provider.query({ ids: [id] });
    expect(await provider.touch([id])).toBe(1);
    const u = await usage(id);
    expect(u.use_count).toBe(3);
    expect(u.last_accessed).toBeTruthy();
  });

  it('kb_stats retrieval (hit_rate, entries_retrieved, total_uses) excludes engine reads', async () => {
    const a = await provider.capture(makeInput());
    const b = await provider.capture(makeInput({
      title: 'Gadget queue drains on shutdown', summary: 'The gadget queue drains before exit.',
      content: 'The gadget queue drains every pending job before the process exits.', source_files: ['src/gadget.ts'], symbols: ['gadgetQueue'],
    }));
    // The engine reads both (candidate read); an agent reads only the gadget entry.
    await runWithoutUsageCounting(() => provider.query({ ids: [a.id, b.id] }));
    await provider.query({ ids: [b.id] });
    const stats = await provider.stats();
    expect(stats.retrieval).toEqual({ entries_retrieved: 1, total_uses: 1, hit_rate: 0.5 });
  });
});

/** Register every tool for `scope` on a fake server and return the wrapped kb_query handler. */
async function kbQueryHandlerFor(scope: ToolScope): Promise<(input: unknown, extra?: unknown) => Promise<unknown>> {
  const handlers = new Map<string, (input: unknown, extra?: unknown) => Promise<unknown>>();
  const fake = {
    tool: (name: string, ...rest: unknown[]) => { handlers.set(name, rest[rest.length - 1] as never); return {}; },
    registerTool: (name: string, _config: unknown, handler: unknown) => { handlers.set(name, handler as never); return {}; },
    server: { setNotificationHandler: () => {}, getClientCapabilities: () => ({}) },
  };
  await registerAllTools(fake as never, scope);
  const h = handlers.get('kb_query');
  expect(h, 'kb_query registered').toBeDefined();
  return h!;
}

describe('tool wrapper: counting follows the caller kind', () => {
  beforeEach(() => { seen.counted.length = 0; });

  it('an engine-origin member session (the engine memberCall) runs kb_query with counting off', async () => {
    const h = await kbQueryHandlerFor(memberToolScope('member-1', false, true));
    await h({ query: 'demotion candidates' });
    expect(seen.counted).toEqual([false]);
  });

  it('an agent member session and a FULL session run kb_query with counting on', async () => {
    await (await kbQueryHandlerFor(memberToolScope('member-1', false))).call(null, { query: 'anything' });
    await (await kbQueryHandlerFor(FULL_TOOL_SCOPE)).call(null, { query: 'anything' });
    expect(seen.counted).toEqual([true, true]);
  });

  it('the kb_maintainer grant (also engine-origin) runs with counting off', async () => {
    const h = await kbQueryHandlerFor(memberToolScope('member-1', false, true, true));
    await h({ query: 'promotion candidates' });
    expect(seen.counted).toEqual([false]);
  });
});
