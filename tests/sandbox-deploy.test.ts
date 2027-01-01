import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  safeSandboxId,
  valuesFilePath,
  sandboxRootPath,
  parseValues,
  serializeValues,
  writeValues,
  readValues,
  allocatePorts,
  isPidAlive,
  init,
  teardown,
  up,
  teardownRecorded,
  writeRecord,
  readRecord,
  recordPath,
  NO_RECORD_TEXT,
  getJson,
  lostPortRace,
  SandboxDeployError,
  foreignSandboxMembers,
  // @ts-expect-error -- plain .mjs helper, no type declarations
} from '../scripts/sandbox-deploy.mjs';

// deploy.md's "## Sandbox Deploy" lifecycle (scripts/sandbox-deploy.mjs):
// the values-file discovery channel, the pid-checked teardown order, and
// init's stale-sandbox self-heal -- all against throwaway homes under
// os.tmpdir() and OS-assigned ports, never the real HOME. The live path
// (`up`: real dist/index.js + serve.mjs) is exercised at the end only when
// dist/index.js exists (CI builds before `npm test`).
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI = path.join(REPO_ROOT, 'scripts', 'sandbox-deploy.mjs');

function mkHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-deploy-test-'));
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

// A stand-in "server": answers GET /health and /api/health with a pid of the
// caller's choosing, so teardown's identity check can be driven both ways.
const FAKE_SERVER = `
const http = require('node:http');
const [port, pidToReport] = process.argv.slice(1);
const pid = pidToReport === 'self' ? process.pid : Number(pidToReport);
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', pid, uptimeSeconds: 1 }));
}).listen(Number(port), '127.0.0.1', () => process.stdout.write('LISTENING\\n'));
`;

interface Fake { child: ChildProcess; pid: number; port: number }
const fakes: Fake[] = [];

function osPort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => resolve(port)); });
  });
}

async function spawnFake(reportPid: 'self' | number): Promise<Fake> {
  const port = await osPort();
  const child = spawn(process.execPath, ['-e', FAKE_SERVER, String(port), String(reportPid)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('fake server did not start')), 5000);
    child.stdout!.on('data', (d: Buffer) => { if (d.toString().includes('LISTENING')) { clearTimeout(t); resolve(); } });
  });
  const fake = { child, pid: child.pid!, port };
  fakes.push(fake);
  return fake;
}

const homes: string[] = [];
// Ports this file deliberately pre-binds to simulate a squatter winning the
// allocate-then-bind race. Released here -- not in a per-test try/finally --
// so a test that fails mid-assertion still can't leak a bound socket into the
// rest of the suite.
const squatters: net.Server[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) { try { f.child.kill('SIGKILL'); } catch { /* gone */ } }
  for (const s of squatters.splice(0)) { try { s.close(); } catch { /* already closed */ } }
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

/** Binds and holds a real OS-assigned port (never a hard-coded literal), the
 *  same way a foreign process that won the allocate-then-bind race would. */
async function squat(): Promise<number> {
  const port = await osPort();
  const srv = net.createServer();
  squatters.push(srv);
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve());
  });
  return port;
}

describe('verify isolation: only the supervisor\'s own backlog member is tolerated', () => {
  const health = { pid: 1, backlogMember: { status: 'ready', name: 'backlog-sandbox', reason: null } };
  it('an empty registry, or one holding only the supervisor\'s own backlog member, is clean', () => {
    expect(foreignSandboxMembers(health, { members: [] })).toEqual([]);
    expect(foreignSandboxMembers(health, { members: [{ name: 'backlog-sandbox' }] })).toEqual([]);
    expect(foreignSandboxMembers(health, [{ name: 'backlog-sandbox' }])).toEqual([]);
  });
  it('any other member is foreign (production registry), even next to the own backlog member', () => {
    const foreign = foreignSandboxMembers(health, { members: [{ name: 'backlog-sandbox' }, { name: 'fleet-win1' }] });
    expect(foreign.map((m: { name: string }) => m.name)).toEqual(['fleet-win1']);
  });
  it('without a backlogMember in /api/health nothing is exempt; an unreadable list is null', () => {
    expect(foreignSandboxMembers({ pid: 1 }, { members: [{ name: 'backlog-sandbox' }] })).toHaveLength(1);
    expect(foreignSandboxMembers(null, { members: [{ name: 'x' }] })).toHaveLength(1);
    expect(foreignSandboxMembers(health, { error: 'boom' })).toBeNull();
    expect(foreignSandboxMembers(health, null)).toBeNull();
  });
});

