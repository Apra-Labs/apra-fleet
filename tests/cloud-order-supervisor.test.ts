/**
 * The fleet server's client against the real order routes of the supervisor
 * (packages/apra-fleet-se/src/supervisor/cloud-orders.mjs): both sides mean
 * the same by a request and an answer. The sprint process is a small sleeper.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createOrderSupervisor } from '../src/services/cloud-order-supervisor.js';
// @ts-expect-error untyped module
import { createSprintController } from '../packages/apra-fleet-se/src/supervisor/api.mjs';
// @ts-expect-error untyped module
import { createCloudOrders, registerCloudOrderRoutes } from '../packages/apra-fleet-se/src/supervisor/cloud-orders.mjs';
// @ts-expect-error untyped module
import { createHistory } from '../packages/apra-fleet-se/src/supervisor/history.mjs';
// @ts-expect-error untyped module
import { createLedger } from '../packages/apra-fleet-se/src/supervisor/ledger.mjs';
// @ts-expect-error untyped module
import { createReconciler, isPidAlive, killPid } from '../packages/apra-fleet-se/src/supervisor/reconcile.mjs';
// @ts-expect-error untyped module
import { createSpawner } from '../packages/apra-fleet-se/src/supervisor/spawner.mjs';
// @ts-expect-error untyped module
import { createSupervisor } from '../packages/apra-fleet-se/src/supervisor/server.mjs';

const ORDER = '01KDXR8N0000000000000000A1';
const quiet = { log() {}, warn() {}, error() {} };
let dir: string;
let children: ChildProcess[];
let stop: () => Promise<void>;
let port: number;
let ledger: any;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-sup-'));
  children = [];
  fs.writeFileSync(path.join(dir, 'sleeper.mjs'), 'setInterval(() => {}, 1000);');
  ledger = createLedger({ dataDir: dir, logger: quiet });
  await ledger.start();
  const history = createHistory({ dataDir: dir });
  await history.start();
  const spawner = createSpawner({ command: process.execPath, cliPath: path.join(dir, 'sleeper.mjs'), dataDir: dir, logger: quiet, spawn: (c: string, a: string[], o: object) => { const p = spawn(c, a, o); children.push(p); return p; } });
  const reconciler = createReconciler({ ledger, history, killPid, logger: quiet, endPrompts: async ({ members }: any) => ({ endedAt: 't', members: members.map((member: string) => ({ member, outcome: 'not_confirmed' })), notEnded: members }) });
  const controller = createSprintController({ ledger, spawner, history, listMembers: () => ({ members: [{ name: 'doer1' }] }), hasTerminalState: () => null });
  const orders = createCloudOrders({ controller, ledger, history, reconciler, dataDir: dir, repoRoot: dir, logger: quiet, backlogMember: { get: () => ({ status: 'ready', member: { name: 'boss' } }) }, readTerminalState: () => null, checkRequirementsFile: async () => null });
  await orders.start();
  const sup = createSupervisor({ port: 0, ledger, logger: quiet });
  registerCloudOrderRoutes(sup, orders);
  await sup.start();
  port = sup.server.address().port;
  stop = () => sup.stop('test');
});
afterEach(async () => {
  await stop();
  for (const c of children) c.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it('check, start twice, follow, stop twice, start after the stop', async () => {
  const client = createOrderSupervisor({ fetch, port: () => port });
  const req = { runId: 'run-1', supervisor: 'boss', launch: { issue: 'p-1', members: ['doer1'], branch: 'feat/x', base: 'main' } };
  expect(await client.overview()).toMatchObject({ ok: true, body: { supervisor: 'boss', reserved: [], strays: [] } });
  expect(await client.state(ORDER)).toMatchObject({ ok: true, body: { phase: 'none' } });
  const check = await client.check(ORDER, req);
  if (!check.ok) throw new Error(JSON.stringify(check));
  expect(check.body.ok).toBe(true);
  for (let i = 0; i < 2; i++) expect(await client.start(ORDER, { ...req, storeId: check.body.storeId })).toMatchObject({ ok: true, body: { phase: 'running', sprintId: `cloud-${ORDER}` } });
  expect(children).toHaveLength(1);
  expect(await client.overview()).toMatchObject({ body: { reserved: [{ sprintId: `cloud-${ORDER}`, members: ['doer1'] }] } });
  // Nothing waited to be told: the route answers all the same.
  expect(await client.gaveUp(ORDER)).toMatchObject({ ok: true, body: { reported: false } });
  const pid = ledger.get(`cloud-${ORDER}`).childPid;
  for (let i = 0; i < 2; i++) expect(await client.stopRun('run-1', [ORDER])).toMatchObject({ ok: true, body: { ended: true, sprints: [{ orderId: ORDER, sprintId: `cloud-${ORDER}`, stop: { notEnded: ['doer1'] } }] } });
  expect(isPidAlive(pid)).toBe(false);
  expect(await client.state(ORDER)).toMatchObject({ body: { phase: 'ended', end: { status: 'cancelled', terminalReason: 'stopped' } } });
  expect(await client.check('01KDXR8N0000000000000000A2', req)).toMatchObject({ ok: false, status: 409, code: 'stopped' });
  expect(await client.stopRun('run-9', [])).toMatchObject({ ok: true, body: { ended: true, sprints: [] } });
}, 60_000);

it('nobody there, or something else on the port: no answer, never a throw', async () => {
  expect(await createOrderSupervisor({ fetch, port: () => null }).overview()).toMatchObject({ ok: false, status: 0 });
  expect(await createOrderSupervisor({ fetch, port: () => 1 }).overview()).toMatchObject({ ok: false, status: 0 });
  const other = createOrderSupervisor({ fetch: (async () => new Response('{"version":2}')) as typeof fetch, port: () => 9 });
  expect((await other.overview()).ok).toBe(false);
  expect((await other.stopRun('r', [])).ok).toBe(false);
});
