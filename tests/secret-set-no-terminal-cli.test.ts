/**
 * `apra-fleet secret --set NAME` without -y and without a terminal, through the
 * real built CLI (node dist/index.js) as a child process: it exits 1 with the
 * needs-a-terminal message before reading anything, never echoes a value that
 * was piped in, and stores nothing. Requires `npm run build`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = path.resolve(__dirname, '..', 'dist', 'index.js');
const VALUE_CANARY = 'no-tty-VALUE-CANARY-5c1e7a90';

let sandbox: string;
let dataDir: string;

function run(args: string[], stdin: 'pipe' | 'ignore') {
  return spawnSync(process.execPath, [CLI, 'secret', ...args], {
    env: { ...process.env, APRA_FLEET_DATA_DIR: dataDir },
    ...(stdin === 'pipe' ? { input: `${VALUE_CANARY}\n` } : { stdio: ['ignore', 'pipe', 'pipe'] as const }),
    encoding: 'utf-8',
    timeout: 60_000,
  });
}

describe('secret --set with no terminal and no -y (real CLI)', () => {
  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-no-tty-set-'));
    dataDir = path.join(sandbox, 'data');
    fs.mkdirSync(dataDir);
  });

  afterEach(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  for (const persist of [[], ['--persist']]) {
    it(`a piped value ${persist.join(' ') || 'without --persist'}: exits 1 asking for -y, never echoes the value, stores nothing`, () => {
      const r = run(['--set', 'no_tty_tok', ...persist], 'pipe');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('needs a terminal');
      expect(r.stderr).toContain('-y');
      expect(r.stdout).not.toContain(VALUE_CANARY);
      expect(r.stderr).not.toContain(VALUE_CANARY);
      expect(fs.existsSync(path.join(dataDir, 'credentials.json'))).toBe(false);
    });
  }

  it('no stdin at all: exits 1 asking for -y and stores nothing', () => {
    const r = run(['--set', 'no_tty_tok', '--persist'], 'ignore');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('needs a terminal');
    expect(fs.existsSync(path.join(dataDir, 'credentials.json'))).toBe(false);
  });
});
