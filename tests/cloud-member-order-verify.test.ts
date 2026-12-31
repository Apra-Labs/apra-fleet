import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  MEMBER_ORDER_REGISTRY, ORDER_REGISTRY, canonicalJson, memberOrderIdOf, verifyMemberOrder, verifyOrder, type MemberOrderVerifyContext,
} from '../src/services/cloud-command-verify.js';
import { addMemberV1Args, isMemberFolderName, isOrderRepositoryUrl, removeMemberV1Args } from '../src/services/cloud-member-order-args.js';
import { DEV, PROJ, WS, addMemberArgs, newKey, removeMemberArgs, signedMemberOrder, signedOrder } from './helpers/signed-orders.js';

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'member-order-signing-v1.json'), 'utf-8'));
const NOW = 1766016000000;
const HOUR = 3_600_000;
const k = newKey();
const noNonces = { available: () => true, has: () => false };
const ctx = (over: Partial<MemberOrderVerifyContext> = {}): MemberOrderVerifyContext => ({
  keys: () => [k.key], workspaceId: WS, deviceId: DEV, now: () => NOW, nonces: noNonces, highestOrderNo: () => undefined, ...over,
});
const code = (o: { payload: unknown; orderId: unknown }, over: Partial<MemberOrderVerifyContext> = {}): string => {
  const r = verifyMemberOrder(o.payload, o.orderId, ctx(over));
  return r.ok ? 'ok' : r.code;
};

describe('the golden vector of the cloud contract', () => {
  const g = (o: { orderId: string; payload: unknown; now?: number; highestOrderNo?: number }) => verifyMemberOrder(o.payload, o.orderId, {
    keys: () => [golden.key], workspaceId: 'ws_vector', deviceId: 'dev_vector', now: () => o.now ?? golden.now, nonces: noNonces,
    highestOrderNo: (id) => (id === 'mem_vector' ? o.highestOrderNo : undefined),
  });
  it('holds both orders and every refusal it is known to hold', () => {
    expect(golden.orders).toHaveLength(2);
    expect(golden.refused.length).toBeGreaterThanOrEqual(16);
  });
  it.each(golden.orders.map((o: { payload: { body: { cmd: string } } }) => [o.payload.body.cmd, o]))('takes %s', (_n, o: any) => {
    expect(canonicalJson(o.payload.body)).toBe(o.canonical);
    expect(memberOrderIdOf(o.payload.body)).toBe(o.orderId);
    expect(g(o)).toEqual({ ok: true, order: o.payload.body });
  });
  it.each(golden.refused.map((r: { what: string; code: string }) => [r.code, r.what, r]))('refuses as %s: %s', (want, _w, r: any) => {
    expect(g(r)).toMatchObject({ ok: false, code: want });
  });
});

describe('verifyMemberOrder', () => {
  const add = (args = {}, over = {}) => signedMemberOrder(k, 'addMember', NOW, args, over);
  it('needs no project of this device', () => { expect(code(add())).toBe('ok'); });
  it('each kind has its own lifetime', () => {
    expect(code(add({}, { expiresAt: NOW + 72 * HOUR + 1 }))).toBe('expiry_too_long');
    expect(code(signedMemberOrder(k, 'removeMember', NOW, {}, { expiresAt: NOW + 24 * HOUR + 1 }))).toBe('expiry_too_long');
  });
  it('clock_skew when it was given more than 60 s in the future', () => { expect(code(add(), { now: () => NOW - 60_001 })).toBe('clock_skew'); });
  it('replay, and an unreadable nonce store', () => {
    expect(code(add(), { nonces: { available: () => true, has: () => true } })).toBe('replay');
    expect(code(add(), { nonces: { available: () => false, has: () => false } })).toBe('replay_store_unavailable');
  });
  it('the order number comes last, and one that cannot be read leaves the order open', () => {
    const throws = { highestOrderNo: () => { throw new Error('locked'); } };
    expect(code(add(), throws)).toBe('replay_store_unavailable');
    expect(code(add({ name: 'a b' }), throws)).toBe('bad_args');
    expect(code(add({ orderNo: 3 }), { highestOrderNo: () => 2 })).toBe('ok');
    expect(code(add({ orderNo: 2 }), { highestOrderNo: () => 2 })).toBe('order_superseded');
  });
  it('a sprint order is never a member order, nor the other way round', () => {
    const sprint = signedOrder(k, 'stopSprint', NOW);
    expect(code({ payload: sprint.payload, orderId: sprint.orderId })).toBe('unknown_project');
    const o = add({}, { projectId: PROJ, generation: 3 });
    const r = verifyOrder(o.payload, o.orderId, { keys: () => [k.key], workspaceId: WS, deviceId: DEV, supervised: () => ({ [PROJ]: 3 }), now: () => NOW, nonces: noNonces });
    expect(r).toMatchObject({ ok: false, code: 'wrong_command_id' });
    expect(Object.keys(ORDER_REGISTRY).filter((c) => c in MEMBER_ORDER_REGISTRY)).toEqual([]);
  });
});

