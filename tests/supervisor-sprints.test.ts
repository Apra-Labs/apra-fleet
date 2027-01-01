/** Which live sprints depend on the supervisor at a port: from locks, the ledger and the supervisor, by their command line. */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { sprintsOfSupervisor, sprintServicePort } from '../src/cli/supervisor-sprints.js';
import type { FleetSeProbes } from '../src/cli/fleet-se-guard.js';

const cli = (port: number) => `node /h/.apra-fleet/workflows/fleet-sprint/bin/cli.mjs --branch b --service-url http://127.0.0.1:${port} --run-id x`;
const ENOENT = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
const LEDGER = path.join('/se', 'reservations.json');

function probes(o: { files?: Record<string, string>; locks?: string[]; cmd?: Record<number, string | null>; json?: Record<string, unknown>; dirError?: Error }): FleetSeProbes {
  return {
    lockDir: () => '/locks', supervisorLogPath: () => '/none', selfPid: () => 1,
    readDir: () => { if (o.dirError) throw o.dirError; if (!o.locks) throw ENOENT(); return o.locks; },
    readFile: (f) => { const t = o.files?.[f]; if (t === undefined) throw ENOENT(); return t; },
    isPidAlive: (pid) => pid in (o.cmd ?? {}),
    commandLine: (pid) => o.cmd![pid],
    getJson: async (url) => o.json?.[url.replace('http://127.0.0.1:8787/api/', '')] ?? null,
  };
}
const ledger = (pids: Record<string, number | null>) => ({ [LEDGER]: JSON.stringify({ version: 1, reservations: Object.fromEntries(Object.entries(pids).map(([id, childPid]) => [id, { childPid }])) }) });
const find = (p: FleetSeProbes) => sprintsOfSupervisor(8787, p, ['/se']);

describe('sprintsOfSupervisor', () => {
  it('a sprint of this supervisor counts, also when the supervisor is down; others do not', async () => {
    const files = ledger({ mine: 10, 'other-supervisor': 11, ended: 12, 'pid-reused': 13, starting: null });
    expect(await find(probes({ files, cmd: { 10: cli(8787), 11: cli(8788), 13: 'vim --service-url http://127.0.0.1:8787' } }))).toEqual([{ pid: 10, id: 'mine', listed: false }]);
  });

  it('finds one that only its lock or only the supervisor knows', async () => {
    expect(await find(probes({ locks: ['b__m.lock'], files: { [path.join('/locks', 'b__m.lock')]: '20' }, cmd: { 20: cli(8787) } }))).toEqual([{ pid: 20, id: 'b__m', listed: false }]);
    const json = { health: { status: 'ok' }, sprints: { sprints: [{ sprintId: 's', childPid: 21 }] } };
    expect(await find(probes({ json, cmd: { 21: cli(8787) } }))).toEqual([{ pid: 21, id: 's', listed: true }]);
  });

  it('nothing recorded: none', async () => {
    expect(await find(probes({}))).toEqual([]);
  });

  it.each([
    ['an unreadable command line', { files: ledger({ x: 30 }), cmd: { 30: null } }, /process 30 \(x\) cannot be read/],
    ['a damaged ledger', { files: { [LEDGER]: '{' } }, /reservations\.json cannot be read/],
    ['locks that cannot be listed', { dirError: new Error('EACCES') }, /EACCES/],
    ['a supervisor that does not list its sprints', { json: { health: { status: 'ok' } } }, /did not list its sprints/],
  ])('%s: throws, so the caller refuses', async (_n, o, re) => {
    await expect(find(probes(o as any))).rejects.toThrow(re);
  });

  it('reads the port of a --service-url', () => {
    expect([cli(8787), 'x --service-url="http://[::1]:99"', 'x --service-url http://localhost:5/', 'x --port 8787'].map(sprintServicePort)).toEqual([8787, 99, 5, null]);
  });
});
