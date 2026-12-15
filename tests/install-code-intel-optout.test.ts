import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import { runInstall, _setSeaOverride, _setManifestOverride } from '../src/cli/install.js';

vi.mock('node:os', () => ({
  default: {
    homedir: vi.fn(() => '/mock/home'),
    platform: vi.fn(() => 'linux'),
  }
}));
vi.mock('node:fs');
vi.mock('node:child_process');

// install keeps a code-intelligence provider the user already chose (the
// "none" off switch above all), keeps the file's other keys, and prints one
// line naming GitNexus and the off switch. fs is faked: `ciConfig` is what
// ~/.apra-fleet/data/code-intelligence/config.json holds (undefined = absent).

let ciConfig: string | undefined;
const isCiConfig = (p: unknown) => String(p).replace(/\\/g, '/').endsWith('code-intelligence/config.json');

function makeFsMock() {
  vi.mocked(fs.existsSync).mockImplementation((p: any) => {
    const ps = p.toString();
    return ps.includes('version.json') || ps.includes('hooks-config.json');
  });
  vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
    const ps = p.toString();
    if (isCiConfig(ps)) {
      if (ciConfig === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return ciConfig;
    }
    if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.0' });
    if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
    return '';
  });
  vi.mocked(fs.readdirSync).mockReturnValue([] as any);
  vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
  vi.mocked(fs.chmodSync).mockImplementation(() => {});
  vi.mocked(fs.copyFileSync).mockImplementation(() => {});
  vi.mocked(fs.writeFileSync).mockImplementation(() => {});
}

function writtenCiConfig(): Record<string, unknown> {
  const calls = vi.mocked(fs.writeFileSync).mock.calls.filter(([p]) => isCiConfig(p));
  expect(calls).toHaveLength(1);
  return JSON.parse(String(calls[0][1]));
}

describe('install: code intelligence provider config and GitNexus notice', () => {
  let lines: string[];
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue('/mock/home');
    makeFsMock();
    _setSeaOverride(false);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    lines = [];
    const grab = (...a: unknown[]) => { lines.push(a.join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(grab);
    vi.spyOn(console, 'warn').mockImplementation(grab);
    vi.spyOn(console, 'error').mockImplementation(grab);
  });
  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
  });

  it('no config: writes gitnexus and prints the GitNexus line with the off switch', async () => {
    ciConfig = undefined;
    await runInstall([]);
    expect(writtenCiConfig()).toEqual({ provider: 'gitnexus' });
    const notice = lines.find((l) => l.includes('Code intelligence uses GitNexus'));
    expect(notice).toBeDefined();
    expect(notice).toContain('a third-party tool under the PolyForm Noncommercial License 1.0.0 (https://github.com/abhigyanpatwari/GitNexus/blob/main/LICENSE)');
    expect(notice).toContain('fetched with npx on first use');
    expect(notice).toContain('To turn it off: set "provider": "none" in');
    expect(notice!.replace(/\\/g, '/')).toContain('/mock/home/.apra-fleet/data/code-intelligence/config.json');
    expect(notice).toMatch(/^[\x20-\x7e]*$/);
  });

  it('provider none: kept with its other keys, and install says code intelligence is off', async () => {
    ciConfig = JSON.stringify({ provider: 'none', autoReindex: { enabled: false } });
    await runInstall([]);
    expect(writtenCiConfig()).toEqual({ provider: 'none', autoReindex: { enabled: false } });
    expect(lines.some((l) => l.includes('Code intelligence uses GitNexus'))).toBe(false);
    expect(lines.find((l) => l.includes('Code intelligence is off'))).toContain('To turn it on: set "provider": "gitnexus"');
  });

  it('unknown provider value: replaced by gitnexus, other keys kept', async () => {
    ciConfig = JSON.stringify({ provider: 'bogus', autoReindex: { cooldownMs: 5 } });
    await runInstall([]);
    expect(writtenCiConfig()).toEqual({ provider: 'gitnexus', autoReindex: { cooldownMs: 5 } });
  });

  it('provider codebase-memory: kept', async () => {
    ciConfig = JSON.stringify({ provider: 'codebase-memory' });
    await runInstall([]);
    expect(writtenCiConfig()).toEqual({ provider: 'codebase-memory' });
    expect(lines.some((l) => l.includes('Code intelligence uses GitNexus'))).toBe(false);
  });

  it.each([
    ['a JSON syntax error', '{"provider": "none",}'],
    ['a JSON array', '["none"]'],
  ])('config with %s: left unchanged, loud warning naming the file and the fix, no [OK]', async (_what, body) => {
    ciConfig = body;
    await runInstall([]);
    expect(vi.mocked(fs.writeFileSync).mock.calls.filter(([p]) => isCiConfig(p))).toHaveLength(0);
    const warn = lines.find((l) => l.includes('is not valid JSON'));
    expect(warn).toBeDefined();
    expect(warn).toContain('[!]');
    expect(warn!.replace(/\\/g, '/')).toContain('/mock/home/.apra-fleet/data/code-intelligence/config.json');
    expect(warn).toContain('left unchanged');
    expect(warn).toContain('{"provider": "none"}');
    expect(lines.some((l) => l.includes('Code intelligence provider config'))).toBe(false);
    expect(lines.some((l) => l.includes('Code intelligence uses GitNexus'))).toBe(false);
  });
});
