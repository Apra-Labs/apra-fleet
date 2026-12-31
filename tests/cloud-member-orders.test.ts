import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inFlightAgents } from '../src/services/in-flight-agents.js';
import { addAgent, getAllAgents } from '../src/services/registry.js';
import { signInFile } from '../src/services/vcs-local-sign-in.js';
import { createRig, T, TOKEN, type Rig } from './helpers/member-orders-rig.js';
import { MEM } from './helpers/signed-orders.js';

let rig: Rig;
beforeEach(async () => { rig = await createRig(); });
afterEach(async () => { await rig.close(); });
const target = (n = 'shop-builder') => path.join(rig.main, n);
const files = (f: string) => fs.readFileSync(path.join(rig.data, f), 'utf-8');

describe('a creation', () => {
  it('checks out, registers with link and mark, signs in, and says so in the order of the contract', async () => {
    const o = rig.give('addMember');
    const m = rig.start();
    await rig.list(m);
    expect(rig.lines.join('\n')).not.toMatch(/failed/);
    expect(rig.last(o)).toEqual({ state: 'applied', workFolder: target(), madeByOrder: true });
    expect(rig.reports.map((r) => `${r.body.state}${r.body.step ? `:${r.body.step}` : ''}`)).toEqual(['received:check', 'begun', 'begun:check', 'begun:checkout', 'begun:register', 'begun:git-sign-in', 'applied']);
    expect(rig.reports[1].body.workFolder).toBe(target());
    const a = rig.member()!;
    expect(a).toMatchObject({ friendlyName: 'builder', workFolder: target(), unattended: 'auto', cloudMember: { id: MEM }, cloudOrder: { memberId: MEM, joinedAt: rig.joinedAt, folder: 'shop-builder' } });
    expect(a.vcsCredentials?.github).toMatchObject({ memberScoped: true, cloudSecret: { id: 'sec-1' } });
    expect(a.vcsCredentials?.github.cloudSecret?.removal).toBeUndefined();
    expect(fs.existsSync(path.join(target(), 'README.md'))).toBe(true);
    expect(rig.leftovers()).toEqual([]);
    expect(m.open()).toBe(false);
    // The token is in no log line, report or order file.
    for (const text of [rig.lines.join('\n'), JSON.stringify(rig.reports), files('cloud-member-orders.json'), files('cloud-order-numbers.json')]) expect(text).not.toContain(TOKEN);
  }, 60_000);

  it('makes nothing before the 200 to `begun`, and nothing at all when the order is over then', async () => {
    const o = rig.give('addMember');
    const m = rig.start();
    rig.fault = (_w, b) => (b?.state === 'begun' ? 'drop' : undefined);
    await rig.list(m);
    await rig.list(m);
    expect(rig.clones).toEqual([]);
    expect(m.open()).toBe(true);
    rig.orders.get(o.orderId)!.end = 'expired';
    rig.fault = (_w, b) => (b?.state === 'begun' ? new Response('{"error":{"code":"order.expired"}}', { status: 409 }) : undefined);
    await rig.list(m);
    expect(rig.clones).toEqual([]);
    expect(rig.log().get(o.orderId)!.state).toBe('over');
    expect(rig.reports.some((r) => r.body.state === 'refused')).toBe(false);
    expect(getAllAgents()).toEqual([]);
  });

  it('refuses with everything it found, and leaves nothing behind', async () => {
    addAgent({ id: 'x', friendlyName: 'Builder', agentType: 'local', workFolder: rig.root, createdAt: '' } as any);
    fs.mkdirSync(target());
    fs.writeFileSync(path.join(target(), 'mine.txt'), 'x');
    rig.allowed = [];
    const o = rig.give('addMember');
    await rig.list(rig.start());
    const r = rig.last(o)!;
    expect(r).toMatchObject({ state: 'refused', code: 'name_taken', onDevice: false });
    expect(r.findings!.map((f) => f.code)).toEqual(['name_taken', 'folder_not_empty', 'repository_not_allowed']);
    expect(r.findings![2].message).toContain('apra-fleet cloud allow-git github.com/acme');
    expect(rig.signIns).toEqual([]);
    expect(fs.readdirSync(rig.main)).toEqual(['shop-builder']);
    expect(rig.reports.some((x) => x.body.state === 'begun')).toBe(false);
  });

  it('waits for the secret, and takes the reason from the value route', async () => {
    const entry = rig.entry;
    rig.entry = null;
    const o = rig.give('addMember');
    const m = rig.start();
    await rig.list(m);
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'received', waiting: { code: 'git_secret_missing' } });
    expect(rig.requests.filter((r) => r.includes('/value'))).toHaveLength(1);
    rig.entry = entry;
    await rig.list(m);
    expect(rig.state(o)).toBe('applied');
    rig.entry = null;
    rig.value = () => new Response('{"error":{"code":"expired"}}', { status: 403 });
    const p = rig.give('addMember', { memberId: 'mem-2', name: 'two', folder: 'two' });
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'refused', code: 'git_secret_expired' });
  }, 60_000);

  it('does not use a secret whose policy is deny, or that is not for this member', async () => {
    rig.entry.networkPolicy = 'deny';
    const o = rig.give('addMember');
    const m = rig.start();
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ code: 'git_secret_denied' });
    rig.entry = { ...rig.entry, networkPolicy: 'allow', members: ['another'], deviceLinked: true };
    rig.value = () => new Response('{"error":{"code":"not_linked"}}', { status: 403 });
    const p = rig.give('addMember', { orderNo: 2 });
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ code: 'git_secret_missing' });
    expect(rig.signIns.filter(Boolean)).toEqual([]);
  });

  it('asks no server with a secret that is for another one, or when a git setting leads elsewhere', async () => {
    const m = rig.start();
    const o = rig.give('addMember', { git: { provider: 'bitbucket', secretId: 'sec-1' } });
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'git_host_not_allowed', onDevice: false });
    rig.addressOf = () => 'https://mirror.example.com/acme/shop.git';
    const p = rig.give('addMember', { orderNo: 2 });
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'refused', code: 'git_host_not_allowed', onDevice: false });
    expect([rig.signIns, rig.clones]).toEqual([[], []]);
  });

  it('refuses a secret that was deleted on this device, also when the cloud still gives it', async () => {
    rig.detached = true;
    rig.value = () => new Response('{"value":"x","valueVersion":1}', { status: 200 });
    const o = rig.give('addMember');
    await rig.list(rig.start());
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'git_secret_missing', onDevice: false });
    expect(rig.last(o)!.message).toContain('link it again');
    expect(rig.reports.some((r) => r.body.waiting)).toBe(false);
  });

  it('undoes nothing from the registration on', async () => {
    const o = rig.give('addMember');
    const first = rig.start();
    rig.device.signIn = async () => { first.stop(); throw new Error('the process ends here'); };
    await rig.list(first);
    rig.detached = true;
    await rig.list(rig.start());
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'git_secret_missing', onDevice: true, madeByOrder: true });
    expect(rig.member()).toBeDefined();
    expect(fs.existsSync(path.join(target(), 'README.md'))).toBe(true);
  }, 60_000);

  it('leaves its checkout when a person has a member in it by the time it is undone', async () => {
    const o = rig.give('addMember');
    const m = rig.start();
    rig.device.register = async () => {
      addAgent({ id: 'mine', friendlyName: 'mine', agentType: 'local', workFolder: target(), createdAt: '' } as any);
      return { registered: false, composed: false };
    };
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'register_failed', onDevice: false });
    expect(fs.existsSync(path.join(target(), 'README.md'))).toBe(true);
    expect(getAllAgents().map((a) => a.id)).toEqual(['mine']);
    expect(m.open()).toBe(false);
  }, 60_000);

  it('undoes a checkout that failed; an unreachable server is waited for', async () => {
    rig.trouble = 'no-space';
    const o = rig.give('addMember');
    const m = rig.start();
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', step: 'checkout', code: 'disk_space', onDevice: false });
    expect(fs.readdirSync(rig.main)).toEqual([]);
    rig.trouble = 'unreachable';
    const p = rig.give('addMember', { orderNo: 2 });
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'begun', step: 'checkout', waiting: { code: 'server_unreachable' } });
    expect(fs.readdirSync(rig.main)).toEqual([]);
    rig.trouble = null;
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'applied' });
  }, 60_000);

  it('uses a checkout of the repository that is there, and never deletes it when the creation fails', async () => {
    const dir = rig.checkout('shop-builder');
    fs.writeFileSync(path.join(dir, 'work.txt'), 'not committed');
    const o = rig.give('addMember');
    const m = rig.start();
    const register = rig.device.register;
    rig.device.register = async () => ({ registered: false, composed: false });
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'register_failed', onDevice: false });
    expect(fs.readFileSync(path.join(dir, 'work.txt'), 'utf-8')).toBe('not committed');
    rig.device.register = register;
    const p = rig.give('addMember', { orderNo: 2 });
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'applied', notes: ['checkout_reused', 'uncommitted_work'] });
    expect(rig.clones).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'work.txt'))).toBe(true);
  }, 60_000);

  it.each([
    ['folder_other_repository', () => { rig.checkout('shop-builder', 'https://github.com/other/thing.git'); }],
    ['folder_in_sprint', () => { rig.checkout('shop-builder'); rig.use = 'in-use'; }],
    ['folder_other_backlog', () => { fs.mkdirSync(path.join(rig.checkout('shop-builder'), '.beads', 'embeddeddolt'), { recursive: true }); }],
    ['folder_not_empty', () => { rig.checkout('Shop-Builder'); }],
    ['main_folder_not_set', () => { rig.mainFolder = undefined; }],
    ['folder_in_use', () => { const d = rig.checkout('shop-builder'); addAgent({ id: 'x', friendlyName: 'other', agentType: 'local', workFolder: d, createdAt: '' } as any); }],
    ['folder_outside', () => { const out = path.join(rig.root, 'elsewhere'); fs.mkdirSync(out); fs.symlinkSync(out, target(), 'junction'); }],
  ])('refuses with %s', async (code, prepare) => {
    prepare();
    const o = rig.give('addMember');
    await rig.list(rig.start());
    expect(rig.last(o)).toMatchObject({ state: 'refused', code });
  }, 60_000);

  it('sets up the backlog only when the order has one, and "Try again" does only what is missing', async () => {
    rig.beadsWork = false;
    const plain = rig.give('addMember', { memberId: 'mem-2', name: 'two', folder: 'two', git: undefined });
    const m = rig.start();
    await rig.list(m);
    expect(rig.state(plain)).toBe('applied');
    expect(rig.beads).toEqual([]);
    const o = rig.give('addMember', { backlog: { prefix: 'acme' } });
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', step: 'backlog', code: 'backlog_failed', onDevice: true, madeByOrder: true });
    const { id } = rig.member()!;
    const clones = rig.clones.length;
    rig.beadsWork = true;
    const p = rig.give('addMember', { orderNo: 2, backlog: { prefix: 'acme' } });
    await rig.list(m);
    expect(rig.last(p)).toEqual({ state: 'applied', workFolder: target(), madeByOrder: true });
    expect(rig.member()!.id).toBe(id);
    expect(rig.clones).toHaveLength(clones);
  }, 60_000);

  it('gets the backlog with the git sign-in that it was given right before', async () => {
    const o = rig.give('addMember', { backlog: { prefix: 'acme' } });
    await rig.list(rig.start());
    expect(rig.last(o)).toMatchObject({ state: 'applied' });
    expect(rig.beads.some((c) => c.includes('bootstrap') && !c.includes('--dry-run'))).toBe(true);
    expect(new Set(rig.beadsSignIn)).toEqual(new Set(['sec-1']));
  }, 60_000);

  it('never sends a final report again that the cloud did not accept', async () => {
    const o = rig.give('addMember');
    const m = rig.start();
    rig.fault = (_w, b) => (b?.state === 'applied' ? new Response('{"error":{"code":"bad_args"}}', { status: 400 }) : undefined);
    for (let i = 0; i < 3; i++) await rig.list(m);
    expect(rig.reports.filter((r) => r.body.state === 'applied')).toEqual([]);
    expect(rig.requests.filter((r) => r.endsWith('/outcome')).length).toBe(rig.reports.length + 1);
    expect(rig.log().get(o.orderId)).toMatchObject({ state: 'applied', reported: true });
  }, 60_000);

  it('changes nothing of a member that is linked and that no order made', async () => {
    addAgent({ id: 'own', friendlyName: 'mine', agentType: 'local', workFolder: rig.root, createdAt: '', cloudMember: { id: MEM, deviceId: rig.creds.deviceId } } as any);
    const before = JSON.stringify(getAllAgents());
    const o = rig.give('addMember');
    const m = rig.start();
    await rig.list(m);
    expect(rig.last(o)).toEqual({ state: 'applied', workFolder: rig.root, madeByOrder: false });
    expect(rig.reports.some((r) => r.body.state === 'begun')).toBe(false);
    const p = rig.give('removeMember');
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'refused', code: 'not_managed', onDevice: true, madeByOrder: false });
    expect(JSON.stringify(getAllAgents())).toBe(before);
  });

  it('refuses a lower or the same number, also without the log', async () => {
    const o = rig.give('addMember', { orderNo: 5 });
    const m = rig.start();
    await rig.list(m);
    expect(rig.state(o)).toBe('applied');
    m.stop();
    fs.rmSync(path.join(rig.data, 'cloud-member-orders.json'));
    const p = rig.give('removeMember', { orderNo: 5 });
    await rig.list(rig.start());
    expect(rig.last(p)).toMatchObject({ state: 'refused', code: 'order_superseded', onDevice: true, madeByOrder: true });
    expect(rig.member()).toBeDefined();
  }, 60_000);
});

