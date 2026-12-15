#!/usr/bin/env node
// Re-records prune-flatten-conflict.txt: the verbatim output of `bd dolt pull`
// on a bootstrapped clone after ANOTHER clone ran the beads maintenance
// playbook (bd prune, bd flatten --force, bd dolt remote reset-data origin
// --yes) against the shared remote.
//
// Usage: node record-prune-flatten.mjs [outFile]
// Needs the pinned bd (fleet-sprint/tool-version-pin.mjs BEADS_PACKAGE) and
// git on PATH. Everything runs in a temp sandbox: HOME, USERPROFILE,
// GIT_CONFIG_GLOBAL and TMPDIR/TEMP/TMP point inside it, so no real config or
// beads data is touched. The sandbox root is kept short (one short directory
// under the OS temp dir): on Windows dolt's git-remote-cache path under a long
// %TEMP% passes MAX_PATH and `bd dolt push` fails with "Filename too long".
// ASCII only.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outFile = process.argv[2] || path.join(here, 'prune-flatten-conflict.txt');
const T = realpathSync(mkdtempSync(path.join(tmpdir(), 'pf-')));
const home = path.join(T, 'h');
mkdirSync(home);
// TMP/TEMP/TMPDIR are left as they are: bd -> git can start Git Bash, which
// must never get a temp dir that is deleted (T is) while it may run.
const env = {
    ...process.env,
    HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(T, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    BD_NON_INTERACTIVE: '1', GIT_TERMINAL_PROMPT: '0',
};
delete env.BEADS_ACTOR;
// On Windows bd is an npm .cmd shim, which needs a shell; elsewhere no shell
// is used, so an argument is quoted (q) only when a shell will parse it.
const IS_WIN = process.platform === 'win32';
const q = (arg) => (IS_WIN ? `"${arg}"` : arg);
const run = (cwd, cmd, args, { allowFail = false } = {}) => {
    const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', shell: IS_WIN });
    if (r.status !== 0 && !allowFail) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${r.stderr}${r.stdout}`);
    return r;
};
const versionOf = (cmd, args) => (run(T, cmd, args, { allowFail: true }).stdout || '').split('\n')[0].trim();
const create = (cwd, title, extra = []) => run(cwd, 'bd', ['create', q(title), '-t', 'task', '--silent', ...extra]).stdout.trim().split(/\s+/).pop();
const issueCount = (cwd) => JSON.parse(run(cwd, 'bd', ['list', '--all', '--limit', '0', '--json', '--brief']).stdout).length;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

try {
    const remote = path.join(T, 'r.git');
    const url = `file://${remote.split(path.sep).join('/')}`;
    run(T, 'git', ['config', '--global', 'user.email', 'rec@example.invalid']);
    run(T, 'git', ['config', '--global', 'user.name', 'rec']);
    run(T, 'git', ['config', '--global', 'commit.gpgsign', 'false']);
    if (process.platform === 'win32') run(T, 'git', ['config', '--global', 'core.longpaths', 'true']);
    run(T, 'git', ['init', '-q', '--bare', '-b', 'main', remote]);

    // A: the source clone (the one the operator runs the maintenance on).
    const A = path.join(T, 'A');
    const B = path.join(T, 'B');
    mkdirSync(A);
    run(A, 'git', ['init', '-q', '-b', 'main']);
    run(A, 'git', ['remote', 'add', 'origin', url]);
    run(A, 'git', ['commit', '-q', '--allow-empty', '-m', 'init']);
    run(A, 'git', ['push', '-q', 'origin', 'main']);
    run(A, 'bd', ['init', '--prefix', 'pf']);
    // A parent with hierarchical children (child_counters rows), some closed.
    const epic = create(A, 'epic', ['-t', 'epic']);
    const kids = [create(A, 'child one', ['--parent', epic]), create(A, 'child two', ['--parent', epic]), create(A, 'child three', ['--parent', epic])];
    const open1 = create(A, 'open one');
    const done1 = create(A, 'done one');
    run(A, 'bd', ['close', done1]);
    run(A, 'bd', ['close', kids[0]]);
    run(A, 'bd', ['close', kids[1]]);
    run(A, 'bd', ['dolt', 'push']);

    // B: a real bootstrapped clone of the remote, in sync with A.
    mkdirSync(B);
    run(B, 'git', ['clone', '-q', url, '.']);
    run(B, 'bd', ['bootstrap', '--yes']);
    run(B, 'bd', ['dolt', 'pull']);

    // A moves on after B's last pull (the normal case: B is a member clone that
    // has not pulled since): a new child under the epic (a child_counters row
    // change) and an edit to an issue B also holds. Before the flatten this is
    // a plain fast-forward for B; after it the merge base is the flattened
    // root, so every row both sides hold with different values conflicts.
    const kid4 = create(A, 'child four', ['--parent', epic]);
    run(A, 'bd', ['update', open1, '--title', q('open one, renamed on A')]);
    run(A, 'bd', ['dolt', 'push']);

    // CONTROL clone C: bootstrapped after A's last change, so in sync with A.
    const C = path.join(T, 'C');
    mkdirSync(C);
    run(C, 'git', ['clone', '-q', url, '.']);
    run(C, 'bd', ['bootstrap', '--yes']);

    // The maintenance playbook on A. bd timestamps have one-second resolution:
    // wait so every closed bead is strictly older than the prune cut-off.
    pause(1500);
    // `--older-than` takes whole days, so a bead closed seconds ago is only
    // matched by a pattern; the playbook's age filter selects the same rows.
    const beforePrune = issueCount(A);
    run(A, 'bd', ['prune', '--pattern', q('*'), '--force']);
    const afterPrune = issueCount(A);
    if (afterPrune >= beforePrune) throw new Error(`bd prune removed nothing on A (${beforePrune} -> ${afterPrune})`);
    run(A, 'bd', ['flatten', '--force']);
    run(A, 'bd', ['dolt', 'remote', 'reset-data', 'origin', '--yes']);

    const controlPull = run(C, 'bd', ['dolt', 'pull'], { allowFail: true });
    const countC = controlPull.status === 0 ? issueCount(C) : null;
    const pull = run(B, 'bd', ['dolt', 'pull'], { allowFail: true });
    if (pull.status === 0) throw new Error(`expected the pull on clone B to fail, but it succeeded:\n${pull.stdout}`);
    const bdV = versionOf('bd', ['--version']);
    const doltV = versionOf('dolt', ['version']);
    const header = [
        '# Verbatim output of `bd dolt pull` on a bootstrapped clone (B) after another',
        '# clone (A) ran the beads maintenance playbook against the shared remote:',
        '#   bd prune --pattern "*" --force; bd flatten --force; bd dolt remote reset-data origin --yes',
        `# The prune removed ${beforePrune - afterPrune} closed bead(s) on A (${beforePrune} -> ${afterPrune} issues).`,
        `# B pulled (ids: epic ${epic}, children ${kids.join(' ')}, open ${open1},`,
        `# closed ${done1} ${kids[0]} ${kids[1]}); A then added child ${kid4} and renamed ${open1}`,
        '# and pushed, B did not pull again, and A ran the maintenance.',
        `# Control: clone C, bootstrapped after A's last change (in sync), pulled with exit ${controlPull.status}`,
        '# -- a clone that is not behind the flattened remote merges; one that is behind conflicts.',
        `# After that clean pull C holds ${countC === null ? 'n/a' : countC} issue(s) against the remote's ${afterPrune}`,
        '# (more means the merge against the flattened root kept the rows the prune deleted).',
        `# bd: ${bdV}`,
        `# dolt: ${doltV}`,
        `# exit status: ${pull.status}`,
        '# Re-record: node test/fixtures/dolt-prune-flatten/record-prune-flatten.mjs',
        '# Everything below the "---" line is the raw stderr then stdout.',
        '---',
    ].join('\n');
    const body = `${pull.stderr || ''}${pull.stdout ? `\n[stdout]\n${pull.stdout}` : ''}`
        .split(T).join('<SANDBOX>');
    writeFileSync(outFile, `${header}\n${body}`);
    console.log(`wrote ${outFile}`);
} finally {
    // bd's background writer can still hold a file for a moment (EBUSY on
    // Windows): retry, then warn instead of failing a recording that worked.
    try {
        rmSync(T, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
    } catch (err) {
        console.warn(`could not remove the sandbox ${T} (delete it by hand): ${err.message}`);
    }
}
