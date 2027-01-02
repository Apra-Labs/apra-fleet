import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// node resolves links in import.meta.url but not in argv[1]; under a linked
// home folder serve.mjs must still see that it is the main module.
test('serve.mjs started through a linked folder runs instead of exiting silently', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-link-'));
    try {
        const link = path.join(dir, 'linked');
        fs.symlinkSync(fileURLToPath(new URL('..', import.meta.url)), link, 'junction');
        const r = spawnSync(process.execPath, [path.join(link, 'bin', 'serve.mjs'), '--help'], { encoding: 'utf8', timeout: 60_000 });
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /--beads-dir/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
});