describe('a removal', () => {
  const made = async (over: Record<string, unknown> = {}) => { const m = rig.start(); const o = rig.give('addMember', over); await rig.list(m); expect(rig.state(o)).toBe('applied'); return m; };

  it.each([[true, false], [false, true]])('takes the member away; deleteFolder %s', async (deleteFolder, there) => {
    const m = await made();
    const id = rig.member()!.id;
    const o = rig.give('removeMember', { deleteFolder });
    await rig.list(m);
    expect(rig.last(o)).toEqual({ state: 'applied' });
    expect(getAllAgents().some((a) => a.id === id)).toBe(false);
    expect(fs.existsSync(target())).toBe(there);
    // The cloud never gives one, and it is not made again.
    const p = rig.give('addMember', { orderNo: 9 });
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'refused', code: 'removed' });
  }, 60_000);

  it('deletes links in the folder, never what they lead to', async () => {
    const m = await made();
    const out = path.join(rig.root, 'precious');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'a'), 'a');
    fs.symlinkSync(out, path.join(target(), 'link'), 'junction');
    rig.give('removeMember');
    await rig.list(m);
    expect(fs.existsSync(target())).toBe(false);
    expect(fs.readFileSync(path.join(out, 'a'), 'utf-8')).toBe('a');
  }, 60_000);

  it.each([
    ['folder_outside', () => { rig.mainFolder = path.join(rig.root, 'data'); }],
    ['folder_in_use', () => { addAgent({ id: 'y', friendlyName: 'y', agentType: 'local', workFolder: path.join(target(), 'sub'), createdAt: '' } as any); }],
    ['folder_in_sprint', () => { rig.use = 'in-use'; }],
  ])('is refused with %s before anything is taken away', async (code, prepare) => {
    const m = await made();
    prepare();
    const o = rig.give('removeMember');
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code, onDevice: true, madeByOrder: true });
    expect(rig.member()?.vcsCredentials?.github).toBeDefined();
    expect(fs.existsSync(target())).toBe(true);
  }, 60_000);

  it('is refused while something works on the member; once it has begun it waits for that', async () => {
    const m = await made();
    const { id } = rig.member()!;
    inFlightAgents.add(id);
    try {
      const o = rig.give('removeMember');
      await rig.list(m);
      expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'member_busy', onDevice: true, madeByOrder: true });
      inFlightAgents.delete(id);
      const p = rig.give('removeMember', { orderNo: 3 });
      rig.fault = (_w, b) => { if (b?.state === 'begun') inFlightAgents.add(id); return undefined; };
      await rig.list(m);
      await rig.list(m);
      expect(rig.last(p)).toMatchObject({ state: 'begun', step: 'remove', waiting: { code: 'member_busy' } });
      expect(rig.last(p)!.waiting!.message).toContain('"builder"; end the prompt or command');
      expect(rig.reports.filter((r) => r.orderId === p.orderId && r.body.waiting)).toHaveLength(1);
      expect(rig.member()?.vcsCredentials?.github).toBeDefined();
      expect(fs.existsSync(path.join(target(), 'README.md'))).toBe(true);
      expect(m.open()).toBe(true);
      rig.fault = () => undefined;
      inFlightAgents.delete(id);
      await rig.list(m);
      expect(rig.last(p)).toEqual({ state: 'applied' });
      expect(fs.existsSync(target())).toBe(false);
    } finally { inFlightAgents.delete(id); }
  }, 60_000);

  it('waits for the file of the git sign-in and names it, and for the registry', async () => {
    const m = await made();
    const file = await signInFile(rig.member()!, 'github');
    // A folder in its place: no system deletes that as a file.
    fs.rmSync(file);
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'x'), '');
    const unregister = rig.device.unregister;
    const o = rig.give('removeMember');
    await rig.list(m);
    // No program holds it: not member_busy.
    expect(rig.last(o)).toMatchObject({ state: 'begun', step: 'remove', waiting: { code: 'removal_blocked' } });
    expect(rig.last(o)!.waiting!.message).toContain(file);
    expect(rig.member()).toBeDefined();
    fs.rmSync(file, { recursive: true });
    rig.device.unregister = async () => false;
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'begun', waiting: { code: 'removal_blocked', message: expect.stringContaining('could not be removed yet') } });
    expect(fs.existsSync(target())).toBe(true);
    rig.device.unregister = unregister;
    await rig.list(m);
    expect(rig.last(o)).toEqual({ state: 'applied' });
  }, 60_000);

  it('says when the folder is left, and a later order goes on with it', async () => {
    const m = await made();
    const del = rig.device.deleteFolder;
    rig.device.deleteFolder = async () => false;
    const o = rig.give('removeMember');
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'folder_not_deleted', onDevice: false });
    expect(rig.beats).toBe(1);
    rig.device.deleteFolder = del;
    const p = rig.give('removeMember', { orderNo: 3 });
    await rig.list(m);
    expect(rig.last(p)).toEqual({ state: 'applied' });
    expect(fs.existsSync(target())).toBe(false);
  }, 60_000);

  it('never deletes a folder that no order made', async () => {
    fs.mkdirSync(target());
    const o = rig.give('removeMember', { orderNo: 1 });
    await rig.list(rig.start());
    expect(rig.last(o)).toEqual({ state: 'applied', notes: ['folder_kept'] });
    expect(fs.existsSync(target())).toBe(true);
  });

  it('is finished after it began, also when the cloud ended it meanwhile', async () => {
    const m = await made();
    const o = rig.give('removeMember');
    rig.fault = (_w, b) => { if (b?.step === 'remove') { rig.orders.delete(o.orderId); } return undefined; };
    await rig.list(m);
    expect(rig.member()).toBeUndefined();
    expect(fs.existsSync(target())).toBe(false);
    expect(rig.log().get(o.orderId)).toMatchObject({ state: 'applied', reported: true });
  }, 60_000);

  it('during the checkout ends the creation: it is undone, and the removal is applied', async () => {
    const o = rig.give('addMember');
    const m = rig.start();
    let p: any;
    rig.during = async (signal) => {
      p = rig.give('removeMember');
      m.take(rig.creds, [rig.orders.get(p.orderId) as any], true);
      await new Promise<void>((ok) => { signal!.addEventListener('abort', () => ok()); });
    };
    await rig.list(m);
    expect(rig.log().get(o.orderId)!.state).toBe('over');
    expect(rig.last(p)).toEqual({ state: 'applied' });
    expect(fs.readdirSync(rig.main)).toEqual([]);
    expect(getAllAgents()).toEqual([]);
  }, 60_000);
});

