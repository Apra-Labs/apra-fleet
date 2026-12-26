// Launch-time member alignment (fleet-sprint/member-align.mjs).
//
// A multi-member legacy-mode launch used to refuse whenever members merely sat
// on different commits. prepareLaunchTopology() now aligns every member to the
// sprint base first (fetch, preserve WIP in a named stash, check out the
// sprint branch) and only then runs checkMemberTopology. These tests pin:
//
//   1. REAL GIT: two clones of one bare origin, on different branches/commits
//      and one with uncommitted tracked + untracked changes, end on the same
//      HEAD at origin/<base>'s tip, the topology check passes, one [Align]
//      line is logged per member, and the WIP sits in a named fleet-sprint
//      stash -- nothing discarded.
//   2. FAKE RUNNER: unreachable member, fetch auth failure, base missing on
//      origin and differing origin URLs each refuse naming member, cause and
//      fix, and NO stash/checkout command reaches ANY member (no partial
//      start).
//   3. SHELL NEUTRALITY: every command issued to a Windows/PowerShell member
//      is one git invocation with no '&&', no '$' expansion and no '~/'.
//
// FALSIFICATION: removing the alignMembersToBase() call from
// prepareLaunchTopology() (the step bin/cli.mjs runs in place of the bare
// topology check) makes the real-git scenario fail with the legacy
// "[Topology] Refusing to start ... disagree on their identity signals"
// refusal; the control test below shows that refusal on the same starting
// state without alignment.
//
// HOST GATING mirrors the other real-git tests: a host without a usable git
// skips WITH the reason attached. Every repo lives under one temp root that is
// removed afterwards; git runs hermetically (HOME/global config redirected
// into that root).
//
// ASCII only.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
    alignMembersToBase,
    prepareLaunchTopology,
    toAlignCommandResult,
    launchAlignStashMessage,
    ALIGN_LOG_PREFIX,
} from '../fleet-sprint/member-align.mjs';
import { checkMemberTopology, classifyGitFailure } from '../fleet-sprint/git-topology.mjs';
import { createGitRepoFixture, probeGitRepoFixtureSupport } from './helpers/git-repo-fixture.mjs';

const BASE = 'main';
const SPRINT = 'fleet-sprint/align-test';

// ---------------------------------------------------------------------------
// Real-git helpers
// ---------------------------------------------------------------------------

function hermeticEnv(root) {
    return {
        ...process.env,
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        XDG_CONFIG_HOME: path.join(root, 'home', '.config'),
        GIT_CONFIG_GLOBAL: path.join(root, 'home', '.gitconfig'),
        GIT_CONFIG_SYSTEM: path.join(root, 'home', '.gitconfig-system'),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'member-align-test',
        GIT_AUTHOR_EMAIL: 'member-align-test@test.local',
        GIT_COMMITTER_NAME: 'member-align-test',
        GIT_COMMITTER_EMAIL: 'member-align-test@test.local',
    };
}

/** Split a command string into argv, honouring double-quoted segments. */
function tokenize(cmd) {
    const out = [];
    const re = /"([^"]*)"|(\S+)/g;
    let m;
    while ((m = re.exec(cmd)) !== null) out.push(m[1] !== undefined ? m[1] : m[2]);
    return out;
}

function gitIn(root, dir, args) {
    const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: hermeticEnv(root) });
    const output = `${res.stdout || ''}${res.stderr || ''}`;
    return { ok: res.status === 0, stdout: (res.stdout || '').trim(), output };
}

/** A per-member runGit that executes each command VERBATIM in that member's clone. */
function realRunner(root, dirs, issued) {
    return async (cmd, member) => {
        issued.push({ member, cmd });
        const argv = tokenize(cmd);
        assert.equal(argv[0], 'git', `alignment must only issue git commands, got: ${cmd}`);
        const res = gitIn(root, dirs[member], argv.slice(1));
        return { ok: res.ok, output: res.ok ? res.stdout : res.output, error: res.ok ? null : res.output.trim(), unreachable: false };
    };
}

