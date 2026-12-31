import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  ORDER_LIFETIME_MS, ORDER_REGISTRY, canonicalJson, createCommandVerifier, startSprintV1Args, stopSprintV1Args, verifyOrder,
  type OrderVerifyContext,
} from '../src/services/cloud-command-verify.js';
import { DEV, PROJ, WS, newKey, signedOrder, startArgs, stopArgs } from './helpers/signed-orders.js';

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'order-signing-v1.json'), 'utf-8'));
const commandGolden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'command-signing-v1.json'), 'utf-8'));
const NOW = 1766016000000;
const HOUR = 3_600_000;
const k = newKey();
const noNonces = { available: () => true, has: () => false };
const ctx = (over: Partial<OrderVerifyContext> = {}): OrderVerifyContext => ({
  keys: () => [k.key], workspaceId: WS, deviceId: DEV, supervised: () => ({ [PROJ]: 3 }), now: () => NOW, nonces: noNonces, ...over,
});
const code = (o: { payload: unknown; orderId: unknown }, over: Partial<OrderVerifyContext> = {}): string => {
  const r = verifyOrder(o.payload, o.orderId, ctx(over));
  return r.ok ? 'ok' : r.code;
};

describe('verifyOrder: the golden vector of the cloud contract', () => {
  const g = (over: Partial<OrderVerifyContext> = {}) => verifyOrder(golden.payload, golden.commandId, {
    keys: () => [golden.key], workspaceId: 'ws_vector', deviceId: 'dev_vector', supervised: () => ({ proj_vector: 3 }), now: () => NOW, nonces: noNonces, ...over,
  });
  it('verifies, and the canonical form is the same', () => {
    expect(canonicalJson(golden.payload.body)).toBe(golden.canonical);
    expect(g()).toEqual({ ok: true, order: golden.payload.body });
  });
  it('is valid to its last moment and refused after the 60 s allowance', () => {
    const end = golden.payload.body.expiresAt;
    expect(g({ now: () => end + 60_000 }).ok).toBe(true);
    expect(g({ now: () => end + 60_001 })).toEqual({ ok: false, code: 'expired' });
  });
  it('one changed argument breaks the signature', () => {
    const body = { ...golden.payload.body, args: { ...golden.payload.body.args, branch: 'feat/other' } };
    expect(verifyOrder({ ...golden.payload, body }, golden.commandId, {
      keys: () => [golden.key], workspaceId: 'ws_vector', deviceId: 'dev_vector', supervised: () => ({ proj_vector: 3 }), now: () => NOW, nonces: noNonces,
    })).toEqual({ ok: false, code: 'bad_signature' });
  });
});

