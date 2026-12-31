// Tests for hooks/session-start.mjs. Real git runs only in temporary folders;
// no KB, no fleet server and no network are touched.
//
// The same file runs under node:test (the plugin marketplace's `npm test`) and
// under vitest (apra-fleet imports it from a vitest file), so it picks the
// runner it was loaded by.
const runner = process.env.VITEST ? await import('vitest') : await import('node:test');
const { test, describe } = runner;
const before = runner.before ?? runner.beforeAll;
const after = runner.after ?? runner.afterAll;
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normaliseRepositoryRemote, resolveScope, renderContext, buildOutput, runGit, findGit, hookMode,
  isBuiltinCopy, builtinInstalled, interimNotice, builtinPluginsDir, builtinEnabled, claudeSettingsFile, serverSendsRules, kbConfigured,
  kbRules, serverInstructions, SERVER_INSTRUCTIONS_MAX, skipHeadless, mayHoldRepository, parseFleetVersion, fleetTooOld, pidAlive, readStdin,
  PLUGIN_VERSION, RULES_VERSION, MAX_CHARS, INTERIM_NOTICE, STDIN_TIMEOUT_MS, BUILTIN_ID,
} from '../hooks/session-start.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(here, '..');
const HOOK = path.join(PLUGIN, 'hooks', 'session-start.mjs');
const FAKE_SECRET = 'NOT_A_REAL_KEY';
const GIT = findGit();

let tmp;
let dataDir; // has a KB config
let noKbData; // a fleet install where nobody set up a KB
let fakeHome;
const dirs = {};

function git(cwd, args) {
  return execFileSync(GIT, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  }).trim();
}
function mkdir(...parts) {
  const p = path.join(tmp, ...parts);
  fs.mkdirSync(p, { recursive: true });
  return p;
}
function withKbConfig(dir) {
  fs.mkdirSync(path.join(dir, 'knowledge'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'knowledge', 'config.json'), '{}');
  return dir;
}
const realGit = (folder, args, opts) => runGit(GIT, folder, args, opts);

// An environment with no inherited session state: the test itself may run inside Claude Code.
// Every home and config path points into the temporary folder, never the real user's.
function cleanEnv(extra = {}) {
  const env = { ...process.env, APRA_FLEET_DATA_DIR: dataDir, HOME: fakeHome, USERPROFILE: fakeHome, ...extra };
  for (const k of ['CLAUDE_PROJECT_DIR', 'FLEET_KB_HOOK', 'APRA_FLEET_KB_RULES', 'CLAUDE_CODE_ENTRYPOINT', 'FLEET_KB_HEADLESS',
    'APRA_FLEET_DISPATCHED', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}
function runHook(stdin, { env = cleanEnv(), cwd = tmp } = {}) {
  return spawnSync(process.execPath, [HOOK], { input: stdin, env, cwd, encoding: 'utf8', timeout: 20000, windowsHide: true });
}
function contextOf(stdout) {
  const parsed = JSON.parse(stdout);
  return parsed.hookSpecificOutput.additionalContext;
}
// buildOutput in this process: home and plugin root are always the fake ones unless a test names its own.
const build = (input, env = cleanEnv(), deps = {}, format) =>
  buildOutput(input, env, { home: fakeHome, pluginRoot: PLUGIN, ...deps }, format);
// The pid of a process that has exited.
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  assert.equal(r.status, 0);
  assert.equal(pidAlive(r.pid), false, 'the exited pid was reused');
  return r.pid;
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-kb-test-'));
  // The scope rule depends on no ancestor of tmp being a git repository.
  assert.equal(runGit(GIT, tmp, ['rev-parse', '--show-toplevel']).ok, false, `${tmp} must not be inside a git repository`);
  dataDir = withKbConfig(mkdir('fleet-data'));
  noKbData = mkdir('fleet-data-no-kb');
  fakeHome = mkdir('home');

  dirs.plain = mkdir('plain');

  dirs.noOrigin = mkdir('no-origin');
  git(dirs.noOrigin, ['init', '-q', '.']);

  dirs.repo = mkdir('repo');
  git(dirs.repo, ['init', '-q', '.']);
  git(dirs.repo, ['remote', 'add', 'origin', `https://user:${FAKE_SECRET}@Example.invalid:8443/acme/widgets.git`]);
  dirs.repoSub = mkdir('repo', 'src', 'deep');

  // A parent folder that is itself inside a repository with an origin.
  dirs.outer = mkdir('outer');
  git(dirs.outer, ['init', '-q', '.']);
  git(dirs.outer, ['remote', 'add', 'origin', 'git@example.invalid:acme/outer.git']);
  dirs.outerChild = mkdir('outer', 'projects');

  // A repository whose origin is a local path: valid scope, no repository identity.
  dirs.localOrigin = mkdir('local-origin');
  git(dirs.localOrigin, ['init', '-q', '.']);
  git(dirs.localOrigin, ['remote', 'add', 'origin', path.join(tmp, 'elsewhere.git')]);
});

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// normaliseRepositoryRemote: cases copied from apra-fleet v0.4.6
// tests/knowledge/repository-header.test.ts, so the port stays faithful.
// ---------------------------------------------------------------------------
describe('normaliseRepositoryRemote (fleet v0.4.6 repository-header.ts)', () => {
  const cases = [
    ['https://github.com/Apra-Labs/apra-fleet.git', 'github.com/Apra-Labs/apra-fleet'],
    ['https://github.com/Apra-Labs/apra-fleet/', 'github.com/Apra-Labs/apra-fleet'],
    ['https://github.com/Apra-Labs/apra-fleet.git/', 'github.com/Apra-Labs/apra-fleet'],
    ['HTTPS://GitHub.COM/Apra-Labs/apra-fleet.git', 'github.com/Apra-Labs/apra-fleet'],
    ['  git@github.com:Apra-Labs/apra-fleet.git\n', 'github.com/Apra-Labs/apra-fleet'],
    ['ssh://git@github.com/Apra-Labs/apra-fleet.git', 'github.com/Apra-Labs/apra-fleet'],
    ['ssh://git@github.com:22/Apra-Labs/apra-fleet', 'github.com/Apra-Labs/apra-fleet'],
    ['git://github.com/Apra-Labs/apra-fleet.git', 'github.com/Apra-Labs/apra-fleet'],
    ['https://gitlab.example.com:8443/group/sub/repo.git', 'gitlab.example.com/group/sub/repo'],
    ['https://user:pass@host.example/o/r', 'host.example/o/r'],
    ['https://u:p@ss@github.com/o/r', 'github.com/o/r'],
    ['https://u:p%40ss@github.com/o/r', 'github.com/o/r'],
    ['github.com:o/r', 'github.com/o/r'],
    [`https://github.com/o/r.git?access_token=${FAKE_SECRET}`, 'github.com/o/r'],
    [`https://github.com/o/r.git#${FAKE_SECRET}`, 'github.com/o/r'],
    [`user:${FAKE_SECRET}@github.com:o/r.git`, 'github.com/o/r'],
    ['https://MyOrg@dev.azure.com/MyOrg/My%20Project/_git/MyRepo', 'dev.azure.com/myorg/My%20Project/_git/MyRepo'],
    ['https://MyOrg.visualstudio.com/Proj/_git/Repo', 'dev.azure.com/myorg/Proj/_git/Repo'],
    ['https://myorg.visualstudio.com/DefaultCollection/Proj/_git/Repo', 'dev.azure.com/myorg/Proj/_git/Repo'],
    ['git@ssh.dev.azure.com:v3/MyOrg/Proj/Repo', 'dev.azure.com/myorg/Proj/_git/Repo'],
    ['ssh://git@ssh.dev.azure.com/v3/MyOrg/Proj/Repo', 'dev.azure.com/myorg/Proj/_git/Repo'],
    ['myorg@vs-ssh.visualstudio.com:v3/myorg/Proj/Repo', 'dev.azure.com/myorg/Proj/_git/Repo'],
    ['https://dev.azure.com/org/My Project/_git/R\u00ebpo', 'dev.azure.com/org/My%20Project/_git/R%C3%ABpo'],
  ];
  for (const [input, expected] of cases) {
    test(`${JSON.stringify(input)} -> ${expected}`, () => {
      assert.equal(normaliseRepositoryRemote(input), expected);
    });
  }

  const none = [
    '', '   ', '/srv/git/repo.git', './relative/repo', 'C:/repos/thing', 'C:\\repos\\thing',
    'file:///srv/git/repo.git', 'ftp://example.com/o/r', 'https://github.com', `https://github.com/${'a'.repeat(600)}`,
    'https://user:pa/ss@github.com/org/repo.git', 'https://host:abc/o/r', 'https://alice:1234/abcd@github.com/o/r',
    'user:p/w@github.com:o/r',
  ];
  for (const input of none) {
    test(`${JSON.stringify(input)} -> undefined`, () => {
      assert.equal(normaliseRepositoryRemote(input), undefined);
    });
  }
});