describe('the log is lost, or cannot be read', () => {
  it('only reports an order that is listed as begun', async () => {
    const o = rig.give('addMember');
    rig.orders.get(o.orderId)!.state = 'begun';
    rig.clock = T + 100 * 3_600_000;
    await rig.list(rig.start());
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'order_log_lost', onDevice: false });
    expect(rig.last(o)!.message).toContain(target());
    expect(rig.clones).toEqual([]);
    const p = rig.give('removeMember');
    rig.orders.get(p.orderId)!.state = 'begun';
    await rig.list(rig.start());
    expect(rig.last(p)).toEqual({ state: 'applied' });
  });

  it('reports a finished creation as applied, and never does a removal from it', async () => {
    const o = rig.give('addMember');
    const m = rig.start();
    await rig.list(m);
    m.stop();
    fs.rmSync(path.join(rig.data, 'cloud-member-orders.json'));
    Object.assign(rig.orders.get(o.orderId)!, { state: 'begun', end: undefined });
    await rig.list(rig.start());
    expect(rig.last(o)).toEqual({ state: 'applied', workFolder: target(), madeByOrder: true });
    const p = rig.give('removeMember');
    rig.orders.get(p.orderId)!.state = 'begun';
    await rig.list(rig.start());
    expect(rig.last(p)).toMatchObject({ code: 'order_log_lost', onDevice: true, madeByOrder: true });
    expect(rig.member()).toBeDefined();
  }, 60_000);

  it('says nothing and does nothing while the log or the numbers cannot be read', async () => {
    fs.mkdirSync(path.join(rig.data, 'cloud-member-orders.json'));
    const o = rig.give('addMember');
    const m = rig.start();
    rig.orders.get(o.orderId)!.state = 'begun';
    await rig.list(m);
    expect(rig.reports).toEqual([]);
    expect(m.open()).toBe(true);
    fs.rmdirSync(path.join(rig.data, 'cloud-member-orders.json'));
    fs.writeFileSync(path.join(rig.data, 'cloud-order-numbers.json'), 'broken');
    rig.orders.get(o.orderId)!.state = 'sent';
    await rig.list(m);
    expect(rig.reports).toEqual([]);
    expect(rig.clones).toEqual([]);
  });
});