describe('naming: everything derives from the sprintId alone', () => {
  it('is deterministic, filesystem-safe, and collision-free for ids that sanitize alike', () => {
    const a = safeSandboxId('fleet-sprint/mock-sprint');
    expect(a).toBe(safeSandboxId('fleet-sprint/mock-sprint'));
    expect(a).toMatch(/^fleet-sprint-mock-sprint-[0-9a-f]{8}$/);
    expect(safeSandboxId('fleet-sprint-mock-sprint')).not.toBe(a);
    expect(safeSandboxId('x'.repeat(200)).length).toBeLessThanOrEqual(49);
    expect(() => safeSandboxId('')).toThrow();
  });

  it('puts the values file OUTSIDE the sandbox root, both under the given home', () => {
    const home = path.join(os.tmpdir(), 'h');
    const file = valuesFilePath('a/b', home);
    const root = sandboxRootPath('a/b', home);
    expect(path.dirname(file)).toBe(home);
    expect(root.startsWith(path.join(home, 'tmp', 'fleet-sandbox-'))).toBe(true);
    expect(file.startsWith(root)).toBe(false);
  });
});

describe('values file: flat KEY=value, round-trips without any shell', () => {
  it('parses and serializes, ignoring comments/blank lines and keeping = inside values', () => {
    const text = '# c\n\nA=1\nB=x=y\nBAD\n';
    expect(parseValues(text)).toEqual({ A: '1', B: 'x=y' });
    expect(parseValues(serializeValues({ A: '1', B: 'x=y', EMPTY: '' }))).toEqual({ A: '1', B: 'x=y' });
  });

  it('write/read against a home dir', () => {
    const home = mkHome(); homes.push(home);
    writeValues('s/1', { APRA_FLEET_PORT: '1234' }, home);
    expect(readValues('s/1', home)).toEqual({ APRA_FLEET_PORT: '1234' });
    expect(readValues('s/2', home)).toBeNull();
  });
});

describe('port allocation', () => {
  it('returns two non-adjacent ports and never a reserved production/test port', async () => {
    // 40002 is rejected for being adjacent to 40001: the observed sandbox
    // collision handed back a consecutive pair.
    const seq = [7523, 8787, 18700, 40001, 40001, 40002, 18701, 40010];
    const ports = await allocatePorts(async () => seq.shift()!);
    expect(ports).toEqual({ fleetPort: 40001, supervisorPort: 40010 });
  });

  // apra-fleet-3swo.60/.63: a retry after a bind race excludes not just the
  // exact lost port but its immediate neighbours too (a sweeping foreign
  // process is the most likely next occupant of lostPort +/- 1).
  describe('exclude-adjacency (a lost port also bans its immediate neighbours)', () => {
    it('1. refuses the upper neighbour of an excluded port, returning a pair drawn from later, non-adjacent picks', async () => {
      const seq = [30001, 40001, 40010];
      const ports = await allocatePorts(async () => seq.shift()!, [30000]);
      expect(ports.fleetPort).toBe(40001);
      expect(ports.supervisorPort).toBe(40010);
    });

    it('2. refuses the lower neighbour too (covers an implementation that only checks one side)', async () => {
      const seq = [29999, 40001, 40010];
      const ports = await allocatePorts(async () => seq.shift()!, [30000]);
      expect(ports.fleetPort).toBe(40001);
      expect(ports.supervisorPort).toBe(40010);
    });

    it('3. the exact-match ban still holds', async () => {
      const seq = [30000, 40001, 40010];
      const ports = await allocatePorts(async () => seq.shift()!, [30000]);
      expect(ports.fleetPort).toBe(40001);
      expect(ports.supervisorPort).toBe(40010);
    });

    it('4. the intra-pair rule still holds: a consecutive pair offered with no exclude never comes back adjacent', async () => {
      const seq = [40001, 40002, 40010];
      const ports = await allocatePorts(async () => seq.shift()!);
      expect(Math.abs(ports.fleetPort - ports.supervisorPort)).toBeGreaterThan(1);
      expect(ports).toEqual({ fleetPort: 40001, supervisorPort: 40010 });
    });

    it('6. the 20-attempt cap and its failure mode are unchanged: exhausting every attempt on excluded/adjacent picks still rejects with the same message', async () => {
      // Every pick offered is either the excluded port itself or its upper
      // neighbour -- both must be refused on every one of the 20 attempts,
      // so chosen.length never reaches 2 and the cap's own error fires,
      // asserted on the exact message so a silent change of failure mode
      // (e.g. a different error class, or a hang) is caught.
      await expect(allocatePorts(async () => 30001, [30000])).rejects.toThrow(SandboxDeployError);
      await expect(allocatePorts(async () => 30001, [30000])).rejects.toThrow('could not allocate two free ports');
    });
  });
});