describe('verifyOrder: every refusal code', () => {
  const start = (over: Record<string, unknown> = {}) => signedOrder(k, 'startSprint', NOW, over);

  it('both orders and both issuers verify', () => {
    expect(code(start())).toBe('ok');
    expect(code(signedOrder(k, 'stopSprint', NOW))).toBe('ok');
    expect(code(start({ issuedBy: { type: 'device', deviceId: 'dev-2' } }))).toBe('ok');
  });
  it.each([
    ['no issuer', undefined], ['another type', { type: 'robot' }], ['a user with a name', { type: 'user', name: 'x' }], ['a user with an id', { type: 'user', deviceId: 'd' }],
    ['a device without id', { type: 'device' }], ['a device with an empty id', { type: 'device', deviceId: '' }], ['a device with more', { type: 'device', deviceId: 'd', name: 'x' }], ['a text', 'user'], ['a list', []],
  ])('malformed: %s', (_n, issuedBy) => { expect(code(start({ issuedBy }))).toBe('malformed'); });
  it.each([
    ['not an object', null], ['no signature', { body: {}, kid: 'x' }],
    ['no nonce', start({ nonce: '' }).payload], ['no request id', start({ requestId: '' }).payload], ['a time that is no integer', start({ issuedAt: 1.5 }).payload],
  ])('malformed: %s', (_n, payload) => { expect(code({ payload, orderId: 'x' })).toBe('malformed'); });
  it('unknown_kid: no such key, another kid beside the body, and no key at all', () => {
    const o = start();
    expect(code(o, { keys: () => [newKey().key] })).toBe('unknown_kid');
    expect(code(o, { keys: () => [] })).toBe('unknown_kid');
    expect(code({ ...o, payload: { ...o.payload, kid: 'other' } })).toBe('unknown_kid');
  });
  it('bad_signature', () => { const o = start(); expect(code({ ...o, payload: { ...o.payload, sig: start().payload.sig } })).toBe('bad_signature'); });
  it('wrong_command_id: listed under the id of another order', () => { expect(code({ ...start(), orderId: start().orderId })).toBe('wrong_command_id'); });
  it('wrong_workspace, wrong_device', () => {
    expect(code(start({ workspaceId: 'ws2' }))).toBe('wrong_workspace');
    expect(code(start({ targetDeviceId: 'dev-2' }))).toBe('wrong_device');
  });
  it('unknown_project, stale_generation (lower and higher)', () => {
    expect(code(start({ projectId: 'p2' }))).toBe('unknown_project');
    expect(code(start({ projectId: 'constructor' }))).toBe('unknown_project');
    expect(code(start({ generation: 2 }))).toBe('stale_generation');
    expect(code(start({ generation: 4 }))).toBe('stale_generation');
  });
  it('clock_skew, expired', () => {
    expect(code(start(), { now: () => NOW - 60_000 })).toBe('ok');
    expect(code(start(), { now: () => NOW - 60_001 })).toBe('clock_skew');
    expect(code(start(), { now: () => NOW + 24 * HOUR + 60_001 })).toBe('expired');
  });
  it('expiry_too_long: 24 hours for a start, 72 for a stop, never turned round', () => {
    expect(code(start({ expiresAt: NOW + 24 * HOUR + 1 }))).toBe('expiry_too_long');
    expect(code(signedOrder(k, 'stopSprint', NOW, { expiresAt: NOW + 72 * HOUR + 1 }))).toBe('expiry_too_long');
    expect(code(start({ expiresAt: NOW }))).toBe('expiry_too_long');
  });
  it('replay_store_unavailable before replay; the nonce is looked up, never written', () => {
    const o = start();
    const asked: string[] = [];
    expect(code(o, { nonces: { available: () => false, has: () => true } })).toBe('replay_store_unavailable');
    expect(code(o, { nonces: { available: () => true, has: (n) => { asked.push(n); return true; } } })).toBe('replay');
    expect(asked).toEqual([o.payload.body.nonce]);
    const add = () => { throw new Error('an order that waits must not use its nonce'); };
    const nonces = { ...noNonces, add } as OrderVerifyContext['nonces'];
    expect([code(o, { nonces }), code(o, { nonces })]).toEqual(['ok', 'ok']);
  });
  it('unknown_command: also an order of the contract that is not available yet, with its own lifetime', () => {
    expect(code(start({ cmd: 'reboot', expiresAt: NOW + 1000 }))).toBe('unknown_command');
    for (const cmd of ['answerQuestion', 'changeItems', 'pauseSprint', 'resumeSprint']) expect(code(start({ cmd, expiresAt: NOW + ORDER_LIFETIME_MS[cmd] })), cmd).toBe('unknown_command');
    expect(code(start({ cmd: 'toString', expiresAt: NOW + 1000 }))).toBe('unknown_command');
  });
  it('unsupported_version', () => { expect(code(start({ v: 2 }))).toBe('unsupported_version'); });
  it('bad_args names the field', () => {
    expect(verifyOrder(...(() => { const o = start({ args: startArgs({ merge: true }) }); return [o.payload, o.orderId, ctx()] as const; })())).toEqual({ ok: false, code: 'bad_args', field: 'merge' });
  });
});

describe('a command is never an order, nor an order a command', () => {
  const verifier = createCommandVerifier({
    ...ctx(), nonces: { available: () => true, has: () => false, add: () => {} },
    commands: { generateSprintName: { 1: { validate: () => undefined } } },
  });
  const asCommand = async (o: { payload: unknown; orderId: string }) => { const r = await verifier.verifyCommand(o.payload, o.orderId); return r.ok ? 'ok' : r.code; };

  it('the live command of its golden vector: malformed as an order', () => {
    expect(verifyOrder(commandGolden.payload, commandGolden.commandId, {
      keys: () => [commandGolden.key], workspaceId: 'ws_vector', deviceId: 'dev_vector', supervised: () => ({ proj_vector: 3 }), now: () => NOW, nonces: noNonces,
    })).toEqual({ ok: false, code: 'malformed' });
  });
  it('a live command that even names an issuer: not in the order registry', () => {
    expect(code(signedOrder(k, 'generateSprintName', NOW, { expiresAt: NOW + 90_000, args: {} }))).toBe('unknown_command');
  });
  it('an order as a command: too long, and when it is short, unknown', async () => {
    expect(await asCommand(signedOrder(k, 'startSprint', NOW))).toBe('expiry_too_long');
    expect(await asCommand(signedOrder(k, 'startSprint', NOW, { expiresAt: NOW + 90_000 }))).toBe('unknown_command');
    expect(await asCommand(signedOrder(k, 'generateSprintName', NOW, { expiresAt: NOW + 90_000, issuedBy: undefined }))).toBe('ok');
  });
  it('the order registry holds the two orders only', () => { expect(Object.keys(ORDER_REGISTRY)).toEqual(['startSprint', 'stopSprint']); });
});

