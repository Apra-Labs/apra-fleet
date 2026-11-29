import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// End-to-end: a process that process.exit()s while its auto-start waits for
// /health (the supervisor's signal handler) must not leak the client lock.

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE_URL = pathToFileURL(path.join(here, '..', 'src', 'client', 'auto-start.mjs')).href;

const CHILD = `
import fs from 'node:fs';
import path from 'node:path';
import { autoStartFleetServer } from ${JSON.stringify(MODULE_URL)};
const dataDir = process.env.APRA_FLEET_DATA_DIR;
const lock = path.join(dataDir, 'client-autostart.lock');
const foreign = process.env.CHILD_FOREIGN === '1';
autoStartFleetServer({
  env: process.env,
  checkRunningInstance: async () => ({ running: false, state: 'gone' }),
  startCommand: { command: 'never-run', args: ['start'] },
  runStart: () => ({ done: new Promise(() => {}), kill() {} }),
  healthVersion: async () => null,
  expectedVersion: null,
  timeoutMs: 60000,
}).catch(() => {});
const t = setInterval(() => {
  if (!fs.existsSync(lock)) return;
  clearInterval(t);
  if (foreign) fs.writeFileSync(lock, JSON.stringify({ pid: process.pid + 1, at: 1 }));
  process.stdout.write('LOCKED\\n', () => process.exit(0));
}, 20);
`;

function runChild(dataDir, foreign) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD], {
            env: { ...process.env, APRA_FLEET_DATA_DIR: dataDir, CHILD_FOREIGN: foreign ? '1' : '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const lockPath = path.join(dataDir, 'client-autostart.lock');
        let out = ''; let err = ''; let lockSeen = false;
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        // The lock is present while the child waits (observed before it exits).
        const poll = setInterval(() => { if (fs.existsSync(lockPath)) lockSeen = true; }, 5);
        child.once('error', reject);
        child.once('exit', (code) => {
            clearInterval(poll);
            resolve({ code, out, err, lockSeen });
        });
    });
}

describe('auto-start lock vs process.exit', () => {
    let dataDir;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-autostart-exit-')); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    test('exit during the /health wait releases the lock', async () => {
        const r = await runChild(dataDir, false);
        assert.strictEqual(r.code, 0, r.err);
        assert.match(r.out, /LOCKED/);
        assert.strictEqual(r.lockSeen, true, 'lock present while the child waited');
        assert.strictEqual(fs.existsSync(path.join(dataDir, 'client-autostart.lock')), false, 'lock released on exit');
    });

    test("a lock another client took over is left in place on exit", async () => {
        const r = await runChild(dataDir, true);
        assert.strictEqual(r.code, 0, r.err);
        const lock = path.join(dataDir, 'client-autostart.lock');
        assert.strictEqual(fs.existsSync(lock), true, 'foreign lock still present');
        assert.strictEqual(JSON.parse(fs.readFileSync(lock, 'utf8')).at, 1);
    });
});