function setupTwoDivergedClones() {
    const fx = createGitRepoFixture({ branch: BASE, prefix: 'member-align-' });
    const { root, clonePath: dirA, peerPath: dirB } = fx;
    // Origin's base moves ahead (published from B): B now sits on the new tip.
    const baseTip = fx.peerPublish('base-advance');
    // A: on a different branch with its own commit, plus uncommitted work --
    // a tracked modification and an untracked file.
    assert.ok(gitIn(root, dirA, ['checkout', '-b', 'scratch']).ok);
    fx.memberCommit('scratch-work');
    fs.writeFileSync(path.join(dirA, 'README.md'), 'tracked wip\n', 'utf-8');
    fs.writeFileSync(path.join(dirA, 'untracked-wip.txt'), 'untracked wip\n', 'utf-8');
    return { fx, root, dirs: { mA: dirA, mB: dirB }, baseTip };
}

const gitSupport = probeGitRepoFixtureSupport();

describe('real git: two clones on different branches/commits', { skip: gitSupport.ok ? false : gitSupport.reason }, () => {
    test('control: without alignment the legacy topology check refuses the same starting state', async () => {
        const { root, dirs } = setupTwoDivergedClones();
        try {
            const topo = await checkMemberTopology({
                members: ['mA', 'mB'],
                mode: 'legacy',
                getIdentity: async (m) => gitIn(root, dirs[m], ['rev-parse', 'HEAD']).stdout,
            });
            assert.equal(topo.ok, false);
            assert.match(topo.message, /disagree on their identity signals/);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('prepareLaunchTopology aligns both to origin/<base>, passes topology, logs one line per member, stashes WIP', async () => {
        const { root, dirs, baseTip } = setupTwoDivergedClones();
        try {
            const issued = [];
            const logs = [];
            const topo = await prepareLaunchTopology({
                members: ['mA', 'mB'],
                mode: 'legacy',
                baseBranch: BASE,
                branch: SPRINT,
                runGit: realRunner(root, dirs, issued),
                log: (m) => logs.push(m),
            });
            assert.equal(topo.ok, true, `topology must pass after alignment, got: ${topo.message}`);

            for (const m of ['mA', 'mB']) {
                assert.equal(gitIn(root, dirs[m], ['rev-parse', 'HEAD']).stdout, baseTip, `${m} must be at origin/${BASE}'s tip`);
                assert.equal(gitIn(root, dirs[m], ['rev-parse', '--abbrev-ref', 'HEAD']).stdout, SPRINT, `${m} must be on the sprint branch`);
            }

            const alignLines = logs.filter((l) => l.startsWith(ALIGN_LOG_PREFIX));
            assert.equal(alignLines.length, 2, `one alignment line per member, got: ${JSON.stringify(logs)}`);
            assert.ok(alignLines.some((l) => l.includes("member 'mA'") && l.includes('scratch@') && l.includes(`-> ${SPRINT}@`) && l.includes('stash')));
            assert.ok(alignLines.some((l) => l.includes("member 'mB'") && !l.includes('stash')));

            // WIP preserved, nothing discarded.
            const stashList = gitIn(root, dirs.mA, ['stash', 'list']).stdout;
            assert.ok(stashList.includes(launchAlignStashMessage(SPRINT)), `named stash missing, got: ${stashList}`);
            assert.ok(stashList.includes(`fleet-sprint[${SPRINT}]`));
            assert.equal(gitIn(root, dirs.mA, ['show', 'stash@{0}:README.md']).stdout, 'tracked wip');
            assert.equal(gitIn(root, dirs.mA, ['show', 'stash@{0}^3:untracked-wip.txt']).stdout, 'untracked wip');
            assert.equal(gitIn(root, dirs.mB, ['stash', 'list']).stdout, '', 'a clean member gets no stash');
            // The scratch branch and its commit survive.
            assert.ok(gitIn(root, dirs.mA, ['rev-parse', '--verify', 'refs/heads/scratch']).ok);

            for (const { cmd } of issued) {
                assert.ok(!cmd.includes('&&') && !cmd.includes('$') && !cmd.includes('~/'), `shell-neutral command expected: ${cmd}`);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
        assert.equal(fs.existsSync(root), false, 'the temp root must be removed');
    });

    test('relaunch: an existing origin/<sprint> is adopted instead of resetting to base', async () => {
        const { root, dirs } = setupTwoDivergedClones();
        try {
            // B publishes the sprint branch with one sprint commit on top of base.
            assert.ok(gitIn(root, dirs.mB, ['checkout', '-b', SPRINT]).ok);
            fs.writeFileSync(path.join(dirs.mB, 'sprint.txt'), 'sprint\n', 'utf-8');
            assert.ok(gitIn(root, dirs.mB, ['add', '--', 'sprint.txt']).ok);
            assert.ok(gitIn(root, dirs.mB, ['commit', '-m', 'sprint work']).ok);
            assert.ok(gitIn(root, dirs.mB, ['push', 'origin', `${SPRINT}:${SPRINT}`]).ok);
            const pushed = gitIn(root, dirs.mB, ['rev-parse', 'HEAD']).stdout;

            const res = await prepareLaunchTopology({
                members: ['mA', 'mB'], mode: 'legacy', baseBranch: BASE, branch: SPRINT,
                runGit: realRunner(root, dirs, []),
            });
            assert.equal(res.ok, true, res.message);
            assert.equal(gitIn(root, dirs.mA, ['rev-parse', 'HEAD']).stdout, pushed, 'mA must adopt the pushed sprint history');
            assert.equal(gitIn(root, dirs.mB, ['rev-parse', 'HEAD']).stdout, pushed);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('real git: a leftover index lock on a member', { skip: gitSupport.ok ? false : gitSupport.reason }, () => {
    const align = async (fx, dir, { onSleep = () => {} } = {}) => {
        const issued = [];
        const logs = [];
        const waits = [];
        const res = await alignMembersToBase({
            members: ['mA'], baseBranch: BASE, branch: SPRINT, runGit: realRunner(fx.root, { mA: dir }, issued),
            log: (m) => logs.push(m), sleep: async (ms) => { waits.push(ms); onSleep(); },
        });
        return { res, issued, logs, waits };
    };
    const lockOf = (fx, dir) => {
        const lock = path.resolve(dir, gitIn(fx.root, dir, ['rev-parse', '--git-path', 'index.lock']).stdout);
        fs.writeFileSync(lock, '');
        return lock;
    };
    const fixture = (fn) => async () => {
        const fx = createGitRepoFixture({ branch: BASE, prefix: 'member-align-lock-' });
        try { await fn(fx, fx.clonePath); } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
    };
    const dirtyUp = (dir) => fs.writeFileSync(path.join(dir, 'README.md'), 'wip\n', 'utf-8');
    const samePath = (message, lock) => {
        const named = /locked by the file '([^']+)'/.exec(message);
        assert.ok(named, message);
        assert.ok(path.isAbsolute(named[1]), named[1]);
        assert.equal(fs.realpathSync.native(named[1]), fs.realpathSync.native(lock));
        return message.replace(named[1], '<lock>');
    };

    test('refused after one 10 s wait and one retry, with the same text with and without uncommitted changes; nothing is deleted', async () => {
        const texts = [];
        for (const dirty of [false, true]) {
            await fixture(async (fx, dir) => {
                if (dirty) dirtyUp(dir);
                const lock = lockOf(fx, dir);
                const { res, waits, logs } = await align(fx, dir);
                assert.equal(res.ok, false);
                assert.deepEqual(waits, [10_000]);
                assert.ok(logs.some((l) => /member 'mA'.*trying again in 10s/.test(l)), logs.join('\n'));
                texts.push(samePath(res.message, lock));
                assert.ok(fs.existsSync(lock), 'the lock is not touched');
                if (dirty) assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf-8'), 'wip\n');
            })();
        }
        assert.equal(texts[0], texts[1]);
        assert.match(texts[0], /member 'mA'.*make sure that no git process works in that folder on the member, then delete the file and relaunch/);
    });

    test('a linked worktree: the refusal names the lock in its own git directory', fixture(async (fx, dir) => {
        const wt = path.join(fx.root, 'linked');
        assert.ok(gitIn(fx.root, dir, ['worktree', 'add', wt, '-b', 'wt']).ok);
        dirtyUp(wt);
        const lock = lockOf(fx, wt);
        assert.match(lock.replace(/\\/g, '/'), /\.git\/worktrees\//);
        samePath((await align(fx, wt)).res.message, lock);
    }));

    test('a git process that finishes during the wait does not stop the launch, and the work is stashed', fixture(async (fx, dir) => {
        dirtyUp(dir);
        const lock = lockOf(fx, dir);
        const { res, waits } = await align(fx, dir, { onSleep: () => fs.rmSync(lock) });
        assert.equal(res.ok, true, res.message);
        assert.equal(waits.length, 1);
        assert.ok(gitIn(fx.root, dir, ['stash', 'list']).stdout.includes(launchAlignStashMessage(SPRINT)));
    }));

    test('without a lock: no wait and no extra command', fixture(async (fx, dir) => {
        dirtyUp(dir);
        const { res, waits, issued } = await align(fx, dir);
        assert.equal(res.ok, true, res.message);
        assert.deepEqual(waits, []);
        assert.ok(!issued.some((c) => /update-index|--git-path/.test(c.cmd)));
    }));
});

// ---------------------------------------------------------------------------
// Fake-runner cases
// ---------------------------------------------------------------------------

const ORIGIN = 'https://git.example.test/acme/widgets.git';

/**
 * A fake per-member runner. `overrides(cmd, member)` may return a result (or
 * throw) to replace the default success response for that call.
 */
function fakeRunner({ overrides = () => undefined, os = {} } = {}) {
    const issued = [];
    const runGit = async (cmd, member) => {
        issued.push({ member, cmd, os: os[member] || 'linux' });
        const o = overrides(cmd, member);
        if (o !== undefined) return o;
        if (cmd === 'git remote get-url origin') return { ok: true, output: `${ORIGIN}\n` };
        if (cmd.startsWith(`git fetch origin ${SPRINT}`)) return { ok: false, output: '', error: `fatal: couldn't find remote ref ${SPRINT}` };
        if (cmd.startsWith('git rev-parse --verify --quiet refs/heads/')) return { ok: false, output: '', error: '' };
        if (cmd === 'git status --porcelain') return { ok: true, output: member === 'win' ? ' M README.md\n?? new.txt\n' : '' };
        if (cmd === 'git rev-parse --abbrev-ref HEAD') return { ok: true, output: 'old-branch\n' };
        if (cmd.startsWith('git rev-parse --short HEAD')) return { ok: true, output: 'abc1234\n' };
        if (cmd === 'git rev-parse HEAD') return { ok: true, output: 'deadbeefdeadbeef\n' };
        return { ok: true, output: '' };
    };
    return { runGit, issued };
}

const MUTATING = /^git (checkout|stash|reset|switch)\b/;

function assertNoMemberMoved(issued) {
    const moved = issued.filter((c) => MUTATING.test(c.cmd));
    assert.deepEqual(moved, [], `no member may be moved on a refusal, got: ${JSON.stringify(moved)}`);
}

function assertRefusal(res, member, causeRe, fixRe) {
    assert.equal(res.ok, false);
    assert.match(res.message, /Refusing to start/);
    assert.match(res.message, /no member was moved/);
    assert.ok(res.message.includes(`member '${member}'`), `refusal must name ${member}: ${res.message}`);
    assert.match(res.message, causeRe);
    assert.match(res.message, fixRe);
}

test('unreachable member: refusal names member, cause and fix; no member moved', async () => {
    const { runGit, issued } = fakeRunner({
        overrides: (cmd, member) => {
            if (member === 'm2') throw new Error('member m2 is offline (connection refused)');
            return undefined;
        },
    });
    const res = await prepareLaunchTopology({ members: ['m1', 'm2'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit });
    assertRefusal(res, 'm2', /unreachable/, /back online/);
    assertNoMemberMoved(issued);
});

test('unreachable member reported by the tool without an exit code is classified as unreachable', async () => {
    const offline = toAlignCommandResult({ isError: true, content: [{ type: 'text', text: 'Member m2 is offline' }] });
    assert.equal(offline.unreachable, true);
    const { runGit, issued } = fakeRunner({ overrides: (cmd, member) => (member === 'm2' ? offline : undefined) });
    const res = await alignMembersToBase({ members: ['m1', 'm2'], baseBranch: BASE, branch: SPRINT, runGit });
    assertRefusal(res, 'm2', /unreachable/, /back online/);
    assertNoMemberMoved(issued);
});

test('preflight-offline structured result (isError, reason, exitCode -1) is unreachable, not a missing origin remote', async () => {
    const offline = toAlignCommandResult({ isError: true, structuredContent: { isError: true, reason: 'preflight_offline', exitCode: -1, stdout: '', stderr: 'member offline' } });
    assert.equal(offline.unreachable, true);
    const { runGit } = fakeRunner({ overrides: (cmd, member) => (member === 'm2' ? offline : undefined) });
    const res = await alignMembersToBase({ members: ['m1', 'm2'], baseBranch: BASE, branch: SPRINT, runGit });
    assert.match(res.message, /member 'm2': member unreachable/);
    assert.doesNotMatch(res.message, /no 'origin' remote/);
});

test('a thrown transport error is also unreachable, never a missing origin remote', async () => {
    const thrown = toAlignCommandResult(undefined, new Error('socket hang up'));
    const { runGit } = fakeRunner({ overrides: (cmd, member) => (member === 'm2' ? thrown : undefined) });
    const res = await alignMembersToBase({ members: ['m1', 'm2'], baseBranch: BASE, branch: SPRINT, runGit });
    assert.match(res.message, /member 'm2': member unreachable/);
    assert.doesNotMatch(res.message, /no 'origin' remote/);
});

test('a real git exit code 2 with No such remote origin is the missing-origin cause, not unreachable', async () => {
    const missing = toAlignCommandResult({ structuredContent: { exitCode: 2, stdout: '', stderr: "error: No such remote 'origin'" }, content: [{ type: 'text', text: "Exit code: 2\nerror: No such remote 'origin'" }] });
    assert.equal(missing.unreachable, false);
    const { runGit } = fakeRunner({ overrides: (cmd, member) => (member === 'm2' && cmd === 'git remote get-url origin' ? missing : undefined) });
    const res = await alignMembersToBase({ members: ['m1', 'm2'], baseBranch: BASE, branch: SPRINT, runGit });
    assert.match(res.message, /no 'origin' remote/);
    assert.doesNotMatch(res.message, /member unreachable/);
});

test('fetch auth failure (classified via classifyGitFailure): refusal names member, cause and fix; no member moved', async () => {
    const authErr = "remote: Invalid username or password.\nfatal: Authentication failed for 'https://git.example.test/acme/widgets.git/'";
    assert.equal(classifyGitFailure(authErr), 'auth', 'fixture error text must classify as auth');
    const { runGit, issued } = fakeRunner({
        overrides: (cmd, member) => (member === 'm1' && cmd.startsWith(`git fetch origin ${BASE}`) ? { ok: false, output: '', error: authErr } : undefined),
    });
    const res = await prepareLaunchTopology({ members: ['m1', 'm2'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit });
    assertRefusal(res, 'm1', /failed authentication/, /provision_vcs_auth/);
    assertNoMemberMoved(issued);
    // Preconditions still ran on the OTHER member before refusing.
    assert.ok(issued.some((c) => c.member === 'm2' && c.cmd.startsWith(`git fetch origin ${BASE}`)));
});

test('base missing on origin: refusal names member, cause and fix; no member moved', async () => {
    const { runGit, issued } = fakeRunner({
        overrides: (cmd) => (cmd.startsWith(`git fetch origin ${BASE}`) ? { ok: false, output: '', error: `fatal: couldn't find remote ref ${BASE}` } : undefined),
    });
    const res = await prepareLaunchTopology({ members: ['m1', 'm2'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit });
    assertRefusal(res, 'm1', new RegExp(`base branch '${BASE}' does not exist on origin`), /--base/);
    assert.ok(res.message.includes("member 'm2'"), 'every failing member is named');
    assertNoMemberMoved(issued);
});

test('differing origin URLs: refusal names every member and its origin; nothing fetched or moved', async () => {
    const { runGit, issued } = fakeRunner({
        overrides: (cmd, member) => (cmd === 'git remote get-url origin' && member === 'm2' ? { ok: true, output: 'git@elsewhere.test:fork/widgets.git\n' } : undefined),
    });
    const res = await prepareLaunchTopology({ members: ['m1', 'm2'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit });
    assertRefusal(res, 'm2', /differs from the other members/, /same repository.*clone of another repository, do not change its address/);
    assert.ok(res.message.includes(`m1=${ORIGIN}`) && res.message.includes('m2=git@elsewhere.test:fork/widgets.git'));
    assertNoMemberMoved(issued);
    assert.ok(!issued.some((c) => c.cmd.startsWith('git fetch')), 'no fetch once origins disagree');
});

test('a diverged local sprint branch refuses before moving any member', async () => {
    const { runGit, issued } = fakeRunner({
        overrides: (cmd, member) => {
            if (member !== 'm2') return undefined;
            if (cmd.startsWith(`git fetch origin ${SPRINT}`)) return { ok: true, output: '' };
            if (cmd.startsWith('git rev-parse --verify --quiet refs/heads/')) return { ok: true, output: 'x' };
            if (cmd.startsWith('git merge-base --is-ancestor')) return { ok: false, output: '', error: '' };
            return undefined;
        },
    });
    const res = await alignMembersToBase({ members: ['m1', 'm2'], baseBranch: BASE, branch: SPRINT, runGit });
    assertRefusal(res, 'm2', /diverged/, /reconcile/);
    assertNoMemberMoved(issued);
});

test('Windows/PowerShell member: every issued command is one git call with no &&, $ expansion or ~/', async () => {
    const { runGit, issued } = fakeRunner({ os: { win: 'windows' } });
    const logs = [];
    const res = await prepareLaunchTopology({ members: ['win', 'lin'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit, log: (m) => logs.push(m) });
    assert.equal(res.ok, true, res.message);
    const winCmds = issued.filter((c) => c.member === 'win');
    assert.ok(winCmds.length > 0 && winCmds.every((c) => c.os === 'windows'));
    assert.ok(winCmds.some((c) => c.cmd.startsWith('git stash push -u -m ')), 'dirty Windows member gets a named stash');
    assert.ok(winCmds.some((c) => c.cmd === `git checkout -B ${SPRINT} origin/${BASE}`));
    for (const { cmd } of issued) {
        assert.ok(!cmd.includes('&&'), `no && allowed: ${cmd}`);
        assert.ok(!/\$/.test(cmd), `no $ expansion allowed: ${cmd}`);
        assert.ok(!cmd.includes('~/'), `no ~/ allowed: ${cmd}`);
        assert.match(cmd, /^git /, `one git invocation per call: ${cmd}`);
    }
    assert.equal(logs.filter((l) => l.startsWith(ALIGN_LOG_PREFIX)).length, 2);
});

test('synced mode and a single member skip alignment entirely (unchanged behaviour)', async () => {
    const synced = fakeRunner();
    const res = await prepareLaunchTopology({
        members: ['m1', 'm2'], mode: 'synced', baseBranch: BASE, branch: SPRINT, runGit: synced.runGit,
        getOriginUrl: async () => ORIGIN, doltProbe: async () => 'ok',
    });
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(synced.issued, [], 'synced mode must not issue alignment commands');

    const single = fakeRunner();
    const one = await prepareLaunchTopology({ members: ['m1'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit: single.runGit });
    assert.equal(one.ok, true);
    assert.deepEqual(single.issued, []);
});

test('toAlignCommandResult: exit code decides ok; stdout preferred; thrown call is unreachable', () => {
    const ok = toAlignCommandResult({ content: [{ type: 'text', text: 'Exit code: 0\nabc' }], structuredContent: { exitCode: 0, stdout: 'abc\n' } });
    assert.deepEqual(ok, { ok: true, output: 'abc\n', error: null, unreachable: false });
    const failed = toAlignCommandResult({ content: [{ type: 'text', text: 'Exit code: 128\nfatal: x' }], structuredContent: { exitCode: 128 } });
    assert.equal(failed.ok, false);
    assert.equal(failed.unreachable, false);
    assert.match(failed.error, /fatal: x/);
    const thrown = toAlignCommandResult(undefined, new Error('socket hang up'));
    assert.deepEqual(thrown, { ok: false, output: '', error: 'socket hang up', unreachable: true });
});

// ---------------------------------------------------------------------------
// Unmerged (conflicted) index at launch alignment
// ---------------------------------------------------------------------------
//
// A plain `git stash push` fails on an unmerged index ("needs merge"), so a
// multi-member launch used to refuse before Ensure Sprint Branch could heal
// it. Alignment now runs the same heal (healUnmergedIndex). FALSIFICATION:
// reverting the heal call in member-align.mjs makes the real-git test below
// refuse with "could not preserve its uncommitted work".

const UNMERGED_STASH = `fleet-sprint[${SPRINT}] auto-stash of unmerged (conflicted) files before launch alignment`;

describe('real git: a member with an unmerged index', { skip: gitSupport.ok ? false : gitSupport.reason }, () => {
    test('2-member launch heals the conflicted member (WARN, named stash with markers) and is not refused', async () => {
        const fx = createGitRepoFixture({ branch: BASE, prefix: 'member-align-unmerged-' });
        const { root, clonePath: dirA, peerPath: dirB } = fx;
        const dirs = { mA: dirA, mB: dirB };
        try {
            const baseTip = fx.peerPublishFile('README.md', 'peer side\n', 'peer readme');
            fx.memberCommitFile('README.md', 'member side\n', 'member readme');
            assert.ok(gitIn(root, dirA, ['fetch', 'origin']).ok);
            assert.equal(gitIn(root, dirA, ['merge', `origin/${BASE}`]).ok, false, 'the seeded merge must conflict');
            assert.ok(gitIn(root, dirA, ['ls-files', '-u']).stdout.includes('README.md'), 'mA must start unmerged');

            const issued = [];
            const logs = [];
            const res = await prepareLaunchTopology({
                members: ['mA', 'mB'], mode: 'legacy', baseBranch: BASE, branch: SPRINT,
                runGit: realRunner(root, dirs, issued), log: (m) => logs.push(m),
            });
            assert.equal(res.ok, true, `launch must not be refused, got: ${res.message}`);

            for (const m of ['mA', 'mB']) {
                assert.equal(gitIn(root, dirs[m], ['rev-parse', 'HEAD']).stdout, baseTip, `${m} must be at origin/${BASE}'s tip`);
                assert.equal(gitIn(root, dirs[m], ['rev-parse', '--abbrev-ref', 'HEAD']).stdout, SPRINT);
            }
            const warn = logs.find((l) => l.startsWith(`WARN ${ALIGN_LOG_PREFIX}`));
            assert.ok(warn && warn.includes("member 'mA'") && warn.includes('README.md'), `WARN expected, got: ${JSON.stringify(logs)}`);
            assert.equal(gitIn(root, dirA, ['ls-files', '-u']).stdout, '', 'index must be clean');
            assert.equal(gitIn(root, dirA, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).ok, false, 'MERGE_HEAD must be cleared');
            assert.ok(gitIn(root, dirA, ['stash', 'list']).stdout.includes(UNMERGED_STASH));
            assert.match(gitIn(root, dirA, ['show', 'stash@{0}:README.md']).stdout, /<<<<<<<[\s\S]*member side[\s\S]*peer side[\s\S]*>>>>>>>|<<<<<<<[\s\S]*peer side[\s\S]*member side[\s\S]*>>>>>>>/);
            assert.ok(res.alignment.aligned.find((a) => a.member === 'mA').stash === UNMERGED_STASH);
            for (const { cmd } of issued) {
                assert.ok(!cmd.includes('&&') && !cmd.includes('$') && !cmd.includes('~/'), `shell-neutral command expected: ${cmd}`);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

test('fake runner: unmerged member gets add -A, the unmerged stash and no second stash, then checkout', async () => {
    const UNMERGED = '100644 aaa 1\tREADME.md\n100644 bbb 2\tREADME.md\n100644 ccc 3\tREADME.md\n';
    let lsCalls = 0;
    const { runGit, issued } = fakeRunner({
        os: { conf: 'windows' },
        overrides: (cmd, member) => {
            if (member !== 'conf') return undefined;
            if (cmd === 'git status --porcelain') return { ok: true, output: 'UU README.md\n' };
            if (cmd === 'git ls-files -u') return { ok: true, output: lsCalls++ === 0 ? UNMERGED : '' };
            if (cmd === 'git rev-parse -q --verify MERGE_HEAD') return { ok: true, output: 'abc\n' };
            if (cmd.startsWith('git rev-parse -q --verify ')) return { ok: false, output: '', error: 'Exit code: 1' };
            return undefined;
        },
    });
    const logs = [];
    const res = await prepareLaunchTopology({ members: ['ok1', 'conf'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit, log: (m) => logs.push(m) });
    assert.equal(res.ok, true, res.message);
    const cmds = issued.filter((c) => c.member === 'conf').map((c) => c.cmd);
    const add = cmds.indexOf('git add -A');
    const stash = cmds.indexOf(`git stash push -u -m "${UNMERGED_STASH}"`);
    const quit = cmds.indexOf('git merge --quit');
    const checkout = cmds.indexOf(`git checkout -B ${SPRINT} origin/${BASE}`);
    assert.ok(add >= 0 && stash > add && quit > stash && checkout > quit, JSON.stringify(cmds));
    assert.equal(cmds.filter((c) => c.startsWith('git stash push')).length, 1, 'a healed member gets no second stash');
    assert.ok(logs.some((l) => l.startsWith(`WARN ${ALIGN_LOG_PREFIX} member 'conf'`)), JSON.stringify(logs));
    assert.ok(logs.some((l) => l.includes("member 'conf'") && l.includes(UNMERGED_STASH)));
    for (const { cmd } of issued) assert.ok(!cmd.includes('&&') && !/\$/.test(cmd), cmd);
});

test('fake runner: a clean member issues no unmerged probe; a dirty, merged member probes once then stashes', async () => {
    const { runGit, issued } = fakeRunner();
    const res = await prepareLaunchTopology({ members: ['win', 'lin'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit });
    assert.equal(res.ok, true, res.message);
    assert.equal(issued.filter((c) => c.member === 'lin' && c.cmd === 'git ls-files -u').length, 0);
    assert.equal(issued.filter((c) => c.member === 'win' && c.cmd === 'git ls-files -u').length, 1);
    assert.ok(issued.some((c) => c.member === 'win' && c.cmd === `git stash push -u -m "${launchAlignStashMessage(SPRINT)}"`));
});

test('fake runner: a stash failing for another reason reports git stderr and no unworkable fix', async () => {
    const { runGit } = fakeRunner({
        overrides: (cmd, member) => (member === 'win' && cmd.startsWith('git stash push')
            ? { ok: false, output: '', error: 'Exit code: 1\n[stderr]\nfatal: Unable to create index.lock: File exists' }
            : undefined),
    });
    const res = await prepareLaunchTopology({ members: ['win', 'lin'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit });
    assert.equal(res.ok, false);
    assert.ok(res.message.includes("member 'win'"), res.message);
    assert.ok(res.message.includes('Unable to create index.lock: File exists'), res.message);
    assert.ok(!/stash the work on the member by hand/.test(res.message), res.message);
    assert.ok(!res.message.includes('[stderr]'), res.message);
});

test('fake runner: an index that cannot be locked for another reason is no leftover lock: no wait, the error as before', async () => {
    const { runGit } = fakeRunner({
        overrides: (cmd) => (/^git (checkout|update-index)/.test(cmd)
            ? { ok: false, output: '', error: "fatal: Unable to create '/w/.git/index.lock': Permission denied", unreachable: false } : undefined),
    });
    const res = await alignMembersToBase({ members: ['m1'], baseBranch: BASE, branch: SPRINT, runGit, sleep: () => assert.fail('must not wait') });
    assert.equal(res.ok, false);
    assert.match(res.message, /Permission denied/);
    assert.ok(!res.message.includes('delete the file'), res.message);
});

test('fake runner: conflicted files plus a lock: the same refusal; a path that the shell wrapped is asked from git', async () => {
    const { runGit } = fakeRunner({
        overrides: (cmd) => {
            if (cmd === 'git status --porcelain') return { ok: true, output: 'UU a.txt', error: null };
            if (cmd === 'git ls-files -u') return { ok: true, output: '100644 abc 1\ta.txt', error: null };
            if (cmd === 'git add -A') return { ok: false, output: '', error: "git : fatal: Unable to create 'C:/w/a very long folder\n/.git/index.lock': File \nexists.", unreachable: false };
            if (cmd.includes('--git-path index.lock')) return { ok: true, output: 'C:/w/a very long folder/.git/index.lock\n', error: null };
            return undefined;
        },
    });
    let waits = 0;
    const res = await alignMembersToBase({ members: ['m1'], baseBranch: BASE, branch: SPRINT, runGit, sleep: async () => { waits += 1; } });
    assert.equal(waits, 1);
    assert.match(res.message, /member 'm1': its git index is locked by the file 'C:\/w\/a very long folder\/\.git\/index\.lock'.*delete the file and relaunch/);
});

test('fake runner: a failing heal refuses with git stderr, the paths and a workable manual fix', async () => {
    const { runGit } = fakeRunner({
        overrides: (cmd, member) => {
            if (member !== 'win') return undefined;
            if (cmd === 'git ls-files -u') return { ok: true, output: '100644 aaa 2\tREADME.md\n' };
            if (cmd.startsWith('git stash push')) return { ok: false, output: '', error: 'Exit code: 1\n[stderr]\nerror: disk full' };
            return undefined;
        },
    });
    const res = await prepareLaunchTopology({ members: ['lin', 'win'], mode: 'legacy', baseBranch: BASE, branch: SPRINT, runGit });
    assert.equal(res.ok, false);
    assert.ok(res.message.startsWith(`${ALIGN_LOG_PREFIX} could not heal the unmerged index on member 'win'`), res.message);
    assert.ok(res.message.includes('error: disk full') && res.message.includes('README.md'), res.message);
    assert.ok(!res.message.includes('[stderr]'), res.message);
    assert.ok(res.message.includes("'git add' the conflicted files") && res.message.includes('Members already aligned: lin'), res.message);
});