// ---------------------------------------------------------------------------
// Scope resolution against real git folders (fleet v0.4.6 kb-self.ts).
// ---------------------------------------------------------------------------
describe('resolveScope (fleet v0.4.6 kb-self.ts selectFullSessionFolder/validateSelfFolder)', () => {
  test('a folder in no git repository is not-a-repo (E-SELF-NOT-A-REPO)', () => {
    assert.deepEqual(resolveScope(dirs.plain, realGit), { kind: 'not-a-repo', folder: dirs.plain });
  });

  test('a repository without origin is no-remote (E-SELF-NO-REMOTE)', () => {
    const s = resolveScope(dirs.noOrigin, realGit);
    assert.equal(s.kind, 'no-remote');
  });

  test('a repository with an origin resolves to the normalised remote, credentials and port stripped', () => {
    const s = resolveScope(dirs.repo, realGit);
    assert.equal(s.kind, 'repo');
    assert.equal(s.repository, 'example.invalid/acme/widgets');
    assert.equal(s.folder, dirs.repo);
  });

  test('a subfolder scopes to the whole repository (rootRepoTopLevel, no ceiling)', () => {
    const s = resolveScope(dirs.repoSub, realGit);
    assert.equal(s.kind, 'repo');
    assert.equal(s.repository, 'example.invalid/acme/widgets');
    assert.equal(fs.realpathSync.native(s.folder), fs.realpathSync.native(dirs.repo));
  });

  test('a parent folder that is itself inside a repository scopes silently to that outer repository', () => {
    const s = resolveScope(dirs.outerChild, realGit);
    assert.equal(s.kind, 'repo');
    assert.equal(s.repository, 'example.invalid/acme/outer');
  });

  test('a local-path origin is a valid scope with no repository identity', () => {
    const s = resolveScope(dirs.localOrigin, realGit);
    assert.equal(s.kind, 'repo');
    assert.equal(s.repository, undefined);
  });

  test('a missing folder is unknown', () => {
    assert.deepEqual(resolveScope(path.join(tmp, 'does-not-exist'), realGit), { kind: 'unknown' });
  });

  test('git that cannot run or times out gives unknown, never not-a-repo', () => {
    const unavailable = () => ({ ok: false, unavailable: true });
    assert.deepEqual(resolveScope(dirs.repo, unavailable), { kind: 'unknown' });
    let call = 0;
    const originTimesOut = (folder, args, opts) => (++call === 1 ? realGit(folder, args, opts) : unavailable());
    assert.deepEqual(resolveScope(dirs.repo, originTimesOut), { kind: 'unknown' });
  });
});

