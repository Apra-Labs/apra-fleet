import { describe, expect, it } from 'vitest';
import { ORDER_ROLES, mapStartOrder, mapStopOrder, type LocalMember, type OrderMapContext } from '../src/services/cloud-order-map.js';
import type { OrderBody } from '../src/services/cloud-command-verify.js';
import { DEV, PROJ, newKey, signedOrder, startArgs } from './helpers/signed-orders.js';

const key = newKey();
const order = (over: Record<string, unknown> = {}) => signedOrder(key, 'startSprint', 0, { args: startArgs(over) }).payload.body as unknown as OrderBody;
const member = (id: string, over: Partial<LocalMember> = {}): LocalMember => ({ id: `local-${id}`, friendlyName: `here-${id}`, agentType: 'local', cloudMember: { id: `mem-${id}`, deviceId: DEV }, ...over });
const ctx = (over: Partial<OrderMapContext> = {}): OrderMapContext => ({
  deviceId: DEV, members: [member('sup'), member('a'), member('b', { agentType: 'remote' })],
  project: { supervisorMemberId: 'mem-sup', prefix: 'shop' }, origin: () => 'git@git.example:acme/shop.git', defaultBranch: 'main', ...over,
});
const map = (over: Record<string, unknown> = {}, c: Partial<OrderMapContext> = {}) => mapStartOrder(order(over), ctx(c));
const code = (r: ReturnType<typeof map>) => (r.kind === 'request' ? 'request' : r.code);
const ref = (id: string) => ({ id: `mem-${id}`, name: 'cloud name' });

describe('a start order as a local launch request', () => {
  it('every field, with the local names, and none more', () => {
    expect(map({ goal: 'P1/P2', phases: { regression: 'skip' }, requirementsFile: 'docs/req.md' })).toEqual({
      kind: 'request', supervisor: 'here-sup',
      request: {
        issue: 'shop-1,shop-2', members: ['here-a', 'here-b'], branch: 'feat/x', base: 'main', roleMap: { doer: ['here-a'], reviewer: ['here-b'] },
        goal: 'P1/P2', maxCycles: 3, budget: 20, phases: { regression: 'skip' }, requirementsFile: 'docs/req.md',
      },
    });
  });
  it('what the order leaves out stays out: no budget is invented, no check is switched off', () => {
    const r = map({ limits: {}, roles: {} });
    expect(r.kind === 'request' && Object.keys(r.request).sort()).toEqual(['base', 'branch', 'issue', 'members']);
  });
  it('a budget of 0 is a budget; an empty role list is no choice', () => {
    expect(map({ limits: { budgetUsd: 0 }, roles: { doer: [], reviewer: [ref('b')] } })).toMatchObject({ request: { budget: 0, roleMap: { reviewer: ['here-b'] } } });
  });
  it('the order and the context are not changed', () => {
    const o = order(); const before = JSON.stringify(o);
    mapStartOrder(o, ctx());
    expect(JSON.stringify(o)).toBe(before);
  });
});

