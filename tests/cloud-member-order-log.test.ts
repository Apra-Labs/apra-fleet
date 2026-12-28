import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemberOrderLog, OrderNumbers, type MemberOrderEntry } from '../src/services/cloud-member-order-log.js';
import { OrderLogUnavailableError } from '../src/services/cloud-order-log.js';
import { deleteFolder, folderId, isCertain, lookAt, moveFolder, overlaps, sameFolder, stillBelow } from '../src/services/cloud-member-folder.js';
import { addMemberArgs } from './helpers/signed-orders.js';

const JOIN = { deviceId: 'dev-1', workspaceId: 'ws1' };
const ID = '0'.repeat(26);
const DAY = 24 * 3_600_000;
let dir: string;
let clock: number;
let lines: string[];
beforeEach(() => { dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mol-'))); clock = 1_766_016_000_000; lines = []; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('the log of the member orders', () => {
  const file = () => path.join(dir, 'log.json');
  const log = (join = JOIN) => new MemberOrderLog(join, { file: file(), now: () => clock, log: (m) => lines.push(m) });
  const received = (over: Partial<MemberOrderEntry> = {}): MemberOrderEntry => ({ orderId: ID, memberId: 'm', cmd: 'addMember', orderNo: 1, nonce: 'n1', expiresAt: clock + DAY, state: 'received', reported: false, receivedAt: clock, ...over });
  const applying = (over: Partial<MemberOrderEntry> = {}) => received({ state: 'applying', hash: 'h', workFolder: '/m/x', add: addMemberArgs() as never, ...over });

  it('goes forward only, and a used nonce stays used', () => {
    expect(() => log().put(applying())).toThrow('is not a step');
    log().put(received());
    expect(log().has('n1')).toBe(false);
    log().put(applying());
    expect(log().has('n1')).toBe(true);
    expect(() => log().put(received())).toThrow('is not a step');
    log().put(received({ orderId: '1'.repeat(26), nonce: 'n2' }));
    expect(() => log().put(applying({ orderId: '1'.repeat(26), nonce: 'n1' }))).toThrow('the nonce of an order never changes');
    log().put(applying({ state: 'applied' }));
    expect(() => log().put(applying())).toThrow('is not a step');
  });

  it('keeps what has begun for good, and what has ended for 30 days, longer while something of it is left', () => {
    const other = '2'.repeat(26);
    log().put(received());
    log().put(applying());
    clock += 100 * DAY;
    log().put(received({ orderId: other, nonce: 'n2' }));
    expect(log().get(ID)?.state).toBe('applying');
    log().put(applying({ state: 'refused', left: true }));
    clock += 31 * DAY;
    log().put(received({ orderId: other, nonce: 'n2' }));
    expect(log().get(ID)?.left).toBe(true);
    log().put(applying({ state: 'refused', left: undefined, endedAt: log().get(ID)!.endedAt }));
    log().put(received({ orderId: '3'.repeat(26), nonce: 'n3' }));
    expect(log().get(ID)).toBeUndefined();
  });

  it('another join never uses it, and a damaged record that began counts as lost', () => {
    log().put(received());
    log().put(applying());
    expect(log({ ...JOIN, deviceId: 'dev-2' }).all()).toEqual([]);
    const raw = JSON.parse(fs.readFileSync(file(), 'utf-8'));
    delete raw.orders[ID].hash;
    fs.writeFileSync(file(), JSON.stringify(raw));
    expect(log().get(ID)).toBeUndefined();
    expect(log().lostBefore()).toBe(clock);
    expect(fs.existsSync(`${file()}.damaged`)).toBe(true);
    expect(lines).toHaveLength(1);
  });
});

describe('the kept order numbers', () => {
  const numbers = (ws = 'ws1') => new OrderNumbers(ws, path.join(dir, 'n.json'));
  it('only grow, by workspace and member, and make no file before the first one', () => {
    expect(numbers().highest('m')).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect([numbers().raise('m', 3), numbers().raise('m', 3), numbers().raise('m', 2), numbers().raise('constructor', 1), numbers('ws2').raise('m', 1)]).toEqual([true, false, false, true, true]);
    expect([numbers().highest('m'), numbers().highest('constructor'), numbers('ws2').highest('m')]).toEqual([3, 1, 1]);
  });
  it.each(['{', '{"version":2,"highest":{}}', '{"version":1,"highest":{"ws1":{"m":"9"}}}', ''])('are never guessed: %s', (text) => {
    fs.writeFileSync(path.join(dir, 'n.json'), text);
    expect(() => numbers().highest('m')).toThrow(OrderLogUnavailableError);
    expect(() => numbers().raise('m', 1)).toThrow(OrderLogUnavailableError);
    expect(fs.readFileSync(path.join(dir, 'n.json'), 'utf-8')).toBe(text);
  });
});