describe('runGit', () => {
  test('a command that overruns the timeout is reported unavailable', () => {
    // node stands in for a hung git.
    const r = runGit(process.execPath, tmp, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 });
    assert.deepEqual(r, { ok: false, unavailable: true });
  });

  test('a missing executable is reported unavailable', () => {
    assert.deepEqual(runGit(path.join(tmp, 'no-such-git.exe'), tmp, ['--version']), { ok: false, unavailable: true });
    assert.deepEqual(runGit(undefined, tmp, ['--version']), { ok: false, unavailable: true });
  });

  test('git exiting non-zero is a plain no', () => {
    assert.deepEqual(runGit(GIT, dirs.plain, ['rev-parse', '--show-toplevel']), { ok: false });
  });

  test('on Windows git is taken only from absolute PATH entries, never the cwd', () => {
    const planted = mkdir('planted');
    fs.writeFileSync(path.join(planted, 'git.exe'), 'not git');
    assert.equal(findGit({ PATH: `.;relative\\dir;"${planted}"` }, 'win32'), path.join(planted, 'git.exe'));
    assert.equal(findGit({ PATH: '.;relative\\dir' }, 'win32'), undefined);
    assert.equal(findGit({ PATH: '' }, 'linux'), 'git');
  });
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
describe('renderContext', () => {
  const repoScope = { kind: 'repo', folder: 'C:\\work\\widgets', repository: 'example.invalid/acme/widgets' };

  test('a resolved scope gets the header, the scope line and all six rules, under the cap', () => {
    const text = renderContext(repoScope);
    assert.ok(text.startsWith(`[fleet-kb rules v${RULES_VERSION} | plugin ${PLUGIN_VERSION} | needs apra-fleet 0.4.6+]`));
    assert.match(text, /KB scope for this session: example\.invalid\/acme\/widgets \(repository folder C:\/work\/widgets\)/);
    for (const n of [1, 2, 3, 4, 5, 6]) assert.match(text, new RegExp(`^${n}\\. `, 'm'));
    assert.match(text, /confidence \["CONFIRMED","INFERRED"\] and limit 5/);
    assert.match(text, /Never call kb_promote yourself/);
    assert.match(text, /does not change any promotions your task's own instructions ask you to list/);
    assert.doesNotMatch(text, /Read-only tasks/);
    assert.ok(text.length <= MAX_CHARS, `${text.length} chars`);
  });

  test('no-scope cases carry no rules, so they cannot prompt failing kb calls', () => {
    const notRepo = renderContext({ kind: 'not-a-repo', folder: '/home/u/work' });
    assert.match(notRepo, /E-SELF-NOT-A-REPO/);
    assert.match(notRepo, /never git init/);
    assert.doesNotMatch(notRepo, /^1\. /m);
    // One short line: it lands in every session opened outside a repository.
    assert.equal(notRepo.split('\n').length, 1);
    assert.ok(notRepo.length < 200, `${notRepo.length} chars`);
    const noRemote = renderContext({ kind: 'no-remote', folder: '/home/u/work/r' });
    assert.match(noRemote, /E-SELF-NO-REMOTE/);
    assert.doesNotMatch(noRemote, /^1\. /m);
    assert.equal(renderContext({ kind: 'unknown' }), '');
  });

  test('scope-only mode prints the header and scope line only', () => {
    const text = renderContext(repoScope, { mode: 'scope-only' });
    assert.equal(text.split('\n').length, 2);
    assert.ok(text.startsWith(`[fleet-kb scope | plugin ${PLUGIN_VERSION} | needs apra-fleet 0.4.6+]`));
    assert.doesNotMatch(text, /rules/); // it names no rules when none follow
    assert.match(text, /KB scope for this session/);
  });

  test('over the cap, whole rules are dropped from the end and rules 1-3 are kept', () => {
    const full = renderContext(repoScope);
    const text = renderContext(repoScope, { cap: full.length - 1 });
    assert.ok(text.length < full.length);
    assert.match(text, /^3\. /m);
    assert.match(text, /rules shortened to fit/);
    assert.doesNotMatch(text, /^6\. /m);
  });

  test('a maximal repository identity and a long folder still fit the cap', () => {
    const long = { kind: 'repo', folder: `C:\\${'x'.repeat(250)}`, repository: `example.invalid/${'a'.repeat(490)}` };
    const text = renderContext(long);
    assert.ok(text.length <= MAX_CHARS, `${text.length} chars`);
    assert.match(text, /^3\. /m);
  });

  test('the rule wording is pinned to RULES_VERSION', () => {
    // Changing any rule text changes this hash: bump RULES_VERSION, then update the pin.
    const text = renderContext({ kind: 'repo', folder: '/r', repository: 'h/o/r' });
    const rules = text.split('\n').slice(2).join('\n');
    const hash = crypto.createHash('sha256').update(rules).digest('hex').slice(0, 16);
    assert.deepEqual({ RULES_VERSION, hash }, { RULES_VERSION: 2, hash: PINNED_RULES_HASH });
  });
});
const PINNED_RULES_HASH = 'd924d0560fff02f8';

// ---------------------------------------------------------------------------
// The hook as Claude Code runs it: stdin JSON in, hook JSON out, exit 0.
// ---------------------------------------------------------------------------
describe('hook process', () => {
  test('prints a SessionStart hook JSON object with the scope and rules', () => {
    const r = runHook(JSON.stringify({ cwd: dirs.repo, source: 'startup', session_id: 's' }));
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(parsed), ['hookSpecificOutput']);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart');
    const ctx = parsed.hookSpecificOutput.additionalContext;
    assert.match(ctx, /KB scope for this session: example\.invalid\/acme\/widgets/);
    assert.ok(ctx.length <= MAX_CHARS);
  });

  test('never prints the raw origin URL or its credentials', () => {
    const r = runHook(JSON.stringify({ cwd: dirs.repo }));
    assert.doesNotMatch(r.stdout, new RegExp(FAKE_SECRET));
    assert.doesNotMatch(r.stdout, /user:|8443|https?:\/\//);
  });

  test('a non-repository folder gets the warning', () => {
    const r = runHook(JSON.stringify({ cwd: dirs.plain, source: 'resume' }));
    assert.equal(r.status, 0);
    assert.match(contextOf(r.stdout), /KB scope: none, not a git repository.*E-SELF-NOT-A-REPO/s);
  });

  test('CLAUDE_PROJECT_DIR wins over a cwd that drifted', () => {
    const r = runHook(JSON.stringify({ cwd: dirs.plain }), { env: cleanEnv({ CLAUDE_PROJECT_DIR: dirs.repo }) });
    assert.match(contextOf(r.stdout), /example\.invalid\/acme\/widgets/);
  });

  test('FLEET_KB_HOOK=off and APRA_FLEET_KB_RULES=off print nothing', () => {
    for (const extra of [{ FLEET_KB_HOOK: 'off' }, { FLEET_KB_HOOK: 'OFF' }, { FLEET_KB_HOOK: '0' }, { APRA_FLEET_KB_RULES: 'off' }]) {
      const r = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv(extra) });
      assert.equal(r.status, 0, JSON.stringify(extra));
      assert.equal(r.stdout, '', JSON.stringify(extra));
    }
  });

  test('FLEET_KB_HOOK=scope-only prints the scope without rules', () => {
    const r = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ FLEET_KB_HOOK: 'scope-only' }) });
    const ctx = contextOf(r.stdout);
    assert.match(ctx, /KB scope for this session/);
    assert.doesNotMatch(ctx, /^1\. /m);
  });

  test('garbage or empty stdin falls back to the process cwd and still exits 0', () => {
    for (const stdin of ['not json{', '', '[1,2]', 'null']) {
      const r = runHook(stdin, { cwd: dirs.repo });
      assert.equal(r.status, 0, JSON.stringify(stdin));
      assert.match(contextOf(r.stdout), /example\.invalid\/acme\/widgets/, JSON.stringify(stdin));
    }
  });

  test('no git on PATH prints nothing and exits 0', () => {
    const env = cleanEnv();
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    env[key] = mkdir('empty-path');
    const r = runHook(JSON.stringify({ cwd: dirs.repo }), { env });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  test('no fleet data dir on this machine prints nothing', () => {
    const r = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ APRA_FLEET_DATA_DIR: path.join(tmp, 'no-fleet') }) });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  test('a cwd that does not exist prints nothing', () => {
    const r = runHook(JSON.stringify({ cwd: path.join(tmp, 'gone') }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  test('a non-interactive session (claude -p, Agent SDK) gets nothing unless FLEET_KB_HEADLESS=on', () => {
    for (const ep of ['sdk-cli', 'sdk-ts', 'sdk-py']) {
      const r = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ CLAUDE_CODE_ENTRYPOINT: ep }) });
      assert.equal(r.status, 0, ep);
      assert.equal(r.stdout, '', ep);
    }
    const forced = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', FLEET_KB_HEADLESS: 'on' }) });
    assert.match(contextOf(forced.stdout), /^2\. Recall/m);
    const interactive = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ CLAUDE_CODE_ENTRYPOINT: 'cli' }) });
    assert.match(contextOf(interactive.stdout), /^2\. Recall/m);
    assert.equal(skipHeadless({}), false);
    assert.equal(skipHeadless({ CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }), false);
    assert.equal(skipHeadless({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', FLEET_KB_HEADLESS: 'off' }), true);
  });

  test('stdin left open does not hold the session: the hook goes on with empty input', async () => {
    assert.equal(STDIN_TIMEOUT_MS, 2000);
    const child = spawn(process.execPath, [HOOK], { env: cleanEnv(), cwd: dirs.repo, windowsHide: true });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stdin.write('{"cwd": '); // partial input, never closed
    const started = Date.now();
    const code = await new Promise((resolve) => {
      const kill = setTimeout(() => { child.kill(); resolve('killed'); }, 8000);
      child.on('exit', (c) => { clearTimeout(kill); resolve(c); });
    });
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 8000);
    assert.match(contextOf(out), /example\.invalid\/acme\/widgets/); // fell back to the process cwd
  });

  test('a running apra-fleet below 0.4.6 gets one line and no rules', () => {
    const data = mkdir('fleet-data-old');
    // This test process stands in for the running server: its pid is alive.
    fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ pid: process.pid, port: 1, version: 'v0.4.5_abc123' }));
    const r = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ APRA_FLEET_DATA_DIR: data }) });
    const ctx = contextOf(r.stdout);
    assert.equal(ctx.split('\n').length, 1);
    assert.match(ctx, /apra-fleet v0\.4\.5_abc123 is running; .*need apra-fleet 0\.4\.6 or later/);
    assert.doesNotMatch(ctx, /Recall|KB scope/);
    for (const version of ['v0.4.6_abc123', 'v0.4.10', '0.5.0', 'v0.0.0-unknown', 42]) {
      fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ pid: process.pid, version }));
      assert.equal(fleetTooOld(data), undefined, String(version));
    }
    fs.writeFileSync(path.join(data, 'server.json'), 'not json');
    assert.equal(fleetTooOld(data), undefined);
  });

  test('a server.json left behind by a server that is no longer running is not trusted', () => {
    const data = mkdir('fleet-data-stale');
    fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ pid: deadPid(), port: 1, version: 'v0.4.5_abc123' }));
    assert.equal(fleetTooOld(data), undefined);
    const ctx = contextOf(runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ APRA_FLEET_DATA_DIR: data }) }).stdout);
    assert.match(ctx, /^KB scope for this session: /m);
    assert.match(ctx, /^2\. Recall/m);
    assert.doesNotMatch(ctx, /is running/);
    // No usable pid: no proof the server runs. 0 and negative pids would signal process groups.
    for (const pid of [undefined, null, 0, -1, -process.pid, 1.5, String(process.pid), Number.MAX_SAFE_INTEGER + 2]) {
      fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ pid, version: 'v0.4.5_abc123' }));
      assert.equal(fleetTooOld(data), undefined, String(pid));
    }
  });

  test('pidAlive: this process is alive, an exited one is not', () => {
    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(deadPid()), false);
    // A process of another user answers EPERM and is alive: System (4) on Windows, init (1) elsewhere.
    assert.equal(pidAlive(process.platform === 'win32' ? 4 : 1), true);
  });

  test('versions compare numerically per part, ignoring a leading v and a _<build> suffix', () => {
    assert.deepEqual(parseFleetVersion('v0.4.10_9f1e2d'), [0, 4, 10]);
    assert.deepEqual(parseFleetVersion('0.4.9'), [0, 4, 9]);
    assert.equal(parseFleetVersion('v0.0.0-unknown'), undefined);
    const dir = mkdir('fleet-data-cmp');
    fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ pid: process.pid, version: 'v0.3.99' }));
    assert.equal(fleetTooOld(dir), 'v0.3.99');
  });

  test('buildOutput with a git that times out prints nothing', () => {
    const out = build({ cwd: dirs.repo }, cleanEnv(), { git: () => ({ ok: false, unavailable: true }) });
    assert.equal(out, '');
  });

  test('stdin that is a terminal is not waited for', async () => {
    const touched = () => { throw new Error('a terminal stdin must not be read'); };
    const tty = { isTTY: true, setEncoding: touched, on: touched, destroy: touched };
    const started = Date.now();
    assert.deepEqual(await readStdin(tty, 60_000), {});
    assert.ok(Date.now() - started < 1000);
  });
});