describe('the arguments, as the contract gives them', () => {
  it('a start with everything, and with the least', () => {
    expect(startSprintV1Args(startArgs({ goal: 'P1/P2', phases: { regression: 'skip' }, requirementsFile: 'docs/req.md' }))).toBeUndefined();
    expect(startSprintV1Args(startArgs({ limits: {}, roles: {} }))).toBeUndefined();
    expect(startSprintV1Args(startArgs({ limits: { budgetUsd: 0 } }))).toBeUndefined();
  });
  it.each<[string, Record<string, unknown>]>([
    ['runId', { runId: 'a b' }], ['runId', { runId: undefined }], ['orderNo', { orderNo: 0 }], ['orderNo', { orderNo: 1.5 }],
    ['items', { items: [] }], ['items', { items: ['-x'] }], ['items', { items: ['a b'] }], ...['&', '^', '$', '`', "'", '[', ';'].map((c): [string, object] => ['items', { items: [`a-1${c}`] }]), ['items', { items: Array(101).fill('a-1') }],
    ['members', { members: [] }], ['members.0', { members: [{ id: 'm' }] }], ['members.0', { members: [{ id: 'm', name: 'n', host: 'h' }] }],
    ['roles', { roles: [] }], ['roles', { roles: { 'Do er': [] } }], ['roles.doer.0', { roles: { doer: [{ id: '../x', name: 'n' }] } }],
    ['repositoryId', { repositoryId: '' }], ['repositoryUrl', { repositoryUrl: undefined }], ['repositoryUrl', { repositoryUrl: 'https://user:pw@git.example/a/b' }], ['repositoryUrl', { repositoryUrl: '--upload-pack=x' }],
    ['base', { base: '-x' }], ['base', { base: '/x' }], ['branch', { branch: 'a..b' }], ['branch', { branch: 'a b' }], ['branch', { branch: 'x'.repeat(201) }],
    ['goal', { goal: 'P4' }], ['limits', { limits: undefined }], ['limits', { limits: { minutes: 1 } }], ['limits.budgetUsd', { limits: { budgetUsd: -1 } }], ['limits.budgetUsd', { limits: { budgetUsd: '5' } }], ['limits.maxCycles', { limits: { maxCycles: 0 } }],
    ['phases', { phases: { regression: 'maybe' } }], ['phases', { phases: { regression: 'run', x: 1 } }],
    ['requirementsFile', { requirementsFile: '../x' }], ['requirementsFile', { requirementsFile: 'C:/x' }], ['requirementsFile', { requirementsFile: 'a\\b' }], ['requirementsFile', { requirementsFile: '/etc/x' }], ['requirementsFile', { requirementsFile: '-x' }],
    ['allowMissingMembers', { allowMissingMembers: true }], ['overrideRelaunchGate', { overrideRelaunchGate: true }],
  ])('refused: %s %j', (field, over) => { expect(startSprintV1Args(startArgs(over))).toBe(field); });
  it('a start over 64 KB is refused', () => {
    const members = Array.from({ length: 95 }, (_, i) => ({ id: `m${i}`, name: 'n'.repeat(200) }));
    expect(startSprintV1Args(startArgs({ members, roles: { doer: members, reviewer: members, planner: members } }))).toBe('args');
  });
  it('a stop', () => {
    expect(stopSprintV1Args(stopArgs())).toBeUndefined();
    expect(stopSprintV1Args(stopArgs({ force: true }))).toBe('force');
    expect(stopSprintV1Args({ orderNo: 1 })).toBe('runId');
  });
});