describe('init', () => {
  it('creates root dirs and a values file whose ports are free and distinct', async () => {
    const home = mkHome(); homes.push(home);
    const v = await init('fleet-sprint/x', { home });
    expect(fs.existsSync(path.join(v.SANDBOX_ROOT, 'mcp'))).toBe(true);
    expect(fs.existsSync(path.join(v.SANDBOX_ROOT, 'se'))).toBe(true);
    expect(v.APRA_FLEET_DATA_DIR).toBe(path.join(v.SANDBOX_ROOT, 'mcp'));
    expect(v.FLEET_SE_SWEEP_OWNER_DATA_DIR).toBe(v.SANDBOX_ROOT);
    expect(v.APRA_FLEET_PORT).not.toBe(v.SUPERVISOR_PORT);
    expect(await isPortFree(Number(v.APRA_FLEET_PORT))).toBe(true);
    expect(readValues('fleet-sprint/x', home)).toEqual(v);
  });

  it('self-heals a stale values file (nothing alive) before re-initializing', async () => {
    const home = mkHome(); homes.push(home);
    const stale = await init('s', { home });
    fs.writeFileSync(path.join(stale.SANDBOX_ROOT, 'stale.txt'), 'x');
    const fresh = await init('s', { home });
    expect(fresh.CREATED_AT).not.toBe(stale.CREATED_AT);
    expect(fs.existsSync(path.join(fresh.SANDBOX_ROOT, 'stale.txt'))).toBe(false);
  });
});