describe('the arguments', () => {
  const base = { llmProvider: 'claude' };
  it('the usual ones are valid', () => {
    expect(addMemberV1Args(addMemberArgs())).toBeUndefined();
    expect(removeMemberV1Args(removeMemberArgs())).toBeUndefined();
  });
  it.each([
    ['settings.unattended', { settings: { ...base, unattended: 'dangerous' } }],
    ['settings.unattended', { settings: { ...base, unattended: true } }],
    ['settings.unreservable', { settings: { ...base, unreservable: true } }],
    ['settings.llmProvider', { settings: {} }],
    ['settings.modelTiers', { settings: { ...base, modelTiers: { cheap: '--x' } } }],
    ['settings.modelTiers', { settings: { ...base, modelTiers: { other: 'x' } } }],
    ['settings.tags', { settings: { ...base, tags: Array(11).fill('a') } }],
    ['settings.category', { settings: { ...base, category: 'a\nb' } }],
    ['settings.category', { settings: { ...base, category: 'a\u202eb' } }],
    ['settings.gitAccess', { settings: { ...base, gitAccess: 'security' } }],
    ['settings.shell', { settings: { ...base, shell: 'bash' } }],
    ['settings.command', { settings: { ...base, command: 'x' } }],
    ['git', { git: { provider: 'github', secretId: 's', token: 'x' } }],
    ['git.provider', { git: { provider: 'other', secretId: 's' } }],
    ['git.username', { git: { provider: 'github', secretId: 's', username: 'a:b' } }],
    ['backlog.prefix', { backlog: { prefix: 'a b' } }],
    ['workFolder', { workFolder: '/x' }],
    ['orderNo', { orderNo: 0 }],
    ['projectId', { projectId: '../x' }],
  ])('names %s', (field, over) => { expect(addMemberV1Args(addMemberArgs(over))).toBe(field); });
  it('deleteFolder must be said', () => { expect(removeMemberV1Args(removeMemberArgs({ deleteFolder: undefined }))).toBe('deleteFolder'); });
  it.each(['shop', 'a', 'Shop.v2', 'com10', 'console', 'x'.repeat(64)])('folder %s', (f) => { expect(isMemberFolderName(f)).toBe(true); });
  it.each(['', '.', '..', '.git', 'a..b', 'a.', 'a/b', 'a\\b', 'C:', 'a:b', 'con', 'NUL.txt', 'com1', 'LPT9.x', 'a b', '-a', '~', 'a\n', 'x'.repeat(65)])('folder %j is refused', (f) => { expect(isMemberFolderName(f)).toBe(false); });
  it.each(['https://github.com/acme/shop.git', 'https://dev.azure.com/org/my%20project/_git/shop'])('address %s', (u) => { expect(isOrderRepositoryUrl(u)).toBe(true); });
  it.each([
    'http://github.com/a/b', 'https://u@github.com/a/b', 'https://github.com:8443/a/b', 'https://github.com/a/b?x', 'https://github.com/a/b#x', 'https://github.com/a/b?', 'https://github.com/a/b#',
    'https://github.com/a/../b', 'https://GitHub.com/a/b', 'https://github.com/a%2fb', 'https://github.com/a%0Ab', 'https://github.com/%2E%2E/b', 'https://github.com/a b', 'https://github.com\\a',
    'https://github.com/', 'ext::sh -c x', '--upload-pack=x', `https://github.com/${'a'.repeat(512)}`,
  ])('address %s is refused', (u) => { expect(isOrderRepositoryUrl(u)).toBe(false); });
});