describe('members', () => {
  it('are found by the cloud id only: a local member with the name of the order is not taken', () => {
    expect(map({}, { members: [member('sup'), member('b'), { id: 'x', friendlyName: 'cloud name a', agentType: 'local' }] })).toMatchObject({ kind: 'refused', code: 'member_not_linked', message: 'not registered on this computer: cloud name a', members: ['mem-a'] });
  });
  it('a link made for another device does not count', () => {
    expect(code(map({}, { members: [member('sup'), member('b'), member('a', { cloudMember: { id: 'mem-a', deviceId: 'dev-2' } })] }))).toBe('member_not_linked');
  });
  it('all missing ones are named, also the supervisor', () => {
    expect(map({}, { members: [] })).toMatchObject({ code: 'member_not_linked', message: 'not registered on this computer: the supervisor of the project, cloud name a, cloud name b', members: ['mem-sup', 'mem-a', 'mem-b'] });
  });
  it('two members with one link: refused, not the first one taken', () => {
    expect(map({}, { members: [...ctx().members, member('a', { id: 'other', friendlyName: 'copy' })] })).toMatchObject({ code: 'member_ambiguous', message: expect.stringContaining('here-a'), members: ['mem-a'] });
  });
  it('two local members with one name: refused, because the supervisor goes by the name', () => {
    expect(map({}, { members: [...ctx().members, { id: 'x', friendlyName: 'HERE-A', agentType: 'local' }] })).toMatchObject({ code: 'member_ambiguous', message: expect.stringContaining('here-a'), members: ['mem-a'] });
    expect(code(map({}, { members: [member('sup'), member('a', { friendlyName: 'same' }), member('b', { friendlyName: 'same' })] }))).toBe('member_ambiguous');
  });
  it('a member behind another server: refused', () => {
    expect(code(map({}, { members: [member('sup'), member('b'), member('a', { agentType: 'relay' })] }))).toBe('member_relay');
  });
  it('a report takes 500 characters', () => {
    const many = Array.from({ length: 90 }, (_, i) => ref(`missing-${i}`));
    const r = map({ members: many, roles: {} });
    expect(r.kind === 'refused' && r.message.length).toBe(500);
  });
});

describe('roles', () => {
  it('a member of a role that is not in the member list: refused', () => {
    expect(map({ members: [ref('a')] })).toMatchObject({ code: 'role_not_allowed', message: expect.stringContaining('reviewer') });
  });
  it.each(['backlog', 'kb_maintainer', 'plan-reviewer', 'ci-watcher'])('%s is known', (role) => { expect(ORDER_ROLES.has(role)).toBe(true); });
  it.each(['orchestrator', 'boss', 'constructor'])('%s is not a role of an order', (role) => { expect(code(map({ roles: { [role]: [ref('a')] } }))).toBe('role_not_allowed'); });
  it('backlog: the supervisor of the project, also outside the member list, and nobody else', () => {
    expect(map({ roles: { backlog: [ref('sup')] } })).toMatchObject({ kind: 'request', request: { roleMap: { backlog: ['here-sup'] }, members: ['here-a', 'here-b'] } });
    expect(code(map({ roles: { backlog: [ref('a')] } }))).toBe('role_not_allowed');
    expect(code(map({ roles: { backlog: [ref('sup'), ref('a')] } }))).toBe('role_not_allowed');
  });
});

describe('repository', () => {
  it.each(['https://git.example/acme/shop', 'https://git.example/acme/shop.git', 'ssh://git@git.example/acme/shop.git', 'git@git.example:acme/shop'])('%s is the same one', (url) => {
    expect(code(map({}, { origin: () => url }))).toBe('request');
  });
  it.each(['sup', 'a', 'b'])('member %s works in a clone of another one: refused', (id) => {
    expect(map({}, { origin: (m) => (m.friendlyName === `here-${id}` ? 'https://git.example/acme/other' : 'https://git.example/acme/shop') })).toMatchObject({ code: 'repository_mismatch', message: expect.stringContaining(`: here-${id}`), members: [`mem-${id}`] });
  });
  it('an origin that cannot be read: not refused, left open; one that is wrong wins', () => {
    expect(map({}, { origin: (m) => (m.friendlyName === 'here-a' ? null : 'https://git.example/acme/shop') })).toEqual({ kind: 'open', code: 'origin_unknown' });
    expect(code(map({}, { origin: (m) => (m.friendlyName === 'here-a' ? null : 'https://git.example/acme/other') }))).toBe('repository_mismatch');
  });
  it('an order with a folder as its repository: refused', () => {
    expect(code(map({ repositoryUrl: 'C:/shop' }, { origin: () => 'C:/shop' }))).toBe('repository_mismatch');
  });
});

describe('items', () => {
  it.each([[['shop-1', 'shop-1']], [['store-1']], [['shop-1', 'shopping-2']], [['shop']]])('%j: refused', (items) => { expect(code(map({ items }))).toBe('item_not_found'); });
  it('a prefix with a dash', () => { expect(code(map({ items: ['my-shop-1'] }, { project: { supervisorMemberId: 'mem-sup', prefix: 'my-shop' } }))).toBe('request'); });
  it('a project whose prefix is not known yet: left open', () => { expect(map({}, { project: { supervisorMemberId: 'mem-sup', prefix: null } })).toEqual({ kind: 'open', code: 'prefix_unknown' }); });
});

