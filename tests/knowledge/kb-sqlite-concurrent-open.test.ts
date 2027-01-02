/**
 * Several processes open one project's KB at the same moment (a sprint's roles
 * priming together, or a server and a CLI). Each open must succeed: before the
 * fix, PRAGMA journal_mode=WAL ran before busy_timeout, so it failed at once
 * with "database is locked", and the caller lost that import or capture.
 *
 * Real pieces: the built provider (dist/, run `npm run build` first) in child
 * processes that start together on a shared deadline.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PROVIDER = pathToFileURL(path.resolve('dist/services/knowledge/sqlite-provider.js')).href;
const PROCESSES = 6;
const ROUNDS = 4;
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

// Busy-waits until the shared start time, so all children open together.
const CHILD = `
const [file, at] = process.argv.slice(1);
const { SqliteProvider } = await import(${JSON.stringify(PROVIDER)});
while (Date.now() < Number(at)) {}
try {
  const p = new SqliteProvider(file);
  await p.init();
  p.close();
} catch (err) {
  console.log(err && err.message ? err.message : String(err));
  process.exitCode = 1;
}
process.exit();
`;

function openTogether(file: string): Promise<string[]> {
  const at = Date.now() + 1500;
  return Promise.all(Array.from({ length: PROCESSES }, () => new Promise<string>((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', CHILD, file, String(at)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve(code === 0 ? '' : out.trim() || `exit ${code}`));
  })));
}

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-concurrent-open-'));
  dirs.push(dir);
  return dir;
}

describe('KB database opened by several processes at once', () => {
  it('a new KB file: every process opens it', async () => {
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      failures.push(...(await openTogether(path.join(scratch(), 'kb.sqlite'))).filter(Boolean));
    }
    expect(failures).toEqual([]);
  }, 120_000);

  // The new-file case above is the real guard: the old code failed it in every
  // run measured. This case failed on the old code too, but can pass without
  // the fix about one run in ten; it guards the existing-file path.
  it('an existing KB (made by an earlier open): every process opens it', async () => {
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const file = path.join(scratch(), 'kb.sqlite');
      const { SqliteProvider } = await import(PROVIDER);
      const first = new SqliteProvider(file);
      await first.init();
      first.close();
      failures.push(...(await openTogether(file)).filter(Boolean));
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