/**
 * The process ends at every write of the log, before it is on disk; a new one
 * goes on with the same files. What is there in the end is the same each time.
 */
describe('a crash at any write', () => {
  const run = async (cmd: 'addMember' | 'removeMember', at: number): Promise<{ reached: boolean; o: any }> => {
    if (cmd === 'removeMember') { const m = rig.start(); rig.give('addMember'); await rig.list(m); m.stop(); await m.idle(); }
    const o = rig.give(cmd);
    const first = rig.start();
    rig.writes = 0;
    rig.stopAtWrite = at;
    await rig.list(first);
    const reached = rig.writes >= at;
    first.stop();
    await first.idle();
    rig.stopAtWrite = 0;
    const second = rig.start();
    for (let i = 0; i < 3; i++) await rig.list(second);
    return { reached, o };
  };
  // The third write is `applying`: the number was raised right before it.
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14])('of a creation: %i', async (at) => {
    const { reached, o } = await run('addMember', at);
    if (at <= 10) expect(reached).toBe(true);
    const r = rig.last(o)!;
    expect(rig.leftovers()).toEqual([]);
    if (r.state === 'refused') {
      expect(r).toMatchObject({ code: 'order_superseded', onDevice: false });
      expect(at).toBe(3);
      expect(fs.readdirSync(rig.main)).toEqual([]);
    } else {
      expect(r).toEqual({ state: 'applied', workFolder: target(), madeByOrder: true });
      expect(getAllAgents()).toHaveLength(1);
      expect(rig.member()!.vcsCredentials!.github.cloudSecret!.removal).toBeUndefined();
    }
  }, 90_000);

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('of a removal: %i', async (at) => {
    const { o } = await run('removeMember', at);
    const r = rig.last(o)!;
    if (r.state === 'refused') {
      expect(r).toMatchObject({ code: 'order_superseded', onDevice: true, madeByOrder: true });
      expect(at).toBe(3);
      expect(rig.member()).toBeDefined();
    } else {
      expect(r).toEqual({ state: 'applied' });
      expect(getAllAgents()).toEqual([]);
      expect(fs.readdirSync(rig.main)).toEqual([]);
    }
  }, 90_000);

  /** Ends during the checkout, and starts again while the device does not have its secrets yet. */
  const half = async (without: 'manifestKnown' | 'valueThere') => {
    const o = rig.give('addMember');
    const first = rig.start();
    const move = rig.device.moveFolder;
    rig.device.moveFolder = async (from, to) => { await move(from, to); first.stop(); throw new Error('the process ends here'); };
    await rig.list(first);
    rig[without] = false;
    const m = rig.start();
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'begun', waiting: { code: 'git_secret_missing' } });
    expect(fs.existsSync(target())).toBe(true);
    return { o, m };
  };
  it.each(['manifestKnown', 'valueThere'] as const)('goes on when the device has its secrets again: %s', async (without) => {
    const { o, m } = await half(without);
    rig[without] = true;
    await rig.list(m);
    expect(rig.last(o)).toEqual({ state: 'applied', workFolder: target(), madeByOrder: true });
    expect(rig.clones).toHaveLength(1);
  }, 60_000);
  it('waits for them ten minutes at most, then undoes what it made', async () => {
    const { o, m } = await half('manifestKnown');
    for (let i = 0; i < 11; i++) await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'git_secret_missing', onDevice: false });
    expect(fs.readdirSync(rig.main)).toEqual([]);
  }, 60_000);

  it('while a checkout is undone: the rest of it is never put in place', async () => {
    const o = rig.give('addMember');
    const first = rig.start();
    rig.device.register = async () => ({ registered: false, composed: false });
    rig.device.deleteFolder = async (dir) => { fs.rmSync(path.join(dir, 'README.md')); first.stop(); throw new Error('the process ends here'); };
    await rig.list(first);
    expect(rig.leftovers()).toHaveLength(1);
    await rig.list(rig.start());
    expect(rig.last(o)).toMatchObject({ state: 'applied' });
    expect(fs.existsSync(path.join(target(), 'README.md'))).toBe(true);
    expect(rig.leftovers()).toEqual([]);
  }, 60_000);

  it('between the checkout and its place: another folder that is there is never deleted', async () => {
    const o = rig.give('addMember');
    const first = rig.start();
    const move = rig.device.moveFolder;
    rig.device.moveFolder = async (from, to) => { await move(from, to); first.stop(); throw new Error('gone'); };
    await rig.list(first);
    fs.renameSync(target(), target('mine-now'));
    fs.mkdirSync(target());
    fs.writeFileSync(path.join(target(), 'person.txt'), 'x');
    await rig.list(rig.start());
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'folder_not_empty' });
    expect(fs.existsSync(path.join(target(), 'person.txt'))).toBe(true);
    expect(fs.existsSync(target('mine-now'))).toBe(true);
  }, 60_000);
});