describe('branch and base', () => {
  const bad = ['-x', '/x', '.x', 'x/', 'x.', 'a..b', 'a//b', 'a/.b', 'a.lock', 'a.lock/b', 'HEAD', 'FETCH_HEAD', 'a b', 'a;b', '$(x)', '', 'x'.repeat(201)];
  it.each(bad)('%j is refused as branch and as base', (name) => {
    expect(map({ branch: name })).toMatchObject({ code: 'branch_not_allowed', message: expect.stringContaining('branch name') });
    expect(map({ base: name })).toMatchObject({ code: 'branch_not_allowed', message: expect.stringContaining('base name') });
  });
  it.each(['heads/main', 'HEADS/main', 'refs/heads/main', 'origin/main', 'Origin/Main', 'refs/remotes/origin/main', 'remotes/origin/main', 'tags/v1', 'origin'])('%s is another spelling of a branch: refused as branch and as base', (name) => {
    expect(map({ base: 'release/1', branch: name })).toMatchObject({ code: 'branch_not_allowed', message: expect.stringContaining('plain name') });
    expect(map({ base: name })).toMatchObject({ code: 'branch_not_allowed', message: expect.stringContaining('plain name') });
  });
  it.each(['heads-up/x', 'feat/origin/x', 'originals'])('%s is an ordinary name', (branch) => { expect(code(map({ branch }))).toBe('request'); });
  it.each(['&', '^', '$', '`', "'", '"', ' ', '[', ']', ';', '%'])('%s is in no name of a branch that reaches a command', (c) => {
    expect([map({ branch: `feat/a${c}b` }), map({ base: `rel${c}1` })]).toEqual([expect.objectContaining({ code: 'branch_not_allowed' }), expect.objectContaining({ code: 'branch_not_allowed' })]);
  });
  it.each(['main', 'MAIN'])('%s is the base branch', (branch) => { expect(map({ branch })).toMatchObject({ code: 'branch_not_allowed', message: 'the branch is the base branch' }); });
  it('the default branch of the repository is refused, also when it is not the base', () => {
    expect(map({ base: 'release/1', branch: 'main' })).toMatchObject({ code: 'branch_not_allowed', message: 'the branch is the default branch of the repository' });
    expect(map({ base: 'release/1', branch: 'Main' })).toMatchObject({ code: 'branch_not_allowed' });
    expect(code(map({ base: 'release/1' }))).toBe('request');
  });
  it('a default branch that is not known: left open', () => { expect(map({}, { defaultBranch: null })).toEqual({ kind: 'open', code: 'default_branch_unknown' }); });
});

describe('requirementsFile', () => {
  it.each(['/etc/passwd', '../x', 'a/../../x', 'C:/x', 'a\\b', '-x', 'a\nb', '.git/config', 'sub/.GIT/config', './x', 'a//b', ''])('%j: refused', (requirementsFile) => { expect(code(map({ requirementsFile }))).toBe('requirements_file_refused'); });
  it.each(['docs/req.md', 'a b.md', '.github/x.md'])('%j: passed on', (requirementsFile) => { expect(map({ requirementsFile })).toMatchObject({ request: { requirementsFile } }); });
});

it('a project that is not known here: left open; what is wrong without it is still refused', () => {
  expect(map({}, { project: undefined })).toEqual({ kind: 'open', code: 'project_unknown' });
  expect(code(map({ branch: '-x' }, { project: undefined }))).toBe('branch_not_allowed');
});

it('a stop names its run and its number only', () => {
  expect(mapStopOrder(signedOrder(key, 'stopSprint', 0).payload.body as unknown as OrderBody)).toEqual({ projectId: PROJ, runId: 'run-1', orderNo: 2 });
});
