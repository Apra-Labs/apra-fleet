/**
 * The member-side half of provision_kb_auth, through the real built CLI (node
 * dist/index.js), with APRA_FLEET_DATA_DIR pointed at a per-test temp dir:
 *  - `secret --set NAME --persist --expires-at <time|none> -y`, value on stdin;
 *  - `kb-setup --remote <url> --token-ref NAME`, against a KB stub server here.
 * Plus the E-KB-HTTP-AUTH remediation on a member install. Requires `npm run build`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile, spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { clearMemberInstallMarker, writeMemberInstallMarker } from '../src/cli/install-guard.js';
import { KbHttpAuthError } from '../src/services/knowledge/http-provider.js';
import { buildPushSecretCommand } from '../src/services/provision-kb.js';

const CLI = path.resolve(__dirname, '..', 'dist', 'index.js');
const TOKEN = `kb-member-CANARY-${Date.now().toString(36)}`;
const NAME = 'KB_TOKEN';

let sandbox: string;
let dataDir: string;
let server: http.Server | null;
let serverToken: string;
let requests: Array<{ url?: string; auth?: string }>;
/** What the stub answers a request with the right token. */
let acceptedStatus: number;
const savedDataDir = process.env.APRA_FLEET_DATA_DIR;

// Each test spawns several CLI processes (about 1 s each, more under load).
vi.setConfig({ testTimeout: 60_000 });

interface Run { code: number | null; stdout: string; stderr: string }

/** Async, so the stub KB server in this process can answer while the CLI runs. */
function cli(args: string[], input = '', cwd = sandbox): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { env: { ...process.env, APRA_FLEET_DATA_DIR: dataDir }, cwd, timeout: 60_000, encoding: 'utf-8' },
      (err, stdout, stderr) => resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0, stdout, stderr }));
    child.stdin?.end(input);
  });
}

function record(name = NAME): Record<string, unknown> | undefined {
  const file = path.join(dataDir, 'credentials.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')).credentials[name] : undefined;
}

const kbConfigPath = () => path.join(dataDir, 'knowledge', 'config.json');
const lastJson = (r: Run) => JSON.parse(r.stdout.trim().split(/\r?\n/).pop()!);