describe('teardown', () => {
  it('no values file: nothing to tear down, exit 0 via the CLI', () => {
    const home = mkHome(); homes.push(home);
    const r = spawnSync(process.execPath, [CLI, 'teardown', '--sprint-id', 'none', '--home', home], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('nothing to tear down');
  });

  it('server.json missing: skips straight to directory removal', async () => {
    const home = mkHome(); homes.push(home);
    const v = await init('s', { home });
    const r = await teardown('s', { home });
    expect(r.removed).toBe(true);
    expect(fs.existsSync(v.SANDBOX_ROOT)).toBe(false);
    expect(fs.existsSync(valuesFilePath('s', home))).toBe(false);
  });

  it('kills the recorded pids when they answer /health as themselves, then removes root + values file', async () => {
    const home = mkHome(); homes.push(home);
    const mcp = await spawnFake('self');
    const sup = await spawnFake('self');
    const v = await init('s', { home });
    fs.writeFileSync(path.join(v.APRA_FLEET_DATA_DIR, 'server.json'), JSON.stringify({ pid: mcp.pid, port: mcp.port }));
    writeValues('s', { ...v, APRA_FLEET_PORT: String(mcp.port), MCP_PID: String(mcp.pid), SUPERVISOR_PORT: String(sup.port), SUPERVISOR_PID: String(sup.pid) }, home);
    const r = await teardown('s', { home });
    expect(r.removed).toBe(true);
    expect(isPidAlive(mcp.pid)).toBe(false);
    expect(isPidAlive(sup.pid)).toBe(false);
    expect(fs.existsSync(v.SANDBOX_ROOT)).toBe(false);
    expect(fs.existsSync(valuesFilePath('s', home))).toBe(false);
  }, 30000); // the fake supervisor ignores POST /api/shutdown, so teardown waits its 5s grace before TERM

  it('refuses to kill the recorded MCP_PID when it no longer answers /health as itself (pid reused), and KEEPS the root', async () => {
    const home = mkHome(); homes.push(home);
    // A live process holding the recorded pid but not the sandbox server.
    const reused = await spawnFake(1);
    const v = await init('s', { home });
    writeValues('s', { ...v, MCP_PID: String(reused.pid) }, home);
    await expect(teardown('s', { home })).rejects.toThrow(/not killing a process that may not be ours/);
    expect(isPidAlive(reused.pid)).toBe(true);
    expect(fs.existsSync(valuesFilePath('s', home))).toBe(true);
  }, 30000);

  it('refuses to kill a squatter: server.json names a live pid that is neither ours nor answering as itself, and KEEPS the root', async () => {
    const home = mkHome(); homes.push(home);
    // The squatter listens on the sandbox port but reports a different pid.
    const squatter = await spawnFake(1);
    const v = await init('s', { home });
    fs.writeFileSync(path.join(v.APRA_FLEET_DATA_DIR, 'server.json'), JSON.stringify({ pid: squatter.pid, port: squatter.port }));
    writeValues('s', { ...v, APRA_FLEET_PORT: String(squatter.port), MCP_PID: '' }, home);
    await expect(teardown('s', { home })).rejects.toThrow(/not killing a process that may not be ours|still bound/);
    expect(isPidAlive(squatter.pid)).toBe(true);
    expect(fs.existsSync(v.SANDBOX_ROOT)).toBe(true);
    expect(fs.existsSync(valuesFilePath('s', home))).toBe(true);
  }, 30000); // teardown polls the still-bound port for 5s before giving up
});

// Guards apra-fleet-3swo.48: a child that DID bind its port, then failed for
// a reason unrelated to ports (crashed after listening, no EADDRINUSE in its
// log), must not have its briefly-still-held listener misread as a foreign
// process that won the allocate-then-bind race.
describe('lostPortRace: a just-killed child of our own is not misread as a lost port race', () => {
  it('log shows EADDRINUSE: classified as a lost race immediately, regardless of port state', async () => {
    const home = mkHome(); homes.push(home);
    const logPath = path.join(home, 'child.log');
    fs.writeFileSync(logPath, 'Error: listen EADDRINUSE: address already in use :::12345\n');
    const port = await osPort(); // currently free -- the log match alone must be decisive
    expect(await lostPortRace(logPath, port)).toBe(true);
  });

  it('no EADDRINUSE in the log, and the port frees up WITHIN the grace window: NOT a lost race -- this was our own just-killed child releasing its listener', async () => {
    const home = mkHome(); homes.push(home);
    const logPath = path.join(home, 'child.log');
    fs.writeFileSync(logPath, 'fleet server crashed after listening, never wrote server.json\n');
    const port = await osPort();
    const srv = net.createServer();
    squatters.push(srv);
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => resolve());
    });
    // Release shortly after -- simulates a just-killed child's listener
    // letting go well within the grace window, not a genuine foreign winner
    // that would keep holding the port for the whole window.
    setTimeout(() => { try { srv.close(); } catch { /* already closed */ } }, 300);

    const startedAt = Date.now();
    const result = await lostPortRace(logPath, port);
    expect(result).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(5000); // did not wait out the full grace window
  });

  it('no EADDRINUSE in the log, and the port stays held for the WHOLE grace window: IS a lost race (a genuine foreign winner)', async () => {
    const home = mkHome(); homes.push(home);
    const logPath = path.join(home, 'child.log');
    fs.writeFileSync(logPath, 'fleet server crashed after listening, never wrote server.json\n');
    const port = await squat(); // held for the entire test -- never released early
    expect(await lostPortRace(logPath, port)).toBe(true);
  }, 15000); // PORT_RELEASE_GRACE_MS (5s) plus polling slack
});

