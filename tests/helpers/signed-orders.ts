/** Signs sprint orders the way the cloud does, with a throwaway key per test run. */
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { canonicalJson, commandIdOf, memberOrderIdOf, type CommandKey } from '../../src/services/cloud-command-verify.js';

export const WS = 'ws1';
export const DEV = 'dev-1';
export const PROJ = 'proj-1';

export function newKey(): { priv: KeyObject; key: CommandKey } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return { priv: privateKey, key: { kid: createHash('sha256').update(spki).digest('base64url'), alg: 'ES256', publicKey: spki.toString('base64') } };
}

export const startArgs = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  runId: 'run-1', orderNo: 1, items: ['shop-1', 'shop-2'],
  members: [{ id: 'mem-a', name: 'cloud name a' }, { id: 'mem-b', name: 'cloud name b' }],
  roles: { doer: [{ id: 'mem-a', name: 'cloud name a' }], reviewer: [{ id: 'mem-b', name: 'cloud name b' }] },
  repositoryId: 'repo-1', repositoryUrl: 'https://git.example/acme/shop',
  base: 'main', branch: 'feat/x', limits: { budgetUsd: 20, maxCycles: 3 },
  ...over,
});
export const stopArgs = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ runId: 'run-1', orderNo: 2, ...over });

const HOUR = 3_600_000;
let n = 0;
export interface Listed { orderId: string; projectId: string; state: 'sent' | 'received'; payload: { body: Record<string, unknown>; sig: string; kid: string } }

/** A signed order as GET device/orders lists it. `over` replaces fields of the body before it is signed. */
export function signedOrder(k: { priv: KeyObject; key: CommandKey }, cmd: string, now: number, over: Record<string, unknown> = {}): Listed {
  n++;
  const body: Record<string, unknown> = {
    cmd, v: 1, args: cmd === 'startSprint' ? startArgs() : stopArgs(),
    requestId: `req-${n}`, workspaceId: WS, projectId: PROJ, targetDeviceId: DEV, generation: 3,
    issuedAt: now, expiresAt: now + (cmd === 'startSprint' ? 24 : 72) * HOUR, nonce: `nonce-${n}`, issuedBy: { type: 'user' }, kid: k.key.kid,
    ...over,
  };
  for (const [f, v] of Object.entries(body)) if (v === undefined) delete body[f];
  const sig = sign('sha256', Buffer.from(canonicalJson(body), 'utf8'), { key: k.priv, dsaEncoding: 'der' }).toString('base64');
  return { orderId: commandIdOf(body) ?? '', projectId: body.projectId as string, state: 'sent', payload: { body, sig, kid: body.kid as string } };
}

export const MEM = 'mem-new';
export const addMemberArgs = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  memberId: MEM, orderNo: 1, name: 'builder', folder: 'shop-builder', projectId: PROJ,
  repository: { id: 'repo-1', url: 'https://github.com/acme/shop.git' },
  git: { provider: 'github', secretId: 'sec-1' },
  settings: { llmProvider: 'none', unattended: 'auto', tags: ['doer'] },
  ...over,
});
export const removeMemberArgs = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ memberId: MEM, orderNo: 2, folder: 'shop-builder', deleteFolder: true, ...over });

export interface ListedMember { orderId: string; memberId: string; state: 'sent' | 'received' | 'begun'; payload: { body: Record<string, unknown>; sig: string; kid: string } }

/** A signed member order as GET device/orders lists it. `over` replaces fields of the body, `args` the arguments, before it is signed. */
export function signedMemberOrder(k: { priv: KeyObject; key: CommandKey }, cmd: 'addMember' | 'removeMember', now: number, args: Record<string, unknown> = {}, over: Record<string, unknown> = {}): ListedMember {
  n++;
  const a = cmd === 'addMember' ? addMemberArgs(args) : removeMemberArgs(args);
  for (const [f, v] of Object.entries(a)) if (v === undefined) delete a[f];
  const body: Record<string, unknown> = {
    cmd, v: 1, args: a, requestId: `mreq-${n}`, workspaceId: WS, memberId: a.memberId, targetDeviceId: DEV,
    issuedAt: now, expiresAt: now + (cmd === 'addMember' ? 72 : 24) * HOUR, nonce: `mnonce-${n}`, issuedBy: { type: 'user' }, kid: k.key.kid,
    ...over,
  };
  for (const [f, v] of Object.entries(body)) if (v === undefined) delete body[f];
  const sig = sign('sha256', Buffer.from(canonicalJson(body), 'utf8'), { key: k.priv, dsaEncoding: 'der' }).toString('base64');
  return { orderId: memberOrderIdOf(body) ?? '', memberId: body.memberId as string, state: 'sent', payload: { body, sig, kid: body.kid as string } };
}
