// A supervisor registered for auto-start runs `node serve.mjs --foreground
// --beads-dir <dir> --port <n>`: started that way, the real serve.mjs is the main
// program and writes its final exit-cause line, like a hand-started one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { TEST_CONCURRENCY } from './helpers/test-concurrency.mjs';
import { createBeadsFixture, envWithoutBeadsDir } from './helpers/beads-fixture.mjs';

const SERVE = fileURLToPath(new URL('../bin/serve.mjs', import.meta.url));

test('with the arguments of the service, supervisor.log gets exactly one final line with the exit cause and code', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-exit-'));
    const fx = await createBeadsFixture();
    const srv = net.createServer();
    const port = await new Promise((r) => { srv.listen(0, '127.0.0.1', () => r(srv.address().port)); });
    await new Promise((r) => { srv.close(r); });
    const child = spawn(process.execPath, [SERVE, '--foreground', '--beads-dir', fx.dir, '--port', String(port)], {
        // http: with no fleet server in the temp data dir, do not start one that outlives the test.
        env: envWithoutBeadsDir({ FLEET_SE_DATA_DIR: path.join(dir, 'se'), APRA_FLEET_DATA_DIR: path.join(dir, 'fleet'), APRA_FLEET_TRANSPORT: 'http' }), stdio: 'ignore', windowsHide: true,
    });
    const exited = new Promise((r) => { child.once('exit', r); });
    try {
        const url = `http://127.0.0.1:${port}/api`;
        const deadline = Date.now() + scaledTimeout(90000, { concurrency: TEST_CONCURRENCY });
        let health = null;
        while (!health && child.exitCode === null && Date.now() < deadline) {
            health = await fetch(`${url}/health`).then((r) => r.json()).catch(() => null);
            if (!health) await new Promise((r) => { setTimeout(r, 250); });
        }
        assert.equal(health?.pid, child.pid, 'the service process itself answers');
        await fetch(`${url}/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(await exited, 0);
        // Anywhere in the log: console lines go through an async stream and can land after the final line.
        const log = fs.readFileSync(path.join(dir, 'se', 'logs', 'supervisor.log'), 'utf8');
        const finals = log.split('\n').filter((line) => line.includes('[supervisor] final: '));
        assert.equal(finals.length, 1, `expected exactly one final line in supervisor.log:\n${log}`);
        assert.match(finals[0], /\[supervisor\] final: cause=\S*shutdown\S* exit_code=0\s*$/, `wrong final line in supervisor.log:\n${log}`);
    } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        await fx.cleanup();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
});
