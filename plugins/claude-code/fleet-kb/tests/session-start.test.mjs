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
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normaliseRepositoryRemote, resolveScope, renderContext, buildOutput, runGit, findGit, hookMode,
  isBuiltinCopy, builtinInstalled, interimNotice, builtinPluginsDir, serverSendsRules,
  kbRules, serverInstructions, SERVER_INSTRUCTIONS_MAX,
  PLUGIN_VERSION, RULES_VERSION, MAX_CHARS, INTERIM_NOTICE,
} from '../hooks/session-start.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(here, '..');
const HOOK = path.join(PLUGIN, 'hooks', 'session-start.mjs');
const FAKE_SECRET = 'NOT_A_REAL_KEY';
const GIT = findGit();

let tmp;
let dataDir;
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
const realGit = (folder, args, opts) => runGit(GIT, folder, args, opts);

// An environment with no inherited session state: the test itself may run inside Claude Code.
function cleanEnv(extra = {}) {
  const env = { ...process.env, APRA_FLEET_DATA_DIR: dataDir, HOME: fakeHome, USERPROFILE: fakeHome, ...extra };
  for (const k of ['CLAUDE_PROJECT_DIR', 'FLEET_KB_HOOK', 'APRA_FLEET_KB_RULES']) if (!(k in extra)) delete env[k];
  return env;
}
function runHook(stdin, { env = cleanEnv(), cwd = tmp } = {}) {
  return spawnSync(process.execPath, [HOOK], { input: stdin, env, cwd, encoding: 'utf8', timeout: 20000, windowsHide: true });
}
function contextOf(stdout) {
  const parsed = JSON.parse(stdout);
  return parsed.hookSpecificOutput.additionalContext;
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-kb-test-'));
  // The scope rule depends on no ancestor of tmp being a git repository.
  assert.equal(runGit(GIT, tmp, ['rev-parse', '--show-toplevel']).ok, false, `${tmp} must not be inside a git repository`);
  dataDir = mkdir('fleet-data');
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
    assert.ok(text.startsWith(`[fleet-kb rules v${RULES_VERSION} | plugin ${PLUGIN_VERSION}]`));
    assert.match(text, /KB scope for this session: example\.invalid\/acme\/widgets \(repository folder C:\/work\/widgets\)/);
    for (const n of [1, 2, 3, 4, 5, 6]) assert.match(text, new RegExp(`^${n}\\. `, 'm'));
    assert.match(text, /confidence \["CONFIRMED","INFERRED"\] and limit 5/);
    assert.match(text, /Never call kb_promote/);
    assert.ok(text.length <= MAX_CHARS, `${text.length} chars`);
  });

  test('no-scope cases carry no rules, so they cannot prompt failing kb calls', () => {
    const notRepo = renderContext({ kind: 'not-a-repo', folder: '/home/u/work' });
    assert.match(notRepo, /E-SELF-NOT-A-REPO/);
    assert.match(notRepo, /do not run git init/);
    assert.doesNotMatch(notRepo, /^1\. /m);
    const noRemote = renderContext({ kind: 'no-remote', folder: '/home/u/work/r' });
    assert.match(noRemote, /E-SELF-NO-REMOTE/);
    assert.doesNotMatch(noRemote, /^1\. /m);
    assert.equal(renderContext({ kind: 'unknown' }), '');
  });

  test('scope-only mode prints the header and scope line only', () => {
    const text = renderContext(repoScope, { mode: 'scope-only' });
    assert.equal(text.split('\n').length, 2);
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
    assert.deepEqual({ RULES_VERSION, hash }, { RULES_VERSION: 1, hash: PINNED_RULES_HASH });
  });
});
const PINNED_RULES_HASH = '566e12997a92811a';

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
    assert.match(contextOf(r.stdout), /KB scope: none\..*E-SELF-NOT-A-REPO/s);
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

  test('buildOutput with a git that times out prints nothing', () => {
    const out = buildOutput({ cwd: dirs.repo }, cleanEnv(), { git: () => ({ ok: false, unavailable: true }) });
    assert.equal(out, '');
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
    assert.doesNotMatch(skill, /0\.4\.(?:[7-9]|\d\d)|0\.(?:[5-9]|\d\d)\.\d/);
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
  test('says the scope only, as an injectSteps system message, from the input cwd', () => {
    const out = buildOutput({ cwd: dirs.repo, hookEventName: 'SessionStart' }, cleanEnv(), {}, 'agy');
    const text = steps(out)[0].systemMessage.systemMessage;
    assert.match(text, /^KB scope for this session: example\.invalid\/acme\/widgets/m);
    assert.doesNotMatch(text, /^[1-6]\. /m);
    assert.doesNotMatch(text, /claude/i);
  });

  test('falls back to workspacePaths, and its no-scope warnings name no client', () => {
    const text = steps(buildOutput({ workspacePaths: [dirs.plain] }, cleanEnv(), {}, 'agy'))[0].systemMessage.systemMessage;
    assert.match(text, /E-SELF-NOT-A-REPO/);
    assert.match(text, /open the agent CLI inside the repository/);
    assert.doesNotMatch(text, /claude/i);
  });

  test('off switches and a missing fleet data dir still silence it', () => {
    assert.equal(buildOutput({ cwd: dirs.repo }, cleanEnv({ FLEET_KB_HOOK: 'off' }), {}, 'agy'), '');
    assert.equal(buildOutput({ cwd: dirs.repo }, cleanEnv({ APRA_FLEET_DATA_DIR: path.join(tmp, 'absent') }), {}, 'agy'), '');
  });

  test('the hook process honours --format=agy', () => {
    const r = spawnSync(process.execPath, [HOOK, '--format=agy'], { input: JSON.stringify({ cwd: dirs.repo }), env: cleanEnv(), cwd: tmp, encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.equal(r.status, 0);
    assert.match(steps(r.stdout)[0].systemMessage.systemMessage, /^KB scope for this session: /m);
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

describe('interim copy hand-over', () => {
  function layBuiltin(home, { listed = true } = {}) {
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

  test('only the interim copy, and only when the built-in one is installed, asks for its own removal', () => {
    const home = mkdir('home-notice');
    assert.equal(interimNotice(interimRoot(), home), undefined);
    const builtinRoot = layBuiltin(home);
    assert.equal(interimNotice(interimRoot(), home), INTERIM_NOTICE);
    assert.equal(interimNotice(builtinRoot, home), undefined);
    assert.match(INTERIM_NOTICE, /claude plugin uninstall fleet-kb@apra$/);
  });

  test('the notice keeps the scope, is not dropped by the cap, and appears in the no-scope warning too', () => {
    const home = mkdir('home-output');
    layBuiltin(home);
    const withScope = contextOf(buildOutput({ cwd: dirs.repo }, cleanEnv(), { pluginRoot: interimRoot(), home }));
    assert.ok(withScope.includes(INTERIM_NOTICE));
    assert.match(withScope, /^KB scope for this session: example\.invalid\/acme\/widgets/m);
    const capped = renderContext({ kind: 'repo', folder: '/r', repository: 'h/o/r' }, { notice: INTERIM_NOTICE, cap: 1200 });
    assert.ok(capped.includes(INTERIM_NOTICE));
    const warn = contextOf(buildOutput({ cwd: dirs.plain }, cleanEnv(), { pluginRoot: interimRoot(), home }));
    assert.ok(warn.includes(INTERIM_NOTICE));
    const builtin = contextOf(buildOutput({ cwd: dirs.repo }, cleanEnv(), { pluginRoot: path.join(builtinPluginsDir(home), 'fleet-kb'), home }));
    assert.ok(!builtin.includes(INTERIM_NOTICE));
  });

  test('once apra-fleet sends the rules as server instructions, the hook says the scope but never the rules', () => {
    const home = mkdir('home-dedupe');
    const interimAlone = contextOf(buildOutput({ cwd: dirs.repo }, cleanEnv(), { pluginRoot: interimRoot(), home }));
    assert.match(interimAlone, /^2\. Recall/m); // an older apra-fleet: the hook is the only source of the rules
    const builtinRoot = layBuiltin(home);
    assert.equal(serverSendsRules(interimRoot(), home), true);
    const builtinCache = path.join(tmp, 'claude', 'plugins', 'cache', 'apra-fleet-local', 'fleet-kb', '0.1.0');
    assert.equal(serverSendsRules(builtinCache, mkdir('home-empty')), true);
    for (const pluginRoot of [interimRoot(), builtinRoot]) {
      const text = contextOf(buildOutput({ cwd: dirs.repo }, cleanEnv(), { pluginRoot, home }));
      assert.match(text, /^KB scope for this session: /m);
      assert.doesNotMatch(text, /^[1-6]\. /m);
    }
  });

  test('the hook process finds the built-in copy under the user home and adds the notice', () => {
    const home = mkdir('home-process');
    layBuiltin(home);
    const r = runHook(JSON.stringify({ cwd: dirs.repo }), { env: cleanEnv({ HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: interimRoot() }) });
    assert.equal(r.status, 0);
    assert.ok(contextOf(r.stdout).includes(INTERIM_NOTICE));
  });
});