const DIST = path.join(REPO_ROOT, 'dist', 'index.js');
describe.skipIf(!fs.existsSync(DIST))('live: up / env / teardown across separate invocations', () => {
  it('brings a real isolated pair up, locates it from the sprintId alone, and tears it down', async () => {
    const home = mkHome(); homes.push(home);
    const id = 'fleet-sprint/live-test';
    const cwd = mkHome(); homes.push(cwd);
    const up = spawnSync(process.execPath, [CLI, 'up', '--sprint-id', id, '--home', home], { encoding: 'utf8', timeout: 90000, cwd });
    try {
      expect(up.status, up.stderr).toBe(0);
      const v = parseValues(up.stdout);
      expect(Number(v.APRA_FLEET_PORT)).not.toBe(7523);
      expect(readRecord(cwd)).toBe(id);
      expect(await isPortFree(Number(v.APRA_FLEET_PORT))).toBe(false);
      const env = spawnSync(process.execPath, [CLI, 'env', '--sprint-id', id, '--home', home], { encoding: 'utf8' });
      expect(env.status).toBe(0);
      expect(parseValues(env.stdout).MCP_PID).toBe(v.MCP_PID);
      const verify = spawnSync(process.execPath, [CLI, 'verify', '--sprint-id', id, '--home', home], { encoding: 'utf8', timeout: 30000 });
      expect(verify.status, verify.stderr).toBe(0);
    } finally {
      const td = spawnSync(process.execPath, [CLI, 'teardown', '--recorded', '--home', home], { encoding: 'utf8', timeout: 30000, cwd });
      expect(td.status, td.stderr).toBe(0);
    }
    expect(fs.existsSync(valuesFilePath(id, home))).toBe(false);
    expect(readRecord(cwd)).toBeNull();
  }, 150000);

  // Guards the allocate-then-bind port-race recovery in up() (5f5607ae): a
  // pre-bound port must not leave the sandbox half-up.
  it('recovers when one allocated port is already held by another process, and comes up fully healthy', async () => {
    const home = mkHome(); homes.push(home);
    const cwd = mkHome(); homes.push(cwd);
    const id = 'fleet-sprint/port-race-recovery';
    const squatterPort = await squat();
    // Odd picks hand back the squatted port (forcing a conflict on whichever
    // role gets it); even picks hand back a genuinely free OS-assigned port.
    // Once up() excludes the squatted port after the first failed attempt,
    // allocatePorts's own banned-set filter skips every further odd pick, so
    // the retry naturally lands on two fresh, free ports.
    let calls = 0;
    const pickPort = async () => {
      calls += 1;
      return calls % 2 === 1 ? squatterPort : osPort();
    };
    try {
      const v = await up(id, { home, pickPort, cwd });
      expect(Number(v.APRA_FLEET_PORT)).not.toBe(squatterPort);
      expect(Number(v.SUPERVISOR_PORT)).not.toBe(squatterPort);
      const health = await getJson(`http://127.0.0.1:${v.APRA_FLEET_PORT}/health`);
      expect(String(health?.pid)).toBe(v.MCP_PID);
      const supHealth = await getJson(`http://127.0.0.1:${v.SUPERVISOR_PORT}/api/health`);
      expect(String(supHealth?.pid)).toBe(v.SUPERVISOR_PID);
    } finally {
      // Tear down in-process (not via a separate CLI subprocess, unlike the
      // sibling "live" test above): a detached child spawned by a call made
      // directly within this still-running test process takes far longer to
      // answer SIGTERM/SIGKILL sent from a freshly spawned, unrelated CLI
      // process than one spawned by a short-lived CLI invocation that has
      // already exited -- observed to exceed stopPid's 10s budget and fail
      // the assertion below, even though the process does eventually die.
      const r = await teardown(id, { home });
      expect(r.removed).toBe(true);
    }
    expect(fs.existsSync(valuesFilePath(id, home))).toBe(false);
  }, 150000);

  // apra-fleet-3swo.60/.63: the exclude-adjacency rule must also hold across
  // a REAL up() retry, not just within one allocatePorts() call. Modeled on
  // the "recovers when one allocated port..." case above: attempt 1 forces a
  // conflict on the fleet slot by handing back a squatted port; once up()
  // re-allocates with that port excluded, the retry's first pick offers
  // squatterPort + 1 -- its immediate upper neighbour -- which must be
  // refused rather than bound. Every other slot is filled by a pre-checked
  // free port (not adjacent to the squatted port, its neighbour, or each
  // other) so the retry can still succeed and the assertion is about WHICH
  // port got bound, not whether the sandbox came up at all.
  it('a retry after a bind race never re-uses a port adjacent to the lost one', async () => {
    const home = mkHome(); homes.push(home);
    const id = 'fleet-sprint/port-race-adjacent-retry';
    const cwd = mkHome(); homes.push(cwd);
    const squatterPort = await squat();
    const adjacentPort = squatterPort + 1;

    async function freePortNotNear(...avoid: number[]): Promise<number> {
      for (;;) {
        const candidate = await osPort();
        if (!avoid.some((p) => Math.abs(p - candidate) <= 1)) return candidate;
      }
    }
    const attempt1SupervisorPort = await freePortNotNear(squatterPort);
    const attempt2FleetPort = await freePortNotNear(squatterPort, adjacentPort);
    const attempt2SupervisorPort = await freePortNotNear(squatterPort, adjacentPort, attempt2FleetPort);

    let calls = 0;
    const pickPort = async () => {
      calls += 1;
      if (calls === 1) return squatterPort; // attempt 1 fleet slot -> forces the conflict
      if (calls === 2) return attempt1SupervisorPort; // attempt 1 supervisor slot -> free, never bound
      if (calls === 3) return adjacentPort; // attempt 2's first pick -- must be refused
      if (calls === 4) return attempt2FleetPort;
      return attempt2SupervisorPort;
    };
    try {
      const v = await up(id, { home, pickPort, cwd });
      expect(readRecord(cwd)).toBe(id);
      expect(Number(v.APRA_FLEET_PORT)).not.toBe(adjacentPort);
      expect(Number(v.SUPERVISOR_PORT)).not.toBe(adjacentPort);
      expect(Number(v.APRA_FLEET_PORT)).not.toBe(squatterPort);
      expect(Number(v.SUPERVISOR_PORT)).not.toBe(squatterPort);
    } finally {
      const r = await teardown(id, { home });
      expect(r.removed).toBe(true);
    }
    expect(fs.existsSync(valuesFilePath(id, home))).toBe(false);
  }, 150000);

  it('surfaces a bounded exhaustion error, and never reports success, when recovery cannot succeed', async () => {
    const home = mkHome(); homes.push(home);
    const id = 'fleet-sprint/port-race-exhausted';
    // One distinct squatted port per bounded attempt (MAX_PORT_BIND_ATTEMPTS =
    // 3) so exclusion never runs out of a still-conflicting candidate for the
    // FLEET slot; the paired slot is always a genuinely free port so it is
    // never itself the reason a teardown between attempts fails (start()
    // throws on the fleet check before the second port is ever touched).
    //
    // The pool ports must also be pairwise non-adjacent (apra-fleet-3swo.60):
    // allocatePorts now also excludes any candidate within 1 of a port `up`
    // already lost, so on a system whose ephemeral-port allocator hands back
    // sequential values for rapid successive binds (observed: three squat()
    // calls back to back returned N, N+1, N+2), the SECOND pool port would
    // get skipped merely for being adjacent to the FIRST pool port once it is
    // excluded -- even though it is itself an independently live squatter,
    // not sweeping-process noise -- silently converting this bounded-
    // exhaustion case into a spurious success on attempt 3.
    const conflictPool: number[] = [];
    while (conflictPool.length < 3) {
      const port = await squat();
      if (!conflictPool.some((p) => Math.abs(p - port) <= 1)) conflictPool.push(port);
    }
    let n = 0;
    const pickPort = async () => {
      n += 1;
      return n % 2 === 1 ? conflictPool[Math.floor((n - 1) / 2) % conflictPool.length] : osPort();
    };
    const cwd = mkHome(); homes.push(cwd);
    await expect(up(id, { home, pickPort, cwd })).rejects.toThrow(
      /could not bind its ports in 3 attempts[\s\S]*lost fleet port \d+ last/,
    );
    // No half-up sandbox left behind: up()'s own teardown-on-exhaustion ran,
    // so nothing survives to report as (or mistake for) success.
    expect(readValues(id, home)).toBeNull();
    expect(fs.existsSync(sandboxRootPath(id, home))).toBe(false);
    expect(readRecord(cwd)).toBeNull();
  }, 60000);
});


