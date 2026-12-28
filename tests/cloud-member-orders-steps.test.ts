import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signInFile } from '../src/services/vcs-local-sign-in.js';
import { createRig, type Rig } from './helpers/member-orders-rig.js';
import { MEM } from './helpers/signed-orders.js';

let rig: Rig;
beforeEach(async () => { rig = await createRig(); });
afterEach(async () => { await rig.close(); });
const target = () => path.join(rig.main, 'shop-builder');

/**
 * Member orders are done one at a time. So each step after `begun` ends the
 * order, or says what it waits for; a removal that waits lets the others pass.
 */
describe('a step after `begun` that does not work', () => {
  const OTHER = { memberId: 'mem-2', name: 'two', folder: 'two', git: undefined };
  const made = async () => { const m = rig.start(); const o = rig.give('addMember'); await rig.list(m); expect(rig.state(o)).toBe('applied'); return m; };
  const crash = async (m: { stop(): void; idle(): Promise<void> }) => { m.stop(); await m.idle(); };

  it('a folder that a person deleted before the removal counts as removed, and the next member has its turn', async () => {
    const m = await made();
    const file = await signInFile(rig.member()!, 'github');
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(target(), { recursive: true });
    const o = rig.give('removeMember');
    const p = rig.give('addMember', OTHER);
    await rig.list(m);
    expect(rig.last(o)).toEqual({ state: 'applied' });
    expect([rig.member(), fs.existsSync(file)]).toEqual([undefined, false]);
    expect(rig.state(p)).toBe('applied');
  }, 60_000);

  it.each([false, true])('a folder that goes between `begun` and the git sign-in; the server starts again: %s', async (again) => {
    let m = await made();
    const file = await signInFile(rig.member()!, 'github');
    const o = rig.give('removeMember');
    rig.fault = (_w, b) => { if (b?.state === 'begun') { fs.rmSync(target(), { recursive: true, force: true }); if (again) m.stop(); } return undefined; };
    await rig.list(m);
    rig.fault = () => undefined;
    if (again) { await m.idle(); expect(rig.member()).toBeDefined(); m = rig.start(); await rig.list(m); }
    expect(rig.last(o)).toEqual({ state: 'applied' });
    expect([rig.member(), fs.existsSync(file)]).toEqual([undefined, false]);
  }, 60_000);

  it.each(['checkRemove', 'signOut', 'unregister'] as const)('a removal says that it waits while %s fails, also after a restart, and lets another member pass', async (what) => {
    let m = await made();
    let begun = false;
    rig.fault = (_w, b) => { if (b?.state === 'begun') begun = true; return undefined; };
    const breakIt = () => { const real = rig.device[what] as any; (rig.device as any)[what] = async (...a: any[]) => { if (begun) throw Object.assign(new Error('secret text'), { code: 'EIO' }); return real(...a); }; return () => { (rig.device as any)[what] = real; }; };
    breakIt();
    const p = rig.give('addMember', OTHER);
    const o = rig.give('removeMember');
    const waits = async () => {
      await rig.list(m);
      expect(rig.last(o)).toMatchObject({ state: 'begun', step: 'remove', waiting: { code: 'removal_blocked', message: expect.stringContaining('"builder" could not be removed yet: the device could not do it (EIO)') } });
      expect(rig.state(p)).toBe('applied');
      expect(rig.member()).toBeDefined();
      expect(fs.existsSync(target())).toBe(true);
    };
    await waits();
    await waits();
    await crash(m);
    m = rig.start();
    const repair = breakIt();
    await waits();
    // Said once in each state, and nothing of the failure itself.
    expect(rig.reports.filter((r) => r.orderId === o.orderId && r.body.waiting)).toHaveLength(1);
    expect(JSON.stringify(rig.reports)).not.toContain('secret text');
    repair();
    await rig.list(m);
    expect([rig.last(o), rig.state(p)]).toEqual([{ state: 'applied' }, 'applied']);
  }, 90_000);

  it('a removal whose check never ends well before `begun` waits too, and changes nothing', async () => {
    const m = await made();
    const real = rig.device.checkRemove;
    rig.device.checkRemove = async () => { throw new Error('x'); };
    const o = rig.give('removeMember');
    const p = rig.give('addMember', OTHER);
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'received', waiting: { code: 'removal_blocked' } });
    expect(rig.state(p)).toBe('applied');
    rig.device.checkRemove = real;
    await rig.list(m);
    expect(rig.last(o)).toEqual({ state: 'applied' });
  }, 60_000);

  it('a removal whose step never answers says so, and nothing else is done for the member until that ends', async () => {
    const m0 = await made();
    await crash(m0);
    const m = rig.start({ limitMs: (what) => (what === 'signOut' ? 50 : undefined) });
    const real = rig.device.signOut;
    let go = () => {};
    let calls = 0;
    rig.device.signOut = async (a) => { calls++; await new Promise<void>((ok) => { go = ok; }); return real(a); };
    const o = rig.give('removeMember');
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'begun', waiting: { code: 'removal_blocked', message: expect.stringContaining('no answer within') } });
    await rig.list(m);
    expect(calls).toBe(1);
    expect(rig.last(o)!.waiting!.message).toContain('restart the fleet server');
    rig.device.signOut = real;
    go();
    // The late one ends by itself.
    await vi.waitFor(async () => { await rig.list(m); expect(rig.last(o)).toEqual({ state: 'applied' }); }, { timeout: 30_000 });
  }, 90_000);

  it.each(['againstDeletion', 'deleteFolder'] as const)('a removal ends when the member is gone and %s fails', async (what) => {
    const m = await made();
    const real = rig.device[what] as any;
    (rig.device as any)[what] = async (...a: any[]) => { if (!rig.member()) throw new Error('x'); return real(...a); };
    const o = rig.give('removeMember');
    const p = rig.give('addMember', OTHER);
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'folder_not_deleted', onDevice: false });
    expect(rig.state(p)).toBe('applied');
    (rig.device as any)[what] = real;
    const q = rig.give('removeMember', { orderNo: 3 });
    await rig.list(m);
    expect(rig.last(q)).toEqual({ state: 'applied' });
    expect(fs.existsSync(target())).toBe(false);
  }, 60_000);

  describe.each(['throws', 'never answers'] as const)('a step of a creation %s', (how) => {
    it.each([
      ['checkAdd', 'checkout_failed', false], ['clone', 'checkout_failed', false], ['moveFolder', 'checkout_failed', false], ['register', 'register_failed', false],
      ['compose', 'register_failed', true], ['signIn', 'git_sign_in_failed', true], ['backlogDone', 'backlog_failed', true], ['backlog', 'backlog_failed', true], ['largeFiles', null, true],
    ] as const)('%s: it ends, and the next member has its turn', async (what, code, onDevice) => {
      // Only of the first member, and only after `begun`.
      const itsTurn = () => rig.log().all().some((e) => e.state === 'applying' && e.memberId === MEM);
      const m = rig.start({ limitMs: (w) => (w === what && how === 'never answers' && itsTurn() ? 50 : undefined) });
      const real = rig.device[what] as any;
      let go = () => {};
      (rig.device as any)[what] = async (...a: any[]) => {
        if (!itsTurn()) return real(...a);
        if (how === 'throws') throw new Error('x');
        await new Promise<void>((ok) => { go = ok; });
        return real(...a);
      };
      if (what === 'compose') { const reg = rig.device.register; rig.device.register = async (...a) => ({ ...await reg(...a), composed: false }); }
      const o = rig.give('addMember', { backlog: { prefix: 'acme' } });
      const p = rig.give('addMember', OTHER);
      await rig.list(m);
      // A late one holds up only the rest of its own member.
      if (what === 'largeFiles' && how === 'never answers') expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'backlog_failed', onDevice });
      else if (code) expect(rig.last(o)).toMatchObject({ state: 'refused', code, onDevice });
      else expect(rig.last(o)).toMatchObject({ state: 'applied', notes: ['large_files_missing'] });
      expect(rig.state(p)).toBe('applied');
      (rig.device as any)[what] = real;
      go();
      // What it left goes when the late one has ended; what a late registration made is found by "Try again".
      await vi.waitFor(async () => { await rig.list(m); expect(m.open()).toBe(false); }, { timeout: 30_000 });
      expect(rig.leftovers()).toEqual([]);
      expect(fs.existsSync(target())).toBe(rig.member() !== undefined);
      if (!code) return;
      const q = rig.give('addMember', { orderNo: 2, backlog: { prefix: 'acme' } });
      await vi.waitFor(async () => { await rig.list(m); expect(rig.last(q)).toMatchObject({ state: 'applied', madeByOrder: true }); }, { timeout: 30_000 });
    }, 90_000);
  });

  it('says that the folder is gone when a step after the registration fails for that', async () => {
    const o = rig.give('addMember');
    const reg = rig.start();
    const real = rig.device.signIn;
    rig.device.signIn = async (...a) => { fs.rmSync(target(), { recursive: true, force: true }); return real(...a); };
    await rig.list(reg);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'git_sign_in_failed', onDevice: true });
    expect(rig.last(o)!.message).toContain('remove the member in the console');
  }, 60_000);
});

