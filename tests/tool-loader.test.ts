import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// One tool module that fails to load takes away only its own tools. Every
// module registerAllTools loads is failed in turn through the real loader.

const state = vi.hoisted(() => ({ fail: null as number | null, loads: [] as string[], agents: null as unknown[] | null }));

vi.mock('../src/services/tool-loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/tool-loader.js')>();
  return {
    ...actual,
    createToolLoader: () => {
      const real = actual.createToolLoader();
      return {
        has: real.has,
        load: (tool: string, importModule: () => Promise<object>, opts?: object) => {
          const i = state.loads.push(tool) - 1;
          return real.load(tool, i === state.fail ? () => Promise.reject(new Error('boom')) : importModule, opts);
        },
      };
    },
  };
});
vi.mock('../src/services/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/registry.js')>();
  return { ...actual, getAllAgents: () => (state.agents ?? actual.getAllAgents()) as never };
});

import { registerAllTools } from '../src/services/tool-registry.js';
import { INSTALL_ID_PATH } from '../src/services/cloud-joined.js';

async function register(fail: number | null): Promise<{ tools: string[]; loads: string[] }> {
  state.fail = fail;
  state.loads = [];
  const tools: string[] = [];
  const add = (name: string) => { tools.push(name); };
  await registerAllTools({ tool: add, registerTool: add, server: {} } as never);
  return { tools, loads: state.loads };
}

const matches = (pattern: string, tool: string) => (pattern.endsWith('*') ? tool.startsWith(pattern.slice(0, -1)) : tool === pattern);

let err: ReturnType<typeof vi.spyOn>;
const lines = () => err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('failed to load'));
// The first registration imports every tool module; slow on a loaded machine.
beforeAll(async () => { await register(null); }, 60_000);
beforeEach(() => { err = vi.spyOn(console, 'error').mockImplementation(() => {}); state.agents = null; });
afterEach(() => { err.mockRestore(); fs.rmSync(INSTALL_ID_PATH, { force: true }); });

describe('registerAllTools with a tool module that fails to load', () => {
  it('cloud_control: silent without the cloud, one line with a cloud member or on a joined device', async () => {
    const i = (await register(null)).loads.indexOf('cloud_control');
    expect(i).toBeGreaterThan(-1);
    expect((await register(i)).tools).not.toContain('cloud_control');
    expect(lines()).toEqual([]);

    state.agents = [{ id: 'm', friendlyName: 'm', cloud: { provider: 'aws' } }];
    await register(i);
    await register(i);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('tool cloud_control is not available');
  });

  it('skips exactly the tools of that module, and names a non-cloud one in one line', async () => {
    const all = await register(null);
    expect(all.tools.length).toBeGreaterThan(50);
    expect(new Set(all.tools).size).toBe(all.tools.length);
    for (const [i, pattern] of all.loads.entries()) {
      if (pattern === 'cloud_control') continue;
      err.mockClear();
      const { tools } = await register(i);
      const expected = all.tools.filter((t) => !matches(pattern, t));
      expect(expected.length, pattern).toBeLessThan(all.tools.length);
      expect(tools, pattern).toEqual(expected);
      const first = all.loads.indexOf(pattern) === i;
      expect(lines(), pattern).toHaveLength(first ? 1 : 0);
      if (first) expect(lines()[0]).toMatch(/^\[fleet:error\] tools tool .* is not available: its module failed to load \(boom\)/);
    }
  }, 60_000);

  it('logs cloud_control on a joined device', async () => {
    vi.resetModules();
    const { createToolLoader } = await vi.importActual<typeof import('../src/services/tool-loader.js')>('../src/services/tool-loader.js');
    const { deviceUsesCloud } = await import('../src/services/cloud-joined.js');
    fs.mkdirSync(path.dirname(INSTALL_ID_PATH), { recursive: true });
    fs.writeFileSync(INSTALL_ID_PATH, 'install-1');
    const loader = createToolLoader();
    await loader.load('joined_probe', () => Promise.reject(new Error('boom')), { cloudOnly: deviceUsesCloud });
    expect(loader.has('joined_probe')).toBe(false);
    expect(lines()).toHaveLength(1);
  });
});

it('tool descriptions are ASCII only', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/services/tool-registry.ts'), 'utf8');
  expect(src.split('\n').filter((l) => /[^\x00-\x7f]/.test(l))).toEqual([]);
});