describe('packaging', () => {
  test('PLUGIN_VERSION matches plugin.json', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8'));
    assert.equal(manifest.version, PLUGIN_VERSION);
    assert.equal(manifest.license, 'Apache-2.0');
  });

  test('hooks.json runs the script on startup, resume, clear and compact, relative to the plugin root', () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8'));
    const [entry] = hooks.hooks.SessionStart;
    assert.deepEqual(entry.matcher.split('|').sort(), ['clear', 'compact', 'resume', 'startup']);
    assert.equal(entry.hooks[0].command, 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs"');
  });

  test('hookMode reads the opt-out variables', () => {
    assert.equal(hookMode({}), 'full');
    assert.equal(hookMode({ FLEET_KB_HOOK: 'no' }), 'off');
    assert.equal(hookMode({ FLEET_KB_HOOK: 'scope-only' }), 'scope-only');
    assert.equal(hookMode({ APRA_FLEET_KB_RULES: 'OFF' }), 'off');
  });
});

// ---------------------------------------------------------------------------
// The skill must serve every fleet build from 0.4.6 on without a change.
// ---------------------------------------------------------------------------
describe('skill (version-neutral)', () => {
  const skill = fs.readFileSync(path.join(PLUGIN, 'skills', 'kb', 'SKILL.md'), 'utf8');

  test('the description, which every session carries, stays one short sentence', () => {
    const description = /^description: "(.*)"$/m.exec(skill)[1];
    assert.ok(description.length <= 150, `${description.length} chars`);
    assert.match(description, /knowledge bank/);
    assert.match(description, /kb_\*/);
  });

  // The reason words of E-KB-HTTP-AUTH: four from fleet 0.4.6, three added later
  // (KbHttpAuthReason in src/services/knowledge/http-provider.ts).
  const AUTH_REASONS = ['missing', 'expired', 'unreadable', 'rejected', 'policy-deny', 'member-not-allowed', 'live-secret-failed'];

  function authReasonRows() {
    const section = skill.split('### E-KB-HTTP-AUTH reasons')[1];
    assert.ok(section, 'the skill has an E-KB-HTTP-AUTH reasons section');
    const table = section.split('\n## ')[0];
    return table.split('\n')
      .map((line) => line.match(/^\| \d+ \| `([a-z-]+)` \| (.*) \| (.*) \|$/))
      .filter(Boolean)
      .map(([, reason, meaning, fix]) => ({ reason, meaning, fix }));
  }

  test('the E-KB-HTTP-AUTH table lists exactly the seven reasons, each with a meaning and a fix', () => {
    const rows = authReasonRows();
    assert.deepEqual(rows.map((r) => r.reason).sort(), [...AUTH_REASONS].sort());
    for (const r of rows) {
      assert.ok(r.meaning.trim().length > 10, `${r.reason} has a meaning`);
      assert.ok(r.fix.trim().length > 10, `${r.reason} has a fix`);
    }
  });

  test('auth fixes use only commands valid on every build that raises the reason', () => {
    const fixes = authReasonRows().map((r) => r.fix).join('\n');
    // `--persist -y` is accepted by 0.4.6 and by later builds (where persistent is the default).
    assert.match(fixes, /apra-fleet secret --set NAME --persist -y/);
    assert.doesNotMatch(fixes, /--persist:false/);
  });

  test('the skill keeps 0.4.6 as the minimum and never keys advice on a later version number', () => {
    assert.match(skill, /Requires apra-fleet 0\.4\.6 or later/);
    // The one allowed later number is the worked example of how to compare versions.
    const example = '0.4.10 is later than 0.4.9';
    assert.ok(skill.includes(example));
    assert.doesNotMatch(skill.replace(example, ''), /0\.4\.(?:[7-9]|\d\d)|0\.(?:[5-9]|\d\d)\.\d/);
  });

  test('later-build features are conditioned on what the session can observe', () => {
    assert.match(skill, /`apra-fleet kb-setup --help`/);
    assert.match(skill, /on fleet builds\s+that have it, `provision_kb_auth`/);
    assert.match(skill, /`kb_capabilities` reports a `semantic` field/);
    assert.match(skill, /`E-KB-OFF` \| Member sessions only/);
    assert.match(skill, /Never put a secret, token, credential or personal data in a `kb_query`/);
  });
});