describe('the folders', () => {
  const at = (...p: string[]) => path.join(dir, ...p);
  it('what stands at a place', () => {
    fs.mkdirSync(at('Main'));
    const main = at('Main');
    expect(lookAt(main, 'a').kind).toBe('free');
    fs.mkdirSync(at('Main', 'a'));
    expect(lookAt(main, 'a').kind).toBe('empty');
    expect(lookAt(main, 'A').kind).toBe('taken');
    fs.writeFileSync(at('Main', 'a', 'f'), '');
    expect(lookAt(main, 'a').kind).toBe('folder');
    fs.writeFileSync(at('Main', 'file'), '');
    expect(lookAt(main, 'file').kind).toBe('taken');
    fs.symlinkSync(at('Main', 'a'), at('Main', 'link'), 'junction');
    expect(lookAt(main, 'link').kind).toBe('outside');
  });
  it('only a real folder directly below the main folder is below it', () => {
    fs.mkdirSync(at('main', 'a', 'b'), { recursive: true });
    fs.mkdirSync(at('main-2'));
    fs.symlinkSync(at('main-2'), at('main', 'link'), 'junction');
    expect([['main', 'a'], ['main', 'a', 'b'], ['main'], ['main-2'], ['main', 'link'], ['main', 'none']].map((p) => stillBelow(at(...p), at('main')))).toEqual(['below', 'outside', 'outside', 'outside', 'outside', 'gone']);
  });
  it('the same folder in another spelling, and one in or above it, overlap', () => {
    fs.mkdirSync(at('main', 'a', 'b'), { recursive: true });
    fs.symlinkSync(at('main'), at('link'), 'junction');
    const same = [[['main', 'a'], ['main', 'A']], [['main', 'a'], ['link', 'a']], [['main', 'gone'], ['link', 'GONE']], [['main', 'a'], ['main']], [['main', 'a'], ['main', 'a', 'b']], [['main', 'a'], ['main', 'x', '..', 'a']]];
    for (const [a, b] of same) expect([a, b, overlaps(at(...a), at(...b)), overlaps(at(...b), at(...a))]).toEqual([a, b, true, true]);
    for (const [a, b] of [[['main', 'a'], ['main', 'ab']], [['main', 'a'], ['main', 'c']]]) expect(overlaps(at(...a), at(...b))).toBe(false);
  });
  it('deletes only the folder it was told, with everything in it that cannot be written, and long paths', async () => {
    const deep = at('a', ...Array.from({ length: 8 }, () => 'd'.repeat(40)));
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'pack'), '');
    fs.chmodSync(path.join(deep, 'pack'), 0o444);
    // Changed after it was made, as every checkout is: before that its two times are one.
    await new Promise((ok) => setTimeout(ok, 50));
    fs.writeFileSync(at('a', 'later'), '');
    const id = folderId(at('a'))!;
    fs.renameSync(at('a'), at('moved'));
    fs.mkdirSync(at('a'));
    expect(await deleteFolder(at('a'), id)).toBe(false);
    expect(await deleteFolder(at('a'), undefined)).toBe(false);
    expect(fs.existsSync(at('a'))).toBe(true);
    expect(await deleteFolder(at('moved'), id)).toBe(true);
    expect(await deleteFolder(at('moved'), id)).toBe(true);
  });
  it('a folder made anew with the same number is another one, and without a time of creation none is deleted', async () => {
    fs.mkdirSync(at('a'));
    fs.writeFileSync(at('a', 'work'), '');
    // As ext4 does it: the number of the deleted folder again.
    let born = 100n;
    const changed = 900n;
    const real = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: string, o: any) => { const s = real(p, o) as any; if (p === at('a') && o?.bigint) Object.assign(s, { dev: 1n, ino: 7n, birthtimeNs: born, ctimeNs: changed }); return s; }) as any);
    try {
      const id = folderId(at('a'))!;
      expect(isCertain(id)).toBe(true);
      born = 200n;
      expect(sameFolder(folderId(at('a')), id)).toBe(false);
      expect(await deleteFolder(at('a'), id)).toBe(false);
      // No time, or that of the last change; and an id of an older log.
      for (born of [0n, changed]) {
        const none = folderId(at('a'))!;
        expect([none, isCertain(none), sameFolder(none, id)]).toEqual(['1:7', false, true]);
        expect(await deleteFolder(at('a'), none)).toBe(false);
        expect(await deleteFolder(at('a'), id)).toBe(false);
      }
      born = 100n;
      expect(await deleteFolder(at('a'), '1:7')).toBe(false);
      expect(fs.existsSync(at('a', 'work'))).toBe(true);
      expect(await deleteFolder(at('a'), id)).toBe(true);
    } finally { spy.mockRestore(); }
  });
  it('a checkout never replaces a folder that is not empty', async () => {
    fs.mkdirSync(at('from'));
    fs.mkdirSync(at('to'));
    await moveFolder(at('from'), at('to'));
    fs.mkdirSync(at('from'));
    fs.writeFileSync(at('to', 'mine'), '');
    await expect(moveFolder(at('from'), at('to'))).rejects.toThrow();
    expect(fs.existsSync(at('to', 'mine'))).toBe(true);
    expect(fs.existsSync(at('from'))).toBe(true);
  });
});
