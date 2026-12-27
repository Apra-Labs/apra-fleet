// deploy.md Teardown run by the engine (fleet-sprint/teardown.mjs): contract
// parsing, block choice by the member's shell, the Check rule, the per-member
// instance record (crash, failed teardown), and the end-of-sprint run. Fake
// exec only -- no member, server or process is touched.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    extractTeardownSection, parseTeardownSection, selectTeardown, teardownShellOf, runTeardown,
    formatTeardownResult, createInstanceRecords, createTeardownController, readBaseDeployMd,
    teardownLooksRunnable, TEARDOWN_NOT_RUNNABLE,
} from '../fleet-sprint/teardown.mjs';

const CROSS = [
    '# Deploy',
    '## Deploy',
    '```',
    'node scripts/server.mjs start',
    '```',
    '## Teardown',
    'Stop what the deploy started.',
    '```sh',
    'sh scripts/stop.sh',
    '```',
    '```powershell',
    'pwsh -File scripts/stop.ps1',
    '```',
    '```',
    'node scripts/server.mjs stop',
    '```',
    '```text',
    'never run this',
    '```',
    'Check: `node scripts/server.mjs status` prints `stopped`',
    '## Smoke test',
    '```',
    'curl http://localhost:3001/health',
    '```',
].join('\r\n');

const LINUX = { os: 'linux', shell: '' };
const WIN_GITBASH = { os: 'windows', shell: 'gitbash' };
const WIN_PS = { os: 'windows', shell: '' };
const WIN_PWSH7 = { os: 'windows', shell: 'pwsh7' };

/** A fake exec: answers by command prefix; records every call. */
function fakeExec(answers = {}) {
    const calls = [];
    const exec = async ({ member, command }) => {
        calls.push({ member, command });
        const key = Object.keys(answers).find((k) => command.startsWith(k));
        const a = key ? answers[key] : { ok: true, output: '' };
        return typeof a === 'function' ? a(command) : a;
    };
    return { exec, calls };
}

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'teardown-test-'));
}

describe('parsing the Teardown section', () => {
    test('the section ends at the next level-2 heading and CRLF is read', () => {
        const section = extractTeardownSection(CROSS);
        assert.ok(section.includes('node scripts/server.mjs stop'));
        assert.ok(!section.includes('curl'), 'the Smoke test is not part of the Teardown');
        const parsed = parseTeardownSection(section);
        assert.deepEqual(parsed.blocks.map((b) => b.shell), ['posix', 'powershell', 'any', 'other']);
        assert.deepEqual(parsed.checks, [{ shell: 'any', command: 'node scripts/server.mjs status', expect: 'stopped' }]);
    });

    test('no Teardown heading reads as absent', () => {
        assert.equal(extractTeardownSection('## Deploy\n```\nx\n```\n## Smoke test\n'), null);
        assert.equal(selectTeardown(parseTeardownSection(null), 'posix').problem, 'absent');
    });
});

describe('block choice follows the member shell, not its OS', () => {
    const parsed = parseTeardownSection(extractTeardownSection(CROSS));
    test('Linux: the sh block and the untagged block, in document order', () => {
        assert.equal(teardownShellOf(LINUX), 'posix');
        assert.deepEqual(selectTeardown(parsed, teardownShellOf(LINUX)).commands, ['sh scripts/stop.sh', 'node scripts/server.mjs stop']);
    });
    test('Windows with Git Bash takes the sh block, never the powershell one', () => {
        assert.equal(teardownShellOf(WIN_GITBASH), 'posix');
        const sel = selectTeardown(parsed, teardownShellOf(WIN_GITBASH));
        assert.deepEqual(sel.commands, ['sh scripts/stop.sh', 'node scripts/server.mjs stop']);
    });
    test('Windows with PowerShell (no recorded shell, or pwsh7) takes the powershell block', () => {
        for (const t of [WIN_PS, WIN_PWSH7]) {
            assert.equal(teardownShellOf(t), 'powershell');
            assert.deepEqual(selectTeardown(parsed, teardownShellOf(t)).commands, ['pwsh -File scripts/stop.ps1', 'node scripts/server.mjs stop']);
        }
    });
    test('an unknown OS runs only untagged blocks; a block with another tag never runs', () => {
        assert.equal(teardownShellOf({ os: '', shell: '' }), null);
        const sel = selectTeardown(parsed, null);
        assert.deepEqual(sel.commands, ['node scripts/server.mjs stop']);
        assert.ok(!sel.commands.includes('never run this'));
    });
    test('no block for the member shell: not runnable, named with member and os/shell, nothing runs', async () => {
        const only = '## Teardown\n```sh\nsh stop.sh\n```\nCheck: `sh status.sh`\n';
        const { exec, calls } = fakeExec();
        const r = await runTeardown({ sectionText: extractTeardownSection(only), member: 'win1', target: WIN_PS, exec });
        assert.equal(r.status, 'not-runnable');
        assert.match(r.reason, /not runnable on win1 \(windows\/powershell\)/);
        assert.equal(calls.length, 0);
    });
    test('a shell-specific Check line wins over the plain one', () => {
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck (powershell): `node status.mjs --ps`\nCheck: `node status.mjs`\n';
        const p = parseTeardownSection(extractTeardownSection(text));
        assert.equal(selectTeardown(p, 'powershell').check.command, 'node status.mjs --ps');
        assert.equal(selectTeardown(p, 'posix').check.command, 'node status.mjs');
    });
});

