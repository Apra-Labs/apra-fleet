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
 * Member orders are done one at a time, and one that has begun holds up the
 * others. So each step after `begun` ends the order, or says what it waits for.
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

  it.each(['checkRemove', 'signOut', 'unregister'] as const)('a removal says that it waits while %s fails, also after a restart; the others say so too and then have their turn', async (what) => {
    let m = await made();
    let begun = false;
    rig.fault = (_w, b) => { if (b?.state === 'begun') begun = true; return undefined; };
    const breakIt = () => { const real = rig.device[what] as any; (rig.device as any)[what] = async (...a: any[]) => { if (begun) throw Object.assign(new Error('secret text'), { code: 'EIO' }); return real(...a); }; return () => { (rig.device as any)[what] = real; }; };
    breakIt();
    const p = rig.give('addMember', OTHER);
    const o = rig.give('removeMember');
    const waits = async () => {
      await rig.list(m);
      expect(rig.last(o)).toMatchObject({ state: 'begun', step: 'remove', waiting: { code: 'member_busy', message: expect.stringContaining('"builder" could not be removed yet: the device could not do it (EIO)') } });
      expect(rig.last(p)).toMatchObject({ state: 'received', waiting: { code: 'other_order' } });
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
    expect(rig.last(o)).toMatchObject({ state: 'begun', waiting: { code: 'member_busy', message: expect.stringContaining('no answer within') } });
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
