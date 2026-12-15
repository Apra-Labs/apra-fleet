import { describe, it, expect, vi, beforeEach } from 'vitest';
import os from 'node:os';

// Fleet-wide off switch: with "provider": "none" in the code-intelligence
// config.json, a session with no per-member override gets
// E-CODE-INTEL-DISABLED from every code_* tool, code_reindex and code_status,
// readyGraphFor (kb_session_prime's graph lookup) returns null, and nothing
// spawns GitNexus: neither the analyze child (child_process.spawn) nor the
// MCP child (StdioClientTransport). The config read is intercepted, so the
// real home dir is never read.

const spawnSpy = vi.hoisted(() => vi.fn());
const transportSpy = vi.hoisted(() => vi.fn());
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, default: { ...actual, spawn: spawnSpy }, spawn: spawnSpy };
});
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({ StdioClientTransport: transportSpy }));
vi.mock('../src/tools/code-intelligence-telemetry.js', () => ({ recordUsage: vi.fn() }));
vi.mock('fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const readFile = (async (p: unknown, ...rest: unknown[]) => {
    if (typeof p === 'string' && p.replace(/\\/g, '/').endsWith('code-intelligence/config.json')) {
      return JSON.stringify({ provider: 'none' });
    }
    return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  }) as typeof actual.readFile;
  return { ...actual, default: { ...actual, readFile }, readFile };
});

import {
  handleCodeGraph, handleCodeImpact, handleCodeQuery, handleCodeContext, handleCodeMap, handleCodeFlow,
  handleCodeTests, handleCodeReindex, handleCodeStatus, readyGraphFor, resolveProviderKey,
} from '../src/tools/code-intelligence.js';

const self = { repo: os.tmpdir() };

describe('code intelligence fleet-wide provider none', () => {
  beforeEach(() => { spawnSpy.mockClear(); transportSpy.mockClear(); });

  it('resolves to none for a session without a member override', async () => {
    expect(await resolveProviderKey()).toBe('none');
  });

  it.each([
    ['code_graph', handleCodeGraph], ['code_impact', handleCodeImpact], ['code_query', handleCodeQuery],
    ['code_context', handleCodeContext], ['code_map', handleCodeMap], ['code_flow', handleCodeFlow],
    ['code_tests', handleCodeTests], ['code_reindex', handleCodeReindex], ['code_status', handleCodeStatus],
  ] as const)('%s fails E-CODE-INTEL-DISABLED with how to turn it on, and spawns nothing', async (_name, handler) => {
    await expect((handler as (i: Record<string, unknown>, s: typeof self) => Promise<unknown>)({}, self))
      .rejects.toMatchObject({ code: 'E-CODE-INTEL-DISABLED' });
    await expect((handler as (i: Record<string, unknown>, s: typeof self) => Promise<unknown>)({}, self))
      .rejects.toThrow(/gitnexus/);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(transportSpy).not.toHaveBeenCalled();
  });

  it('readyGraphFor returns null without spawning', async () => {
    expect(await readyGraphFor(self)).toBeNull();
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(transportSpy).not.toHaveBeenCalled();
  });
});