describe('prose-only and the Check rule', () => {
    test('a prose-only Teardown runs nothing and says what to write', async () => {
        const prose = '## Teardown\nStop any process listening on port 3001.\n';
        const { exec, calls } = fakeExec();
        const r = await runTeardown({ sectionText: extractTeardownSection(prose), member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'not-runnable');
        assert.equal(r.reason, TEARDOWN_NOT_RUNNABLE);
        assert.equal(calls.length, 0);
        assert.equal(teardownLooksRunnable(extractTeardownSection(prose)), false);
    });
    test('commands without a Check line are not runnable either', () => {
        assert.equal(teardownLooksRunnable('```\nnode stop.mjs\n```\n'), false);
    });

    const SECTION = extractTeardownSection(CROSS);
    test('check exits 0 and prints the expected text: verified', async () => {
        const { exec } = fakeExec({ 'node scripts/server.mjs status': { ok: true, output: 'server: stopped\n' } });
        const r = await runTeardown({ sectionText: SECTION, member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'verified');
        assert.equal(r.check.ok, true);
    });
    test('check exits 0 without the expected text: failed', async () => {
        const { exec } = fakeExec({ 'node scripts/server.mjs status': { ok: true, output: 'server: running pid 42' } });
        const r = await runTeardown({ sectionText: SECTION, member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'failed');
        assert.match(r.reason, /printed no 'stopped'/);
    });
    test('check exits non-zero: failed, even when the error text holds the expected text', async () => {
        const { exec } = fakeExec({ 'node scripts/server.mjs status': { ok: false, output: '', error: 'Exit code 1: node scripts/server.mjs status -> stopped?' } });
        const r = await runTeardown({ sectionText: SECTION, member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'failed');
        assert.match(r.reason, /check 'node scripts\/server.mjs status' failed/);
    });
    test('a failing command fails the teardown although the check passes; the message names member, commands, check output', async () => {
        const { exec } = fakeExec({
            'sh scripts/stop.sh': { ok: false, output: '', error: 'Exit code 2: no such file' },
            'node scripts/server.mjs status': { ok: true, output: 'stopped' },
        });
        const r = await runTeardown({ sectionText: SECTION, member: 'lin1', target: LINUX, exec });
        assert.equal(r.status, 'failed');
        const msg = formatTeardownResult(r);
        assert.match(msg, /Teardown FAILED on lin1/);
        assert.match(msg, /'sh scripts\/stop.sh'/);
        assert.match(msg, /printed: stopped/);
    });
    test('a check without expected text needs only exit 0', async () => {
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck: `node status.mjs`\n';
        const { exec } = fakeExec({ 'node status.mjs': { ok: true, output: 'anything' } });
        const r = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'verified');
    });
    test('secrets in a command output are masked', async () => {
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck: `node status.mjs`\n';
        const { exec } = fakeExec({ 'node stop.mjs': { ok: false, output: '', error: 'API_TOKEN=abcdef1234567890 rejected' } });
        const r = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec });
        assert.ok(!formatTeardownResult(r).includes('abcdef1234567890'));
    });
});

describe('the frozen base text', () => {
    test('deploy.md is read at the base commit, never at HEAD or the sprint branch', async () => {
        const sha = 'b'.repeat(40);
        const { exec, calls } = fakeExec({
            'git rev-parse --verify origin/main': { ok: true, output: `${sha}\n` },
            'git ls-tree': { ok: true, output: 'deploy.md\n' },
            'git show': { ok: true, output: CROSS },
        });
        const read = await readBaseDeployMd({ exec, member: 'd', baseBranch: 'main' });
        assert.equal(read.ok, true);
        assert.equal(read.sha, sha);
        assert.ok(calls.some((c) => c.command === `git show ${sha}:deploy.md`));
        assert.ok(!calls.some((c) => /HEAD/.test(c.command)));
    });
    test('deploy.md absent at base is told apart from a failed read', async () => {
        const sha = 'c'.repeat(40);
        const absent = await readBaseDeployMd({ exec: fakeExec({ 'git rev-parse': { ok: true, output: sha }, 'git ls-tree': { ok: true, output: '' } }).exec, member: 'd', baseBranch: 'main' });
        assert.deepEqual({ ok: absent.ok, absent: absent.absent }, { ok: true, absent: true });
        const failed = await readBaseDeployMd({ exec: fakeExec({ 'git rev-parse': { ok: true, output: 'ok (mocked)' } }).exec, member: 'd', baseBranch: 'main' });
        assert.equal(failed.ok, false);
    });
    test('the controller runs the base text it was given, whatever deploy.md says later', async () => {
        const dir = tmpDir();
        const { exec, calls } = fakeExec({ 'node scripts/server.mjs status': { ok: true, output: 'stopped' } });
        const ctl = createTeardownController({
            sprintId: 's1', base: { sha: 'a'.repeat(40), sectionText: extractTeardownSection(CROSS) },
            exec, resolveTarget: async () => LINUX, records: createInstanceRecords({ dir }),
        });
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        await ctl.afterDeploy({ member: 'd', cycle: 1 });
        assert.deepEqual(calls.map((c) => c.command), ['sh scripts/stop.sh', 'node scripts/server.mjs stop', 'node scripts/server.mjs status']);
    });
});

function controller({ dir = tmpDir(), answers = {}, sectionText = extractTeardownSection(CROSS), sprintId = 's1', target = LINUX, directExec = null, isStopped = () => false, isPidAlive = () => false } = {}) {
    const fx = fakeExec(answers);
    const records = createInstanceRecords({ dir });
    const logs = [];
    const ctl = createTeardownController({
        sprintId, base: { sha: 'a'.repeat(40), sectionText }, exec: fx.exec, directExec,
        resolveTarget: async () => target, records, log: (l) => logs.push(l), isStopped, isPidAlive,
    });
    return { ctl, records, calls: fx.calls, logs, dir };
}

describe('the instance record and the placements', () => {
    const OK = { 'node scripts/server.mjs status': { ok: true, output: 'stopped' } };
    const BAD = { 'node scripts/server.mjs status': { ok: true, output: 'running' } };

    test('a record is written before the deploy and removed by a verified teardown', async () => {
        const { ctl, records } = controller({ answers: OK });
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        const rec = records.read('d', 's1');
        assert.equal(rec.sprintId, 's1');
        assert.equal(rec.baseSha, 'a'.repeat(40));
        assert.ok(rec.teardown.includes('node scripts/server.mjs stop'));
        const ev = await ctl.afterDeploy({ member: 'd', cycle: 1 });
        assert.equal(ev.status, 'verified');
        assert.equal(records.read('d', 's1'), null);
    });

    test('after an unverified teardown the next deploy tears down first, and a second failure blocks it', async () => {
        const { ctl, records, calls } = controller({ answers: BAD });
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal((await ctl.afterDeploy({ member: 'd', cycle: 1 })).status, 'failed');
        assert.ok(records.read('d', 's1'), 'the record stays after a failed teardown');
        const before = calls.length;
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 2 });
        assert.ok(calls.length > before, 'the teardown ran again before the deploy');
        assert.equal(pre.proceed, false);
        assert.match(pre.reason, /deploy not started/);
        assert.match(pre.reason, /remove .*\.json/);
        assert.equal(ctl.warnings().length, 2);
    });

    test('after an unverified teardown that passes the second time, the deploy goes ahead', async () => {
        let n = 0;
        const { ctl } = controller({ answers: { 'node scripts/server.mjs status': () => ({ ok: true, output: ++n === 1 ? 'running' : 'stopped' }) } });
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        await ctl.afterDeploy({ member: 'd', cycle: 1 });
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 2 });
        assert.equal(pre.proceed, true);
        assert.equal(pre.event.status, 'verified');
    });

    test('a prose Teardown never blocks a deploy and writes no record', async () => {
        const { ctl, records, calls } = controller({ sectionText: '\nStop the server on port 3001.\n' });
        for (const cycle of [1, 2]) {
            const pre = await ctl.beforeDeploy({ member: 'd', cycle });
            assert.equal(pre.proceed, true);
            await ctl.afterDeploy({ member: 'd', cycle });
        }
        assert.deepEqual(records.list('d'), []);
        assert.equal(calls.length, 0);
        assert.equal(ctl.warnings().length, 0, 'not runnable is no end-result warning');
        assert.equal(ctl.events().filter((e) => e.status === 'not-runnable').length, 1, 'reported once');
    });

    test('no Teardown at all: nothing runs, nothing is recorded, nothing is warned at the end', async () => {
        const { ctl, records, calls } = controller({ sectionText: null });
        assert.equal((await ctl.beforeDeploy({ member: 'd', cycle: 1 })).proceed, true);
        assert.equal(await ctl.afterDeploy({ member: 'd', cycle: 1 }), null);
        assert.deepEqual(records.list('d'), []);
        assert.equal(calls.length, 0);
        assert.deepEqual(ctl.warnings(), []);
    });

    test('crash: a record of an earlier sprint is torn down at the next sprint start with ITS text, and named', async () => {
        const dir = tmpDir();
        const oldText = '\n```\nnode old-stop.mjs\n```\nCheck: `node old-status.mjs`\n';
        createInstanceRecords({ dir }).write('d', { sprintId: 'old-sprint', pid: 999999, baseSha: 'f'.repeat(40), teardown: oldText });
        const { ctl, records, calls } = controller({ dir, sprintId: 'new-sprint' });
        const [ev] = await ctl.recoverLeftover({ member: 'd' });
        assert.equal(ev.status, 'verified');
        assert.equal(ev.foreignSprintId, 'old-sprint');
        assert.deepEqual(calls.map((c) => c.command), ['node old-stop.mjs', 'node old-status.mjs']);
        assert.deepEqual(records.list('d'), []);
    });

    test('crash: when the recorded text fails, the current base text is tried once', async () => {
        const dir = tmpDir();
        const oldText = '\n```\nnode old-stop.mjs\n```\nCheck: `node old-status.mjs`\n';
        createInstanceRecords({ dir }).write('d', { sprintId: 'old', pid: 999999, teardown: oldText });
        const { ctl, calls } = controller({ dir, sprintId: 'new', answers: { 'node old-status.mjs': { ok: false, output: '', error: 'Exit code 1' }, ...OK } });
        const [ev] = await ctl.recoverLeftover({ member: 'd' });
        assert.equal(ev.status, 'verified');
        assert.ok(calls.some((c) => c.command === 'node scripts/server.mjs stop'));
    });

    test('a record of another sprint whose engine still runs is left alone, never overwritten, and never blocks this deploy', async () => {
        const dir = tmpDir();
        createInstanceRecords({ dir }).write('d', { sprintId: 'other', pid: 4242, teardown: extractTeardownSection(CROSS) });
        const { ctl, calls, logs, records } = controller({ dir, sprintId: 'mine', isPidAlive: (p) => p === 4242, answers: OK });
        assert.deepEqual(await ctl.recoverLeftover({ member: 'd' }), []);
        assert.equal(calls.length, 0);
        assert.ok(logs.some((l) => /engine \(pid 4242\) is still running; it is left alone/.test(l)));
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, true);
        assert.equal(calls.length, 0);
        assert.equal(records.read('d', 'other').pid, 4242, 'the live sprint keeps its own record');
        assert.equal(records.read('d', 'mine').sprintId, 'mine');
    });

    test('a dead sprint record found before a deploy is torn down first; a failed one blocks the deploy and is kept', async () => {
        const dir = tmpDir();
        createInstanceRecords({ dir }).write('d', { sprintId: 'other', pid: 4242, teardown: extractTeardownSection(CROSS) });
        const { ctl, records } = controller({ dir, sprintId: 'mine', isPidAlive: () => false, answers: BAD });
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, false);
        assert.equal(pre.event.foreignSprintId, 'other');
        assert.match(pre.reason, /remove .*\.json/);
        assert.equal(records.read('d', 'other').sprintId, 'other', 'the record of the instance still up is kept');
    });

    test('sprint end runs only a deploy whose teardown has not run, and uses the direct client after a stop', async () => {
        const direct = [];
        const directExec = async ({ command }) => { direct.push(command); return { ok: true, output: 'stopped' }; };
        let stopped = false;
        const { ctl, calls } = controller({ answers: OK, directExec, isStopped: () => stopped });
        // Deploy done, teardown already ran: nothing at the end.
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        await ctl.afterDeploy({ member: 'd', cycle: 1 });
        const before = calls.length;
        assert.deepEqual(await ctl.atEnd({ members: ['d'] }), []);
        assert.equal(calls.length, before);
        // A stop between deploy and teardown: the end runs it through the direct client.
        await ctl.beforeDeploy({ member: 'd', cycle: 2 });
        stopped = true;
        const out = await ctl.atEnd({ members: ['d', 'other'], deadline: Date.now() + 30_000 });
        assert.equal(out.length, 1);
        assert.equal(out[0].status, 'verified');
        assert.equal(calls.length, before, 'command() is not used after a stop');
        assert.ok(direct.includes('node scripts/server.mjs status'));
        // ... and only once.
        assert.deepEqual(await ctl.atEnd({ members: ['d'] }), []);
    });

    test('sprint end with no time left keeps the record for the next sprint', async () => {
        const { ctl, records } = controller({ answers: OK });
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.deepEqual(await ctl.atEnd({ members: ['d'], deadline: Date.now() - 1 }), []);
        assert.ok(records.read('d', 's1'));
    });
});