// ---------------------------------------------------------------------------
// Interim marketplace copy versus apra-fleet's built-in copy.
// ---------------------------------------------------------------------------
describe('entry guard', () => {
  test('the hook runs when started through a symlink or junction to its folder', () => {
    const link = path.join(tmp, 'linked-hooks');
    fs.symlinkSync(path.dirname(HOOK), link, process.platform === 'win32' ? 'junction' : 'dir');
    const r = spawnSync(process.execPath, [path.join(link, 'session-start.mjs')], {
      input: JSON.stringify({ cwd: dirs.repo }), env: cleanEnv(), cwd: tmp, encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    assert.equal(r.status, 0);
    assert.match(contextOf(r.stdout), /^KB scope for this session: /m);
  });
});

describe('Antigravity CLI format (installed by apra-fleet as an agy SessionStart hook)', () => {
  const steps = (out) => JSON.parse(out).injectSteps;
  test('says the scope and all six rules, as an injectSteps system message, from the input cwd', () => {
    const out = build({ cwd: dirs.repo, hookEventName: 'SessionStart' }, cleanEnv(), {}, 'agy');
    assert.equal(steps(out).length, 1);
    const text = steps(out)[0].systemMessage.systemMessage;
    assert.match(text, /^KB scope for this session: example\.invalid\/acme\/widgets/m);
    for (let n = 1; n <= 6; n++) assert.match(text, new RegExp(`^${n}\\. `, 'm'));
    assert.doesNotMatch(text, /shortened/);
    assert.ok(text.length <= MAX_CHARS, `${text.length} chars`);
    // agy calls MCP tools by server and tool name; it has no mcp__ names.
    assert.match(text.split('\n')[0], /MCP server apra-fleet, for example its tool kb_query/);
    assert.doesNotMatch(text, /claude|mcp__|\/fleet-kb:/i);
  });

  test('the rules also come with the built-in copy and a server that sends them: agy does not show those to the model', () => {
    const home = mkdir('home-agy-builtin');
    const dir = builtinPluginsDir(home);
    const data = withKbConfig(mkdir('fleet-data-agy-server'));
    fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ pid: process.pid, version: 'v0.4.7', sendsKbRules: true }));
    const out = build({ cwd: dirs.repo }, cleanEnv({ APRA_FLEET_DATA_DIR: data }), { home, pluginRoot: path.join(dir, 'fleet-kb') }, 'agy');
    assert.match(steps(out)[0].systemMessage.systemMessage, /^2\. Recall/m);
  });

  test('says the scope only when the rules are turned off', () => {
    const data = withKbConfig(mkdir('fleet-data-agy-off'));
    fs.writeFileSync(path.join(data, 'knowledge', 'usage-rules-off'), '');
    for (const env of [cleanEnv({ APRA_FLEET_DATA_DIR: data }), cleanEnv({ FLEET_KB_HOOK: 'scope-only' })]) {
      const text = steps(build({ cwd: dirs.repo }, env, {}, 'agy'))[0].systemMessage.systemMessage;
      assert.match(text, /^\[fleet-kb scope /);
      assert.match(text, /^KB scope for this session: /m);
      assert.doesNotMatch(text, /^[1-6]\. /m);
    }
  });

  test('falls back to workspacePaths, and its no-scope warnings name no client', () => {
    const text = steps(build({ workspacePaths: [dirs.plain] }, cleanEnv(), {}, 'agy'))[0].systemMessage.systemMessage;
    assert.match(text, /E-SELF-NOT-A-REPO/);
    assert.match(text, /open the agent CLI in a repository/);
    assert.doesNotMatch(text, /claude/i);
  });

  test('off switches and a missing fleet data dir still silence it', () => {
    assert.equal(build({ cwd: dirs.repo }, cleanEnv({ FLEET_KB_HOOK: 'off' }), {}, 'agy'), '');
    assert.equal(build({ cwd: dirs.repo }, cleanEnv({ APRA_FLEET_DATA_DIR: path.join(tmp, 'absent') }), {}, 'agy'), '');
  });

  test('says nothing on an install with no KB config, unless scope-only asks for the line', () => {
    const env = cleanEnv({ APRA_FLEET_DATA_DIR: noKbData });
    for (const cwd of [dirs.repo, dirs.plain, dirs.noOrigin]) assert.equal(build({ cwd }, env, {}, 'agy'), '', cwd);
    const asked = steps(build({ cwd: dirs.repo }, { ...env, FLEET_KB_HOOK: 'scope-only' }, {}, 'agy'));
    assert.match(asked[0].systemMessage.systemMessage, /^KB scope for this session: /m);
  });

  test('a parent folder of repositories gets the repo_folder line, then the rules, when the server takes it', () => {
    const data = withKbConfig(mkdir('fleet-data-agy-repo-folder'));
    fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ pid: process.pid, version: 'v0.4.7', kb_repo_folder: true }));
    const cwd = parentOfRepos('agy-parent');
    const say = (folder, extra = {}) => build({ cwd: folder }, cleanEnv({ APRA_FLEET_DATA_DIR: data, ...extra }), {}, 'agy');
    const textOf = (out) => steps(out)[0].systemMessage.systemMessage;
    const text = textOf(say(cwd));
    assert.match(text, /pass repo_folder \(its folder\)[^\n]*\n1\. /);
    for (let n = 1; n <= 6; n++) assert.equal(text.match(new RegExp(`^${n}\\. `, 'gm'))?.length, 1);
    assert.doesNotMatch(text, /shortened/);
    assert.ok(text.length <= MAX_CHARS, `${text.length} chars`);
    // No repository below: the old line alone. Dispatched: nothing.
    const empty = textOf(say(mkdir('agy-parent-empty')));
    assert.match(empty, /skip them/);
    assert.doesNotMatch(empty, /^1\. /m);
    assert.equal(say(cwd, { APRA_FLEET_DISPATCHED: '1' }), '');
    // Rules turned off, by the switch or by the file: the line alone.
    const lineOnly = (out) => { assert.match(textOf(out), /pass repo_folder/); assert.equal(textOf(out).split('\n').length, 1); };
    lineOnly(say(cwd, { FLEET_KB_HOOK: 'scope-only' }));
    fs.writeFileSync(path.join(data, 'knowledge', 'usage-rules-off'), '');
    lineOnly(say(cwd));
  });

  test('says nothing in a session apra-fleet dispatched, unless FLEET_KB_HEADLESS=on', () => {
    const marked = { APRA_FLEET_DISPATCHED: '1' };
    assert.equal(build({ cwd: dirs.repo }, cleanEnv(marked), {}, 'agy'), '');
    assert.equal(build({ cwd: dirs.plain }, cleanEnv(marked), {}, 'agy'), ''); // no warning either
    assert.equal(build({ cwd: dirs.repo }, cleanEnv({ ...marked, FLEET_KB_HOOK: 'scope-only' }), {}, 'agy'), '');
    const forced = steps(build({ cwd: dirs.repo }, cleanEnv({ ...marked, FLEET_KB_HEADLESS: 'on' }), {}, 'agy'));
    assert.match(forced[0].systemMessage.systemMessage, /^2\. Recall/m);
    const r = spawnSync(process.execPath, [HOOK, '--format=agy'], { input: JSON.stringify({ cwd: dirs.repo }), env: cleanEnv(marked), cwd: tmp, encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.deepEqual([r.status, r.stdout], [0, '']);
  });

  test('skips the Claude Code headless check and the version gate (installed only on builds past 0.4.6)', () => {
    const data = withKbConfig(mkdir('fleet-data-agy-old'));
    fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ pid: process.pid, version: 'v0.4.5' }));
    const env = cleanEnv({ APRA_FLEET_DATA_DIR: data, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
    assert.equal(build({ cwd: dirs.repo }, env), ''); // the claude format honours both
    const text = steps(build({ cwd: dirs.repo }, env, {}, 'agy'))[0].systemMessage.systemMessage;
    assert.match(text, /^KB scope for this session: example\.invalid\/acme\/widgets/m);
  });

  test('the hook process honours --format=agy', () => {
    const r = spawnSync(process.execPath, [HOOK, '--format=agy'], { input: JSON.stringify({ cwd: dirs.repo }), env: cleanEnv(), cwd: tmp, encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.equal(r.status, 0);
    assert.match(steps(r.stdout)[0].systemMessage.systemMessage, /^KB scope for this session: /m);
  });
});

// A folder in no repository, with a repository `depth` folders below it (a .git entry is what counts).
function parentOfRepos(name, depth = 1) {
  const dir = mkdir(name);
  mkdir(name, 'notes');
  mkdir(name, ...Array(depth - 1).fill('group'), 'widgets', '.git');
  return dir;
}

describe('repo_folder: a session opened in a parent folder of repositories', () => {
  const line = (cwd, info, env = {}) => {
    const data = withKbConfig(fs.mkdtempSync(path.join(tmp, 'fleet-data-rf-')));
    if (info) fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ pid: process.pid, version: 'v0.4.7', ...info }));
    return contextOf(build({ cwd }, cleanEnv({ APRA_FLEET_DATA_DIR: data, ...env })));
  };
  const takesIt = { kb_repo_folder: true };
  const HINT = /To use a repository below it, pass repo_folder \(its folder\)/;

  test('says to pass repo_folder, in one short line, also when scope-only', () => {
    for (const [cwd, env] of [[parentOfRepos('rf-one')], [parentOfRepos('rf-two', 2)], [parentOfRepos('rf-scope'), { FLEET_KB_HOOK: 'scope-only' }]]) {
      const text = line(cwd, takesIt, env);
      assert.match(text, HINT);
      assert.doesNotMatch(text, /skip them/);
      assert.equal(text.split('\n').length, 1);
      assert.ok(text.length < 200, `${text.length} chars`);
    }
  });

  test('keeps the old line for a server that does not say so, or is not running', () => {
    const cwd = parentOfRepos('rf-old');
    for (const info of [undefined, {}, { kb_repo_folder: 'yes' }, { ...takesIt, pid: deadPid() }]) {
      const text = line(cwd, info);
      assert.doesNotMatch(text, /repo_folder/);
      assert.match(text, /skip them, never git init\. For the KB, open Claude Code in a repository/);
    }
  });

  test('keeps the old line when no repository is below, and the scope line inside one', () => {
    const none = mkdir('rf-none');
    mkdir('rf-none', 'a', 'b');
    mkdir('rf-none', 'node_modules', '.git');
    assert.match(line(none, takesIt), /skip them/);
    assert.match(line(dirs.repo, takesIt), /^KB scope for this session: /m);
    assert.doesNotMatch(line(dirs.repo, takesIt), /repo_folder/);
  });

  test('the search stops at its limits and then does not claim there is none', () => {
    const wide = mkdir('rf-wide');
    for (let i = 0; i < 4; i++) mkdir('rf-wide', `d${i}`);
    assert.equal(mayHoldRepository(wide), false);
    assert.equal(mayHoldRepository(wide, { maxFolders: 3, maxMs: 5000 }), true);
    assert.equal(mayHoldRepository(wide, { maxFolders: 300, maxMs: -1 }), true);
    assert.equal(mayHoldRepository(path.join(tmp, 'absent')), false);
  });

  test('slow reads of folders that hold only files stop at the time limit too', () => {
    const slow = mkdir('rf-slow');
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(mkdir('rf-slow', `d${i}`), 'file.txt'), '');
    const real = fs.readdirSync;
    const reads = [];
    let took;
    let text;
    fs.readdirSync = (...args) => {
      reads.push(Date.now());
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      return real(...args);
    };
    try {
      const start = Date.now();
      assert.equal(mayHoldRepository(slow), true); // 61 reads would take 3 s and find none
      took = Date.now() - start;
      assert.ok(reads.at(-1) - start <= 400, `last read began after ${reads.at(-1) - start} ms`);
      text = line(slow, takesIt);
    } finally {
      fs.readdirSync = real;
    }
    assert.ok(took < 1500, `${took} ms`);
    assert.match(text, HINT); // conditional wording: true with or without a repository below
  });
});

