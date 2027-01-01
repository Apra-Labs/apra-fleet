import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  extractTeardownSection, parseTeardownSection, teardownProblem, selectTeardown,
  // @ts-expect-error -- plain .mjs engine module, no type declarations
} from '../packages/apra-fleet-se/fleet-sprint/teardown.mjs';

// The check the fleet-sprint engine runs at sprint start (the source of the
// teardown_not_runnable warning), run on the real deploy.md, plus a run of the
// real script the Teardown section calls.

const repoRoot = path.resolve(__dirname, '..');
const md = fs.readFileSync(path.join(repoRoot, 'deploy.md'), 'utf8');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('deploy.md Teardown, read by the engine parser', () => {
  it('has exactly one level-2 Teardown heading', () => {
    expect(md.match(/^## Teardown[ \t]*$/gm)?.length).toBe(1);
    // no other heading reads as a Teardown near-miss
    expect((md.match(/^#{1,6}[ \t]+.*teardown.*$/gim) ?? []).filter((h) => h !== '## Teardown')).toEqual([]);
  });

  it('reports no problem and selects commands for POSIX and PowerShell, with a Check line', () => {
    const section = extractTeardownSection(md);
    expect(teardownProblem(section)).toBeNull();
    const parsed = parseTeardownSection(section);
    expect(parsed.issues).toEqual([]);
    for (const kind of ['posix', 'powershell']) {
      const sel = selectTeardown(parsed, kind);
      expect(sel.runnable).toBe(true);
      expect(sel.commands.length).toBeGreaterThan(0);
      expect(sel.check?.command).toBeTruthy();
      expect(sel.check?.expect).toBeTruthy();
    }
  });

  it('the Check text is what teardown --recorded prints with nothing recorded, run twice', () => {
    const parsed = parseTeardownSection(extractTeardownSection(md));
    const sel = selectTeardown(parsed, 'posix');
    expect(sel.commands).toEqual([sel.check.command]);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmd-td-home-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dmd-td-cwd-'));
    dirs.push(home, cwd);
    const script = path.join(repoRoot, 'scripts', 'sandbox-deploy.mjs');
    expect(sel.command ?? sel.check.command).toContain('scripts/sandbox-deploy.mjs teardown --recorded');
    for (let i = 0; i < 2; i += 1) {
      const r = spawnSync(process.execPath, [script, 'teardown', '--recorded', '--home', home], { encoding: 'utf8', cwd });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(sel.check.expect);
    }
    expect(fs.readdirSync(cwd)).toEqual([]);
  });
});