describe('whose turn it is while a removal waits', () => {
  const plain = (n: string, over: Record<string, unknown> = {}) => ({ memberId: `mem-${n}`, name: n, folder: n, git: undefined, ...over });
  /** Members made by orders, and removals of them that cannot go on while `blocked` has their id. */
  const blocked = new Set<string>();
  /** What was begun or tried, in order; and never two at once. */
  let turns: string[];
  let running = 0;
  const start = () => {
    const m = rig.start();
    const { signOut, register } = rig.device;
    const turn = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      expect(++running).toBe(1);
      turns.push(name);
      try { await new Promise((ok) => setTimeout(ok, 5)); return await fn(); } finally { running--; }
    };
    rig.device.signOut = (a) => turn(`remove ${a.friendlyName}`, async () => { if (blocked.has(a.friendlyName)) throw new Error('x'); return signOut(a); });
    rig.device.register = (args, ...rest) => turn(`make ${args.name}`, () => register(args, ...rest));
    return m;
  };
  const made = async (...names: string[]) => { const m = start(); for (const n of names) rig.give('addMember', plain(n)); await rig.list(m); for (const n of names) expect(rig.member(`mem-${n}`)).toBeDefined(); turns = []; return m; };
  const removal = (n: string, orderNo = 2) => rig.give('removeMember', { memberId: `mem-${n}`, folder: n, orderNo });
  beforeEach(() => { blocked.clear(); turns = []; running = 0; });

  it('after a restart the others go first, and then the removal is tried again', async () => {
    const m = await made('a');
    blocked.add('a');
    const o = removal('a');
    await rig.list(m);
    expect(turns).toEqual(['remove a']);
    m.stop();
    await m.idle();
    const p = rig.give('addMember', plain('b'));
    const n = start();
    await rig.list(n);
    expect(turns).toEqual(['remove a', 'make b', 'remove a']);
    expect([rig.state(p), rig.state(o)]).toEqual(['applied', 'begun']);
    expect(rig.last(o)).toMatchObject({ state: 'begun', waiting: { code: 'removal_blocked' } });
    expect(n.open()).toBe(true);
    blocked.clear();
    await rig.list(n);
    expect([rig.last(o), n.open()]).toEqual([{ state: 'applied' }, false]);
  }, 60_000);

  it.each([false, true])('an order for the same member, or for its folder in another spelling, waits for it; the server starts again: %s', async (again) => {
    let m = await made('a');
    blocked.add('a');
    const o = removal('a');
    await rig.list(m);
    if (again) { m.stop(); await m.idle(); m = start(); }
    const same = rig.give('addMember', plain('a', { orderNo: 3 }));
    const folder = rig.give('addMember', plain('c', { folder: 'A' }));
    const p = rig.give('addMember', plain('b'));
    await rig.list(m);
    await rig.list(m);
    expect(rig.last(same)).toMatchObject({ state: 'received', waiting: { code: 'other_order', message: expect.stringContaining('removal of this member') } });
    expect(rig.last(folder)).toMatchObject({ state: 'received', waiting: { code: 'other_order', message: expect.stringContaining('another member from the folder') } });
    expect(rig.state(p)).toBe('applied');
    expect(rig.member('mem-c')).toBeUndefined();
    blocked.clear();
    await rig.list(m);
    expect([rig.last(o), rig.state(folder)]).toEqual([{ state: 'applied' }, 'applied']);
    expect(rig.last(same)).toMatchObject({ state: 'refused', code: 'removed' });
  }, 90_000);

  it('two that wait hold up neither a new order nor each other, and are tried once after a pause', async () => {
    const m = await made('a', 'b', 'c');
    blocked.add('a').add('b');
    const [a, b] = [removal('a'), removal('b')];
    await rig.list(m);
    expect([...turns].sort()).toEqual(['remove a', 'remove b']);
    // Lists that come at once: no other try.
    for (let i = 0; i < 3; i++) { rig.mono -= 61_000; await rig.list(m); }
    expect(turns).toHaveLength(2);
    turns = [];
    const c = removal('c');
    const d = rig.give('addMember', plain('d'));
    await rig.list(m);
    expect(turns.slice(0, 2)).toEqual(['remove c', 'make d']);
    expect(turns.slice(2).sort()).toEqual(['remove a', 'remove b']);
    expect([rig.state(c), rig.state(d)]).toEqual(['applied', 'applied']);
    blocked.delete('b');
    await rig.list(m);
    expect([rig.state(a), rig.last(b)]).toEqual(['begun', { state: 'applied' }]);
  }, 90_000);

  it('gives up its turn also when the cloud takes no report of it any more', async () => {
    const m = await made('a');
    blocked.add('a');
    const o = removal('a');
    rig.fault = (_w, b) => { if (b?.step === 'remove') rig.orders.delete(o.orderId); return undefined; };
    await rig.list(m);
    const p = rig.give('addMember', plain('b'));
    await rig.list(m);
    expect(rig.state(p)).toBe('applied');
    blocked.clear();
    await rig.list(m);
    expect(rig.member('mem-a')).toBeUndefined();
  }, 60_000);

  it('a creation that has begun keeps its turn until it ends', async () => {
    const m = await made('a');
    blocked.add('a');
    const o = removal('a');
    await rig.list(m);
    turns = [];
    const p = rig.give('addMember', plain('b'));
    rig.fault = (_w, b) => { if (b?.state === 'begun' && b.workFolder) rig.probeTrouble = 'unreachable'; return undefined; };
    await rig.list(m);
    const q = rig.give('addMember', plain('c'));
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'begun', waiting: { code: 'server_unreachable' } });
    expect(rig.last(q)).toMatchObject({ state: 'received', waiting: { code: 'other_order' } });
    expect(turns).toEqual([]);
    rig.fault = () => undefined;
    rig.probeTrouble = null;
    await rig.list(m);
    expect(turns).toEqual(['make b', 'make c', 'remove a']);
    expect([rig.state(p), rig.state(q), rig.state(o)]).toEqual(['applied', 'applied', 'begun']);
  }, 60_000);

  it('an order that waited for something else hears that another one is done now', async () => {
    const m = start();
    rig.probeTrouble = 'unreachable';
    const q = rig.give('addMember', plain('c'));
    await rig.list(m);
    expect(rig.last(q)).toMatchObject({ state: 'received', waiting: { code: 'server_unreachable' } });
    rig.probeTrouble = null;
    // Within the pause of the first one.
    rig.mono -= 61_000;
    const p = rig.give('addMember', plain('b'));
    rig.fault = (_w, b) => { if (b?.state === 'begun' && b.workFolder) rig.probeTrouble = 'unreachable'; return undefined; };
    await rig.list(m);
    expect(rig.last(p)).toMatchObject({ state: 'begun', waiting: { code: 'server_unreachable' } });
    expect(rig.last(q)).toMatchObject({ state: 'received', waiting: { code: 'other_order' } });
  }, 60_000);

  it.runIf(process.platform === 'win32')('a sign-in file that a program holds open is member_busy', async () => {
    const m = rig.start();
    rig.give('addMember');
    await rig.list(m);
    const file = await signInFile(rig.member()!, 'github');
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); Write-Output held; [Console]::In.ReadLine() | Out-Null; $f.Close()`], { windowsHide: true });
    const ended = new Promise((ok) => { holder.on('close', ok); });
    try {
      await new Promise<void>((ok, no) => { holder.stdout.on('data', () => ok()); holder.on('error', no); });
      const o = rig.give('removeMember');
      await rig.list(m);
      expect(rig.last(o)).toMatchObject({ state: 'begun', waiting: { code: 'member_busy', message: expect.stringContaining('close the program') } });
      holder.stdin.end('\n');
      await ended;
      await rig.list(m);
      expect(rig.last(o)).toEqual({ state: 'applied' });
    } finally { holder.kill(); }
  }, 90_000);
});

describe('the work of somebody else in the folder', () => {
  const other = (n: string, over: Record<string, unknown> = {}) => ({ memberId: `mem-${n}`, name: n, folder: n, git: undefined, ...over });
  /** What the file system says of the member's folder: the same number for each one made there. */
  const numbered = (born: { at: bigint }) => {
    const real = fs.lstatSync;
    return vi.spyOn(fs, 'lstatSync').mockImplementation(((p: string, o: any) => { const s = real(p, o) as any; if (p === target() && o?.bigint && s) Object.assign(s, { ino: 7n, birthtimeNs: born.at }); return s; }) as any);
  };

  it('a folder made anew while the removal waits is kept, also when it has the number of the old one', async () => {
    const m = rig.start();
    rig.give('addMember');
    await rig.list(m);
    const born = { at: 100n };
    const spy = numbered(born);
    try {
      const real = rig.device.signOut;
      rig.device.signOut = async () => { throw new Error('x'); };
      const o = rig.give('removeMember');
      await rig.list(m);
      expect(rig.last(o)).toMatchObject({ state: 'begun', waiting: { code: 'removal_blocked' } });
      fs.rmSync(target(), { recursive: true, force: true });
      fs.mkdirSync(target());
      fs.writeFileSync(path.join(target(), 'work'), 'mine');
      born.at = 200n;
      rig.device.signOut = real;
      await rig.list(m);
      expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'folder_not_deleted', onDevice: false, message: expect.stringContaining('another folder') });
      expect(fs.readFileSync(path.join(target(), 'work'), 'utf-8')).toBe('mine');
    } finally { spy.mockRestore(); }
  }, 60_000);

  it.each(['no time', 'older log'])('a folder that cannot be told for certain is kept, and the console hears it: %s', async (how) => {
    const m = rig.start();
    rig.give('addMember');
    await rig.list(m);
    const { folderId } = rig.device;
    // An order log of before has no time; without one the file system never gives it.
    if (how === 'older log') rig.device.folderId = (p) => { const id = folderId(p); return id && id.split(':').slice(0, 2).join(':'); };
    const spy = how === 'no time' ? numbered({ at: 0n }) : undefined;
    try {
      const o = rig.give('removeMember');
      await rig.list(m);
      rig.device.folderId = folderId;
      expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'folder_not_deleted', onDevice: false, message: expect.stringContaining('cannot tell for certain') });
      expect(fs.existsSync(path.join(target(), 'README.md'))).toBe(true);
    } finally { spy?.mockRestore(); }
  }, 60_000);

  it('the undo of a creation keeps a checkout that it cannot tell for certain', async () => {
    const m = rig.start();
    const { folderId } = rig.device;
    rig.device.folderId = (p) => { const id = folderId(p); return id && id.split(':').slice(0, 2).join(':'); };
    rig.device.register = async () => { throw new Error('x'); };
    const o = rig.give('addMember');
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'register_failed' });
    expect(fs.existsSync(path.join(target(), 'README.md'))).toBe(true);
    expect([rig.leftovers(), m.open()]).toEqual([[], false]);
    expect(rig.lines.some((l) => l.includes('is kept'))).toBe(true);
  }, 60_000);

  it.each([false, true])('a deletion over its limit holds up every order for that folder until it has ended; the server starts again: %s', async (again) => {
    let m = rig.start({ limitMs: (w) => (w === 'deleteFolder' ? 50 : undefined) });
    rig.give('addMember');
    await rig.list(m);
    const real = rig.device.deleteFolder;
    let go = () => {};
    let ended: Promise<unknown> = Promise.resolve();
    rig.device.deleteFolder = (...a) => { const p = new Promise<void>((ok) => { go = ok; }).then(() => real(...a)); ended = p; return p; };
    const o = rig.give('removeMember');
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'refused', code: 'folder_not_deleted' });
    if (again) { m.stop(); await m.idle(); m = rig.start(); }
    const same = rig.give('addMember', other('b', { folder: 'shop-builder' }));
    const spelled = rig.give('addMember', other('c', { folder: 'Shop-Builder' }));
    const far = rig.give('addMember', other('d'));
    await rig.list(m);
    await rig.list(m);
    for (const x of [same, spelled]) expect(rig.last(x)).toMatchObject({ state: 'received', waiting: { code: 'other_order', message: expect.stringContaining('still deletes') } });
    expect(rig.state(far)).toBe('applied');
    rig.give('addMember', other('c', { folder: 'c', orderNo: 2 }));
    rig.orders.delete(spelled.orderId);
    go();
    await ended;
    await vi.waitFor(async () => { await rig.list(m); expect(rig.state(same)).toBe('applied'); }, { timeout: 30_000 });
    expect(fs.existsSync(path.join(target(), 'README.md'))).toBe(true);
    expect(fs.readdirSync(rig.data).filter((n) => n.includes('.folder-'))).toEqual([]);
  }, 90_000);

  it('a deletion of another process counts while that process lives', async () => {
    const file = path.join(rig.data, 'cloud-member-orders.json.folder-x');
    fs.writeFileSync(file, `${process.ppid} ${target()}`);
    const o = rig.give('addMember');
    const m = rig.start();
    await rig.list(m);
    expect(rig.last(o)).toMatchObject({ state: 'received', waiting: { code: 'other_order' } });
    // Ended without a word: nothing was heard of it for long.
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(file, old, old);
    await rig.list(m);
    expect(rig.state(o)).toBe('applied');
    expect(fs.existsSync(file)).toBe(false);
  }, 60_000);
});