describe('server instructions (sent by apra-fleet to every interactive session)', () => {
  test('stay under the cap with every rule, and name no client or plugin command', () => {
    const text = serverInstructions();
    assert.ok(text.length <= SERVER_INSTRUCTIONS_MAX, `${text.length} chars`);
    assert.equal(SERVER_INSTRUCTIONS_MAX, 2000);
    assert.match(text, /^6\. Never call kb_promote/m);
    assert.doesNotMatch(text, /shortened/);
    assert.doesNotMatch(text, /claude|codex|copilot|gemini|antigravity|opencode|mcp__|\/fleet-kb:/i);
    assert.match(text, /the fleet-kb skill/);
    assert.match(text, /In a folder of repositories, pass repo_folder on each call/);
  });

  test('carry the same rules as the hook: only the instructions file and skill names differ', () => {
    const hook = kbRules();
    const server = kbRules({ instructionsFile: 'X', skill: 'Y' });
    assert.deepEqual(server.core.slice(1), hook.core.slice(1));
    assert.deepEqual(server.optional.slice(0, -1), hook.optional.slice(0, -1));
    const hookText = renderContext({ kind: 'repo', folder: '/r', repository: 'h/o/r' });
    for (const rule of hook.core.slice(1)) assert.ok(hookText.includes(rule));
    for (const rule of hook.core.slice(1)) assert.ok(serverInstructions().includes(rule));
  });

  test('a tight cap drops optional rules first and says so', () => {
    const text = serverInstructions(1600);
    assert.ok(text.length <= 1600);
    assert.match(text, /^3\. Capture/m);
    assert.match(text, /rules shortened to fit; the fleet-kb skill has all of them/);
  });
});