describe('teardown --recorded (deploy.md\'s engine-run Teardown, no sprint id)', () => {
  const recorded = (home: string, cwd: string) =>
    spawnSync(process.execPath, [CLI, 'teardown', '--recorded', '--home', home], { encoding: 'utf8', cwd });

  it('nothing recorded: exit 0 and prints the Check text, twice in a row', () => {
    const home = mkHome(); homes.push(home);
    const cwd = mkHome(); homes.push(cwd);
    for (let i = 0; i < 2; i += 1) {
      const r = recorded(home, cwd);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(NO_RECORD_TEXT);
    }
  });

  it('a record names the sandbox: tears exactly that one down and removes the record', async () => {
    const home = mkHome(); homes.push(home);
    const cwd = mkHome(); homes.push(cwd);
    const mine = await init('rec/mine', { home });
    const other = await init('rec/other', { home });
    writeRecord('rec/mine', cwd);
    expect(fs.readFileSync(recordPath(cwd), 'utf8').trim()).toBe('rec/mine');
    const r = recorded(home, cwd);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(mine.SANDBOX_ROOT)).toBe(false);
    expect(fs.existsSync(valuesFilePath('rec/mine', home))).toBe(false);
    expect(readRecord(cwd)).toBeNull();
    // never another sandbox
    expect(fs.existsSync(other.SANDBOX_ROOT)).toBe(true);
    expect(readValues('rec/other', home)).not.toBeNull();
    // and a second run is a no-op
    const again = recorded(home, cwd);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain(NO_RECORD_TEXT);
  });

  it('a record whose values file is already gone is cleared, exit 0', async () => {
    const home = mkHome(); homes.push(home);
    const cwd = mkHome(); homes.push(cwd);
    writeRecord('rec/gone', cwd);
    const r = recorded(home, cwd);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(NO_RECORD_TEXT);
    expect(readRecord(cwd)).toBeNull();
  });

  it('a teardown that fails keeps the record and exits non-zero', async () => {
    const home = mkHome(); homes.push(home);
    const cwd = mkHome(); homes.push(cwd);
    const reused = await spawnFake(1);
    const v = await init('rec/fail', { home });
    writeValues('rec/fail', { ...v, MCP_PID: String(reused.pid) }, home);
    writeRecord('rec/fail', cwd);
    await expect(teardownRecorded({ home, cwd })).rejects.toThrow(/not killing a process that may not be ours/);
    expect(readRecord(cwd)).toBe('rec/fail');
    expect(readValues('rec/fail', home)).not.toBeNull();
    const r = recorded(home, cwd);
    expect(r.status).not.toBe(0);
    expect(readRecord(cwd)).toBe('rec/fail');
  }, 30000);

  it('refuses --sprint-id and other commands', () => {
    const home = mkHome(); homes.push(home);
    const cwd = mkHome(); homes.push(cwd);
    expect(spawnSync(process.execPath, [CLI, 'teardown', '--recorded', '--sprint-id', 'x', '--home', home], { encoding: 'utf8', cwd }).status).toBe(1);
    expect(spawnSync(process.execPath, [CLI, 'env', '--recorded', '--home', home], { encoding: 'utf8', cwd }).status).toBe(1);
  });
});