async function startKb(): Promise<string> {
  server = http.createServer((req, res) => {
    requests.push({ url: req.url, auth: req.headers.authorization });
    const ok = req.headers.authorization === `Bearer ${serverToken}`;
    res.writeHead(ok ? acceptedStatus : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? { l1_results: [], l2_expanded: [] } : { error: 'Invalid token', code: 'UNAUTHORIZED' }));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function setSecret(value = TOKEN, ...extra: string[]): Promise<Run> {
  return cli(['secret', '--set', NAME, '--persist', ...extra, '-y'], `${value}\n`);
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-member-cli-'));
  dataDir = path.join(sandbox, 'data');
  fs.mkdirSync(dataDir);
  process.env.APRA_FLEET_DATA_DIR = dataDir;
  server = null;
  serverToken = TOKEN;
  acceptedStatus = 200;
  requests = [];
});

afterEach(async () => {
  clearMemberInstallMarker();
  if (savedDataDir === undefined) delete process.env.APRA_FLEET_DATA_DIR;
  else process.env.APRA_FLEET_DATA_DIR = savedDataDir;
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('secret --set --expires-at (real CLI)', () => {
  it('stores the given expiry, and a second push replaces it rather than keeping the first', async () => {
    const t1 = new Date(Date.now() + 3_600_000).toISOString();
    const t2 = new Date(Date.now() + 7_200_000).toISOString();
    expect((await setSecret(TOKEN, '--expires-at', t1)).code).toBe(0);
    expect(record()?.expiresAt).toBe(t1);
    expect((await setSecret(`${TOKEN}-2`, '--expires-at', t2)).code).toBe(0);
    expect(record()?.expiresAt).toBe(t2);
    expect(record()).toMatchObject({ network_policy: 'allow', allowedMembers: '*' });
  });

  it('none clears a stored expiry', async () => {
    await setSecret(TOKEN, '--expires-at', new Date(Date.now() + 3_600_000).toISOString());
    expect(record()?.expiresAt).toBeDefined();
    expect((await setSecret(TOKEN, '--expires-at', 'none')).code).toBe(0);
    expect(record()?.expiresAt).toBeUndefined();
  });

  it('policy flags: --allow with --deny, --members with no value, and either with --persist:false are refused, storing nothing', async () => {
    const cases: Array<[string[], string]> = [
      [['--persist', '--allow', '--deny'], '--allow and --deny cannot be combined'],
      [['--persist', '--members'], '--members needs a value'],
      [['--persist', '--members', '--allow'], '--members needs a value'],
      [['--persist:false', '--allow'], 'cannot be combined with --persist:false'],
      [['--persist:false', '--members', '*'], 'cannot be combined with --persist:false'],
    ];
    for (const [flags, message] of cases) {
      const r = await cli(['secret', '--set', NAME, ...flags, '-y'], `${TOKEN}\n`);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(message);
    }
    expect(record()).toBeUndefined();
  });

  it('a time without a zone, a past time, or --persist:false is refused and stores nothing', async () => {
    for (const extra of [['--expires-at', '2099-01-01T00:00:00'], ['--expires-at', '2000-01-01T00:00:00Z']]) {
      const r = await setSecret(TOKEN, ...extra);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('--expires-at');
    }
    const noPersist = await cli(['secret', '--set', NAME, '--persist:false', '--expires-at', 'none', '-y'], `${TOKEN}\n`);
    expect(noPersist.code).toBe(1);
    expect(noPersist.stderr).toContain('--expires-at cannot be combined with --persist:false');
    expect(record()).toBeUndefined();
  });
});

describe('the push command, run by the member shell for real', () => {
  /** A stand-in for <home>/.apra-fleet/bin/apra-fleet that runs this build's CLI. */
  function wrapper(): string {
    if (process.platform === 'win32') {
      const file = path.join(sandbox, 'apra-fleet.cmd');
      fs.writeFileSync(file, `@"${process.execPath}" "${CLI}" %*\r\n`);
      return file;
    }
    const file = path.join(sandbox, 'apra-fleet');
    fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
    return file;
  }

  function runMember(command: string): Promise<Run> {
    const enc = /^powershell -EncodedCommand (\S+)$/.exec(command);
    const [file, args] = enc ? ['powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc[1]]] : ['/bin/sh', ['-c', command]];
    return new Promise((resolve) => {
      execFile(file, args, { env: { ...process.env, APRA_FLEET_DATA_DIR: dataDir }, cwd: sandbox, timeout: 60_000, encoding: 'utf-8' },
        (err, stdout, stderr) => resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0, stdout, stderr }));
    });
  }

  const targetOs = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';

  it('stores the staged value with its expiry, removes the staged file, and passes a failure exit code on', async () => {
    // A record already on the member, made deny and scoped there: the push resets it to allow, all members.
    await setSecret('old-value');
    expect((await cli(['secret', '--update', NAME, '--deny', '--members', 'someone-else'])).code).toBe(0);
    expect(record()).toMatchObject({ network_policy: 'deny', allowedMembers: ['someone-else'] });
    const staged = path.join(sandbox, 'staged-token');
    fs.writeFileSync(staged, TOKEN);
    const exp = new Date(Date.now() + 3_600_000).toISOString();
    // The record is the member user's own: refused, unchanged, staged file removed.
    const refusedPush = await runMember(buildPushSecretCommand(wrapper(), NAME, exp, staged, targetOs, undefined));
    expect(refusedPush.code).toBe(1);
    expect(lastJson(refusedPush)).toMatchObject({ error: 'member-secret-exists', secret: NAME });
    expect(fs.existsSync(staged)).toBe(false);
    expect(record()).toMatchObject({ network_policy: 'deny', allowedMembers: ['someone-else'] });
    expect(record()?.provisioned).toBeUndefined();
    fs.writeFileSync(staged, TOKEN);
    // overwrite replaces it, and marks it as pushed.
    const ok = await runMember(buildPushSecretCommand(wrapper(), NAME, exp, staged, targetOs, undefined, true));
    expect(ok.code).toBe(0);
    expect(fs.existsSync(staged)).toBe(false);
    expect(record()?.expiresAt).toBe(exp);
    expect(record()).toMatchObject({ network_policy: 'allow', allowedMembers: '*', provisioned: true });
    // A later push (no overwrite) replaces a pushed record.
    fs.writeFileSync(staged, TOKEN);
    expect((await runMember(buildPushSecretCommand(wrapper(), NAME, exp, staged, targetOs, undefined))).code).toBe(0);
    // The stored value is the staged one: the KB server accepts it.
    const url = await startKb();
    expect(lastJson(await cli(['kb-setup', '--remote', url, '--token-ref', NAME])).verification).toBe('verified');

    fs.writeFileSync(staged, TOKEN);
    const bad = await runMember(buildPushSecretCommand(wrapper(), NAME, '2000-01-01T00:00:00Z', staged, targetOs, undefined));
    expect(bad.code).toBe(1);
    expect(fs.existsSync(staged)).toBe(false);
    expect(`${bad.stdout}${bad.stderr}`).toContain('--expires-at');

    // A hand-typed set takes the record over: the marker goes, and the next push is refused.
    await setSecret('mine-now');
    expect(record()?.provisioned).toBeUndefined();
    fs.writeFileSync(staged, TOKEN);
    expect((await runMember(buildPushSecretCommand(wrapper(), NAME, exp, staged, targetOs, undefined))).code).toBe(1);
  }, 60_000);

  it('--overwrite needs --provisioned, and --provisioned needs a persistent record', async () => {
    const a = await cli(['secret', '--set', NAME, '--overwrite', '-y'], `${TOKEN}\n`);
    expect(a.code).toBe(1);
    expect(a.stderr).toContain('--overwrite only applies with --provisioned');
    const b = await cli(['secret', '--set', NAME, '--persist:false', '--provisioned', '-y'], `${TOKEN}\n`);
    expect(b.code).toBe(1);
    expect(b.stderr).toContain('--provisioned cannot be combined with --persist:false');
  });

  // POSIX form under a real sh; on Windows through Git for Windows' bash, skipped if absent.
  const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const bash = process.platform === 'win32' ? (fs.existsSync(gitBash) ? gitBash : null) : '/bin/sh';
  const toPosix = (p: string) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/') : p);

  it.skipIf(!bash)('POSIX: a shell hung up on mid-push still removes the staged file', async () => {
    const staged = path.join(sandbox, 'staged-hup');
    fs.writeFileSync(staged, TOKEN);
    const slow = path.join(sandbox, 'slow-fleet');
    fs.writeFileSync(slow, '#!/bin/sh\nsleep 4\n', { mode: 0o755 });
    const command = buildPushSecretCommand(toPosix(slow), NAME, null, toPosix(staged), 'linux', undefined);
    const driver = 'sh -c "$PUSH_CMD" & p=$!; sleep 1; kill -HUP $p; wait $p; echo "rc=$?"';
    const r = await new Promise<Run>((resolve) => {
      execFile(bash!, ['-c', driver], { env: { ...process.env, PUSH_CMD: command }, cwd: sandbox, timeout: 30_000, encoding: 'utf-8' },
        (err, stdout, stderr) => resolve({ code: err ? 1 : 0, stdout, stderr }));
    });
    expect(r.stdout).toContain('rc=129');
    expect(fs.existsSync(staged)).toBe(false);
  }, 60_000);
});

describe('kb-setup (real CLI)', () => {
  it('writes the config with the secret reference, checks it with one KB call, and installs no git hook', async () => {
    const url = await startKb();
    await setSecret();
    // A repository that can carry a KB identity, so a hook would be installed if one were asked for.
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(repo);
    expect(spawnSync('git', ['init', '-q'], { cwd: repo }).status).toBe(0);
    expect(spawnSync('git', ['remote', 'add', 'origin', 'https://example.test/org/repo.git'], { cwd: repo }).status).toBe(0);
    fs.rmSync(path.join(repo, '.git', 'hooks'), { recursive: true, force: true });
    fs.mkdirSync(path.join(repo, '.git', 'hooks'));
    const r = await cli(['kb-setup', '--remote', url, '--token-ref', NAME], '', repo);
    expect(r.code).toBe(0);
    expect(lastJson(r)).toEqual({ kbSetup: 'written', previous: 'missing', verification: 'verified' });
    expect(JSON.parse(fs.readFileSync(kbConfigPath(), 'utf-8'))).toMatchObject({ provider: 'http', url, token_ref: `{{secret.${NAME}}}` });
    expect(requests).toEqual([{ url: '/api/kb/query?limit=1', auth: `Bearer ${TOKEN}` }]);
    expect(fs.readdirSync(path.join(repo, '.git', 'hooks'))).toEqual([]);
    expect(`${r.stdout}${r.stderr}`).not.toContain(TOKEN);
  });

  it('--check reports what the config is, with no secret, no KB call and no write', async () => {
    const url = 'http://127.0.0.1:9';
    const check = async (remote: string) => lastJson(await cli(['kb-setup', '--remote', remote, '--token-ref', NAME, '--check']));
    expect(await check(url)).toEqual({ check: 'missing' });
    expect(fs.existsSync(kbConfigPath())).toBe(false);
    fs.mkdirSync(path.dirname(kbConfigPath()), { recursive: true });
    fs.writeFileSync(kbConfigPath(), JSON.stringify({ provider: 'http', url, token_ref: `{{secret.${NAME}}}` }));
    expect(await check(url)).toEqual({ check: 'match' });
    expect(await check('http://127.0.0.1:8')).toEqual({ check: 'other-remote' });
    fs.writeFileSync(kbConfigPath(), JSON.stringify({ provider: 'sqlite' }));
    expect(await check(url)).toEqual({ check: 'not-http' });
    expect(JSON.parse(fs.readFileSync(kbConfigPath(), 'utf-8'))).toEqual({ provider: 'sqlite' });
    fs.writeFileSync(kbConfigPath(), '{}'); // install wrote it to keep the KB rules: it chooses no KB
    expect(await check(url)).toEqual({ check: 'missing' });
  });

  it('--keep goes ahead over an empty config', async () => {
    const url = await startKb();
    await setSecret();
    fs.mkdirSync(path.dirname(kbConfigPath()), { recursive: true });
    fs.writeFileSync(kbConfigPath(), '{}');
    const r = await cli(['kb-setup', '--remote', url, '--token-ref', NAME, '--keep']);
    expect(lastJson(r)).toEqual({ kbSetup: 'written', previous: 'missing', verification: 'verified' });
    expect(JSON.parse(fs.readFileSync(kbConfigPath(), 'utf-8'))).toMatchObject({ provider: 'http', url });
  });

  it('--keep refuses, in the writing process, a config set up for something else and writes only when there is none', async () => {
    const url = await startKb();
    await setSecret();
    fs.mkdirSync(path.dirname(kbConfigPath()), { recursive: true });
    const other = { provider: 'http', url: 'http://127.0.0.1:1', token_ref: `{{secret.${NAME}}}` };
    fs.writeFileSync(kbConfigPath(), JSON.stringify(other));
    const kept = await cli(['kb-setup', '--remote', url, '--token-ref', NAME, '--keep']);
    expect(kept.code).toBe(1);
    expect(lastJson(kept)).toEqual({ error: 'kept', check: 'other-remote' });
    expect(JSON.parse(fs.readFileSync(kbConfigPath(), 'utf-8'))).toEqual(other);
    fs.rmSync(kbConfigPath());
    const written = await cli(['kb-setup', '--remote', url, '--token-ref', NAME, '--keep']);
    expect(lastJson(written)).toEqual({ kbSetup: 'written', previous: 'missing', verification: 'verified' });
  });

  it('an existing matching config is left alone, and a config for another remote is replaced', async () => {
    const url = await startKb();
    await setSecret();
    await cli(['kb-setup', '--remote', url, '--token-ref', NAME]);
    const before = fs.statSync(kbConfigPath()).mtimeMs;
    await new Promise((r) => setTimeout(r, 50));
    const again = await cli(['kb-setup', '--remote', `${url}/`, '--token-ref', NAME]);
    expect(lastJson(again)).toEqual({ kbSetup: 'unchanged', verification: 'verified' });
    expect(fs.statSync(kbConfigPath()).mtimeMs).toBe(before);
    fs.writeFileSync(kbConfigPath(), JSON.stringify({ provider: 'http', url: 'http://127.0.0.1:1', token_ref: `{{secret.${NAME}}}` }));
    const moved = await cli(['kb-setup', '--remote', url, '--token-ref', NAME]);
    expect(lastJson(moved)).toEqual({ kbSetup: 'written', previous: 'other-remote', verification: 'verified' });
  });

  it('a token the server refuses is reported as rejected, an unreachable server as unreachable', async () => {
    const url = await startKb();
    serverToken = 'something-else';
    await setSecret();
    expect(lastJson(await cli(['kb-setup', '--remote', url, '--token-ref', NAME])).verification).toBe('rejected');
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    expect(lastJson(await cli(['kb-setup', '--remote', url, '--token-ref', NAME])).verification).toBe('unreachable');
  });

  it('a deny secret is refused like the kb_setup tool: nothing written, and refused again once a matching config exists', async () => {
    const url = await startKb();
    await setSecret();
    expect((await cli(['secret', '--update', NAME, '--deny'])).code).toBe(0);
    const r = await cli(['kb-setup', '--remote', url, '--token-ref', NAME]);
    expect(r.code).toBe(1);
    expect(lastJson(r)).toEqual({ error: 'refused' });
    expect(r.stderr).toContain('network_policy=deny');
    expect(fs.existsSync(kbConfigPath())).toBe(false);
    fs.mkdirSync(path.dirname(kbConfigPath()), { recursive: true });
    fs.writeFileSync(kbConfigPath(), JSON.stringify({ provider: 'http', url, token_ref: `{{secret.${NAME}}}` }));
    expect((await cli(['kb-setup', '--remote', url, '--token-ref', NAME])).code).toBe(1);
    expect(requests).toHaveLength(0);
  });

  it('a server that accepts the token but has no KB route (a wrong --remote) is unverified, not verified', async () => {
    const url = await startKb();
    acceptedStatus = 404;
    await setSecret();
    expect(lastJson(await cli(['kb-setup', '--remote', url, '--token-ref', NAME])).verification).toBe('unverified');
  });

  /** fleet's own kb-server on a free port, started in `cwd` (its project is that folder's slug). */
  async function startRealKb(cwd: string, tokenFile: string): Promise<{ url: string; stop: () => Promise<void> }> {
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const serverData = path.join(sandbox, 'kb-server-data');
    fs.mkdirSync(serverData, { recursive: true });
    const kb = spawn(process.execPath, [CLI, 'kb-server', '--port', String(port), '--token-file', tokenFile, '--db', path.join(sandbox, 'kb.sqlite')],
      { env: { ...process.env, APRA_FLEET_DATA_DIR: serverData }, cwd, stdio: ['ignore', 'ignore', 'pipe'] });
    // Wait for the exit: on Windows a live process holds its cwd (in the sandbox) open.
    const stop = async () => {
      const exited = new Promise<void>((r) => { if (kb.exitCode !== null) r(); else kb.once('exit', () => r()); });
      kb.kill();
      await exited;
    };
    try {
      await new Promise<void>((resolve, reject) => {
        kb.stderr!.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
        kb.on('exit', (code) => reject(new Error(`kb-server exited ${code}`)));
      });
    } catch (err) {
      await stop();
      throw err;
    }
    return { url: `http://127.0.0.1:${port}`, stop };
  }

  it('against the real kb-server (--token-file): verified, then rejected once its token changes', async () => {
    const tokenFile = path.join(sandbox, 'kb.token');
    fs.writeFileSync(tokenFile, TOKEN);
    // Started in the CLI's own folder, so both derive the same project slug (X-KB-Project).
    const kb = await startRealKb(sandbox, tokenFile);
    try {
      await setSecret();
      expect(lastJson(await cli(['kb-setup', '--remote', kb.url, '--token-ref', NAME]))).toEqual({ kbSetup: 'written', previous: 'missing', verification: 'verified' });
      fs.writeFileSync(tokenFile, `${TOKEN}-rotated`);
      // Wait until the server has re-read the file (it polls it) and refuses
      // the old token, instead of guessing how long that takes.
      const oldTokenStatus = () => new Promise<number>((resolve) => {
        const req = http.get(`${kb.url}/api/kb/query?query=zz`, { headers: { Authorization: `Bearer ${TOKEN}` } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', () => resolve(0));
      });
      // Polled every 250 ms for at most 15 s: well under the server's 100
      // requests a minute rate limit.
      const rotatedBy = Date.now() + 15_000;
      while ((await oldTokenStatus()) !== 401 && Date.now() < rotatedBy) await new Promise((r) => setTimeout(r, 250));
      expect(await oldTokenStatus()).toBe(401);
      expect(lastJson(await cli(['kb-setup', '--remote', kb.url, '--token-ref', NAME]))).toEqual({ kbSetup: 'unchanged', verification: 'rejected' });
    } finally {
      await kb.stop();
    }
  });

  it('--project-dir: a kb-server serving a repo verifies a CLI run from another folder (as provision_kb_auth runs it over SSH)', async () => {
    const tokenFile = path.join(sandbox, 'kb.token');
    fs.writeFileSync(tokenFile, TOKEN);
    const repo = path.join(sandbox, 'work-repo');
    fs.mkdirSync(repo);
    expect(spawnSync('git', ['init', '-q'], { cwd: repo }).status).toBe(0);
    expect(spawnSync('git', ['remote', 'add', 'origin', 'https://example.test/org/kb-project.git'], { cwd: repo }).status).toBe(0);
    const login = path.join(sandbox, 'login');
    fs.mkdirSync(login);
    const kb = await startRealKb(repo, tokenFile);
    try {
      await setSecret();
      // From the login folder alone the server sees another project (409): not verified.
      expect(lastJson(await cli(['kb-setup', '--remote', kb.url, '--token-ref', NAME], '', login))).toEqual({ kbSetup: 'written', previous: 'missing', verification: 'unverified' });
      expect(lastJson(await cli(['kb-setup', '--remote', kb.url, '--token-ref', NAME, '--project-dir', repo], '', login))).toEqual({ kbSetup: 'unchanged', verification: 'verified' });
      const missing = await cli(['kb-setup', '--remote', kb.url, '--token-ref', NAME, '--project-dir', path.join(sandbox, 'no-such-folder')], '', login);
      expect(missing.code).toBe(1);
      expect(lastJson(missing)).toEqual({ error: 'refused' });
      expect(missing.stderr).toContain('--project-dir');
    } finally {
      await kb.stop();
    }
  });

  it('an expired secret is refused, also when the config already names it', async () => {
    const url = await startKb();
    // Stored first, so the refusal below is for an expired secret, not a missing
    // one. The CLI refuses a date already past, so the expiry must outlast the
    // CLI run: start with 4 s and, only when a slow runner let that date pass
    // during the run, try again with a longer one.
    let expiry = 0;
    let stored: { code: number | null } | undefined;
    for (const aheadMs of [4000, 15_000, 40_000]) {
      expiry = Date.now() + aheadMs;
      stored = await setSecret(TOKEN, '--expires-at', new Date(expiry).toISOString());
      if (stored.code === 0 || Date.now() < expiry) break;
    }
    expect(stored!.code).toBe(0);
    expect(record()?.expiresAt).toBe(new Date(expiry).toISOString());
    fs.mkdirSync(path.dirname(kbConfigPath()), { recursive: true });
    fs.writeFileSync(kbConfigPath(), JSON.stringify({ provider: 'http', url, token_ref: `{{secret.${NAME}}}` }));
    await new Promise((r) => setTimeout(r, Math.max(0, expiry - Date.now()) + 300));
    const r = await cli(['kb-setup', '--remote', url, '--token-ref', NAME]);
    expect(r.code).toBe(1);
    expect(lastJson(r)).toEqual({ error: 'refused' });
    expect(requests).toHaveLength(0);
  }, 120_000);

  it('a missing secret is refused', async () => {
    const url = await startKb();
    const r = await cli(['kb-setup', '--remote', url, '--token-ref', NAME]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('does not exist');
  });
});

describe('E-KB-HTTP-AUTH remediation', () => {
  it('on a member install it says renewal comes from the orchestrator, not to set the secret by hand', () => {
    writeMemberInstallMarker('0.4.5');
    const onMember = new KbHttpAuthError(NAME, 'rejected', 'p');
    expect(onMember.remediation).toContain('renewed from the orchestrator');
    expect(onMember.remediation).not.toContain('secret --set');
    clearMemberInstallMarker();
    expect(new KbHttpAuthError(NAME, 'rejected', 'p').remediation).toContain(`apra-fleet secret --set ${NAME} (the next KB call`);
  });
});