// These tests lay out the folders apra-fleet installs and check what each copy
// of the hook prints beside the other. They do not prove what apra-fleet
// installs, or that Claude Code runs one copy or both.
describe('marketplace copy beside the copy apra-fleet installs', () => {
  // Claude Code's user settings under `home`, as `claude plugin enable|disable` leave them.
  function setEnabled(home, value) {
    const file = claudeSettingsFile({}, home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ enabledPlugins: { 'fleet-status@apra-fleet-local': true, [BUILTIN_ID]: value } }));
  }
  function layBuiltin(home, { listed = true, enabled = true } = {}) {
    if (enabled !== undefined) setEnabled(home, enabled);
    const dir = builtinPluginsDir(home);
    fs.mkdirSync(path.join(dir, 'fleet-kb', '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fleet-kb', '.claude-plugin', 'plugin.json'), '{"name":"fleet-kb"}');
    fs.writeFileSync(path.join(dir, '.claude-plugin', 'marketplace.json'), JSON.stringify({
      name: 'apra-fleet-local',
      plugins: [{ name: 'fleet-status', source: './fleet-status' }, ...(listed ? [{ name: 'fleet-kb', source: './fleet-kb' }] : [])],
    }));
    return path.join(dir, 'fleet-kb');
  }
  const interimRoot = () => path.join(tmp, 'claude', 'plugins', 'cache', 'apra', 'fleet-kb', '0.1.0');

  test('the copy under apra-fleet\'s claude-plugins folder, or from its marketplace cache, is the built-in one', () => {
    const home = mkdir('home-role');
    assert.equal(isBuiltinCopy(path.join(builtinPluginsDir(home), 'fleet-kb'), home), true);
    assert.equal(isBuiltinCopy(path.join(tmp, 'claude', 'plugins', 'cache', 'apra-fleet-local', 'fleet-kb', '0.1.0'), home), true);
    assert.equal(isBuiltinCopy(interimRoot(), home), false);
    assert.equal(isBuiltinCopy(PLUGIN, home), false);
  });

  test('built-in presence needs the plugin folder and a marketplace entry naming it', () => {
    const home = mkdir('home-presence');
    assert.equal(builtinInstalled(home), false);
    layBuiltin(home, { listed: false });
    assert.equal(builtinInstalled(home), false);
    layBuiltin(home);
    assert.equal(builtinInstalled(home), true);
    fs.writeFileSync(path.join(builtinPluginsDir(home), '.claude-plugin', 'marketplace.json'), 'not json');
    assert.equal(builtinInstalled(home), false);
  });

  test('only the interim copy, and only when the built-in one is installed and enabled, says it can be removed', () => {
    const home = mkdir('home-notice');
    const env = cleanEnv();
    assert.equal(interimNotice(interimRoot(), home, env), undefined);
    const builtinRoot = layBuiltin(home);
    assert.equal(interimNotice(interimRoot(), home, env), INTERIM_NOTICE);
    assert.equal(interimNotice(builtinRoot, home, env), undefined);
    setEnabled(home, false);
    assert.equal(interimNotice(interimRoot(), home, env), undefined);
    assert.match(INTERIM_NOTICE, /apra-fleet's built-in fleet-kb is active; you can uninstall fleet-kb@apra/);
  });

  test('with the built-in copy installed, the interim copy prints only the notice; the built-in copy prints the scope and no rules', () => {
    const home = mkdir('home-output');
    const interimAlone = contextOf(build({ cwd: dirs.repo }, cleanEnv(), { pluginRoot: interimRoot(), home }));
    assert.match(interimAlone, /^2\. Recall/m); // no built-in copy: the hook is the only source of the rules
    const builtinRoot = layBuiltin(home);
    for (const cwd of [dirs.repo, dirs.plain]) {
      assert.equal(contextOf(build({ cwd }, cleanEnv(), { pluginRoot: interimRoot(), home })), INTERIM_NOTICE);
    }
    const builtinCache = path.join(tmp, 'claude', 'plugins', 'cache', 'apra-fleet-local', 'fleet-kb', '0.1.0');
    for (const pluginRoot of [builtinRoot, builtinCache]) {
      const text = contextOf(build({ cwd: dirs.repo }, cleanEnv(), { pluginRoot, home }));
      assert.match(text, /^KB scope for this session: /m);
      assert.doesNotMatch(text, /^[1-6]\. /m);
      assert.ok(!text.includes(INTERIM_NOTICE));
    }
  });

  test('no KB config: the server sends no rules, so the built-in copy prints nothing and the marketplace copy prints them itself', () => {
    const home = mkdir('home-no-kb');
    const env = cleanEnv({ APRA_FLEET_DATA_DIR: noKbData });
    assert.equal(kbConfigured(noKbData), false);
    assert.equal(kbConfigured(dataDir), true);
    const fullRules = (what) => assert.match(contextOf(build({ cwd: dirs.repo }, env, { pluginRoot: interimRoot(), home })), /^2\. Recall/m, what);
    fullRules('marketplace copy alone');
    const builtinRoot = layBuiltin(home);
    const builtinCache = path.join(tmp, 'claude', 'plugins', 'cache', 'apra-fleet-local', 'fleet-kb', '0.1.0');
    for (const pluginRoot of [builtinRoot, builtinCache]) {
      for (const cwd of [dirs.repo, dirs.plain, dirs.noOrigin]) assert.equal(build({ cwd }, env, { pluginRoot, home }), '', cwd);
      const asked = contextOf(build({ cwd: dirs.repo }, { ...env, FLEET_KB_HOOK: 'scope-only' }, { pluginRoot, home }));
      assert.match(asked, /^KB scope for this session: /m);
      assert.doesNotMatch(asked, /^[1-6]\. /m);
    }
    fullRules('built-in copy enabled');
    setEnabled(home, false);
    fullRules('built-in copy not enabled');
  });

  test('no built-in copy, but a running server that sends the rules: the marketplace copy says the scope only', () => {
    const home = mkdir('home-server-only');
    const data = withKbConfig(mkdir('fleet-data-server-only'));
    const text = () => contextOf(build({ cwd: dirs.repo }, cleanEnv({ APRA_FLEET_DATA_DIR: data }), { pluginRoot: interimRoot(), home }));
    const server = (info) => fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify(info));
    server({ pid: process.pid, version: 'v0.4.7', sendsKbRules: true });
    assert.match(text(), /^KB scope for this session: /m);
    assert.doesNotMatch(text(), /^[1-6]\. /m);
    server({ pid: process.pid, version: 'v0.4.6' }); // a build that sends none
    assert.match(text(), /^2\. Recall/m);
    server({ pid: deadPid(), version: 'v0.4.7', sendsKbRules: true }); // left behind by a crash
    assert.match(text(), /^2\. Recall/m);
  });

  test('knowledge/usage-rules-off: no copy prints the rules, with or without a KB config', () => {
    const home = mkdir('home-rules-off');
    const builtinRoot = path.join(builtinPluginsDir(home), 'fleet-kb');
    for (const data of [withKbConfig(mkdir('fleet-data-off')), mkdir('fleet-data-off-no-kb')]) {
      fs.mkdirSync(path.join(data, 'knowledge'), { recursive: true });
      fs.writeFileSync(path.join(data, 'knowledge', 'usage-rules-off'), '');
      const env = cleanEnv({ APRA_FLEET_DATA_DIR: data });
      const text = contextOf(build({ cwd: dirs.repo }, env, { pluginRoot: interimRoot(), home }));
      assert.match(text, /^KB scope for this session: /m);
      assert.doesNotMatch(text, /^[1-6]\. /m);
      assert.doesNotMatch(build({ cwd: dirs.repo }, env, { pluginRoot: builtinRoot, home }), /Recall/);
    }
  });

  test('built-in files present but not enabled: the interim copy says the scope, and no rules since the server sends them', () => {
    const home = mkdir('home-disabled');
    const builtinRoot = layBuiltin(home, { enabled: false });
    assert.equal(builtinEnabled(cleanEnv(), home), false);
    assert.equal(serverSendsRules(interimRoot(), home, dataDir), true);
    const settingsCases = {
      disabled: () => setEnabled(home, false),
      'not listed': () => fs.writeFileSync(claudeSettingsFile({}, home), JSON.stringify({ enabledPlugins: {} })),
      'not json': () => fs.writeFileSync(claudeSettingsFile({}, home), '{ not json'),
      'enabledPlugins not an object': () => fs.writeFileSync(claudeSettingsFile({}, home), JSON.stringify({ enabledPlugins: 'yes' })),
      'value not true': () => setEnabled(home, 'true'),
      missing: () => fs.rmSync(claudeSettingsFile({}, home)),
    };
    for (const [name, apply] of Object.entries(settingsCases)) {
      apply();
      const text = contextOf(build({ cwd: dirs.repo }, cleanEnv(), { pluginRoot: interimRoot(), home }));
      assert.match(text, /^KB scope for this session: example\.invalid\/acme\/widgets/m, name);
      assert.doesNotMatch(text, /^[1-6]\. /m, name);
      assert.ok(!text.includes(INTERIM_NOTICE), name);
      assert.match(contextOf(build({ cwd: dirs.plain }, cleanEnv(), { pluginRoot: interimRoot(), home })), /E-SELF-NOT-A-REPO/, name);
    }
    assert.equal(builtinRoot, path.join(builtinPluginsDir(home), 'fleet-kb'));
  });

  test('CLAUDE_CONFIG_DIR moves the settings Claude Code reads, and the hook follows it', () => {
    const home = mkdir('home-config-dir');
    layBuiltin(home, { enabled: false });
    const configDir = mkdir('relocated-claude');
    const env = cleanEnv({ CLAUDE_CONFIG_DIR: configDir });
    assert.equal(claudeSettingsFile(env, home), path.join(configDir, 'settings.json'));
    assert.equal(builtinEnabled(env, home), false);
    fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ enabledPlugins: { [BUILTIN_ID]: true } }));
    assert.equal(builtinEnabled(env, home), true);
    assert.equal(contextOf(build({ cwd: dirs.repo }, env, { pluginRoot: interimRoot(), home })), INTERIM_NOTICE);
  });

  test('headless sessions get nothing from either copy, with or without the built-in one', () => {
    const home = mkdir('home-headless');
    const builtinRoot = layBuiltin(home);
    for (const pluginRoot of [interimRoot(), builtinRoot]) {
      assert.equal(build({ cwd: dirs.repo }, cleanEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), { pluginRoot, home }), '', pluginRoot);
    }
    const forced = contextOf(build({ cwd: dirs.repo }, cleanEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', FLEET_KB_HEADLESS: 'on' }), { pluginRoot: builtinRoot, home }));
    assert.match(forced, /^KB scope for this session: /m);
    assert.doesNotMatch(forced, /^[1-6]\. /m);
  });

  test('the hook process finds the built-in copy under the user home and adds the notice', () => {
    const home = mkdir('home-process');
    layBuiltin(home);
    const r = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: interimRoot() }) });
    assert.equal(r.status, 0);
    assert.equal(contextOf(r.stdout), INTERIM_NOTICE);
  });
});
