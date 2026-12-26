import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORDER_KEEP_MS, OrderLog, OrderLogUnavailableError, cloudOrderLogPath, type OrderLogEntry, type OrderState } from '../src/services/cloud-order-log.js';
import { writeAtomic } from '../src/services/cloud-command-state.js';

const JOIN = { deviceId: 'dev-1', workspaceId: 'ws1' };
const T = 1766016000000;
let dir: string;
let file: string;
let now: number;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-log-')); file = path.join(dir, 'data', 'cloud-orders.json'); now = T; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const id = (n: number) => String(n).padStart(26, '0');
const entry = (n: number, over: Partial<OrderLogEntry> = {}): OrderLogEntry => ({
  orderId: id(n), projectId: 'proj-1', cmd: 'startSprint', v: 1, runId: `run-${n}`, orderNo: 1, generation: 3, issuedBy: { type: 'user' },
  issuedAt: T, expiresAt: T + 24 * 3_600_000, nonce: `nonce-${n}`, state: 'received', reported: false, receivedAt: T, ...over,
});
const open = (over: ConstructorParameters<typeof OrderLog>[1] = {}, join = JOIN) => new OrderLog(join, { file, now: () => now, ...over });
/** Walks an order through states, each in a new instance (a restart after every write). */
const walk = (n: number, ...states: OrderState[]) => states.map((state) => open().put({ ...(open().get(id(n)) ?? entry(n)), state, ...(state === 'refused' ? { error: { code: 'x', message: '' } } : {}) }));

describe('order log', () => {
  it('lies in the fleet data dir', () => { expect(cloudOrderLogPath()).toBe(path.join(process.env.APRA_FLEET_DATA_DIR!, 'cloud-orders.json')); });

  it('reading makes no file; the first order does, readable by its owner only', () => {
    const log = open();
    expect([log.all(), log.get(id(1)), log.has('nonce-1'), log.available(), log.lostBefore()]).toEqual([[], undefined, false, true, null]);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    log.put(entry(1));
    expect(fs.existsSync(file)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('every state of a start and a stop survives a restart, with the fields later steps need', () => {
    walk(1, 'received', 'claiming', 'received', 'claiming', 'claimed', 'applying', 'applied');
    open().put({ ...open().get(id(1))!, sprintId: `cloud-${id(1)}`, sentAt: T, lost: true, runEnd: { status: 'failed', body: { terminalReason: 'released' }, reported: false } });
    // A stop between claim and launch: the stop is applied, then the start refused.
    walk(2, 'received', 'claiming', 'claimed');
    const stop = entry(3, { cmd: 'stopSprint', runId: 'run-2', orderNo: 2 });
    for (const state of ['received', 'applying', 'applied'] as const) open().put({ ...stop, state, notEnded: state === 'applied' ? ['mem-a'] : undefined });
    open().put({ ...open().get(id(2))!, state: 'refused', error: { code: 'stopped', message: 'm' } });
    // A final answer to a claim.
    walk(4, 'received', 'claiming');
    open().put({ ...open().get(id(4))!, state: 'refused', error: { code: 'run.stale-generation', message: 'm' }, reported: true });
    expect(open().all().map((e) => [e.state, e.reported, e.error?.code, e.notEnded, e.lost, e.runEnd?.body?.terminalReason])).toEqual([
      ['applied', false, undefined, undefined, true, 'released'],
      ['refused', false, 'stopped', undefined, undefined, undefined],
      ['applied', false, undefined, ['mem-a'], undefined, undefined],
      ['refused', true, 'run.stale-generation', undefined, undefined, undefined],
    ]);
  });

  it('the nonce is used with "applying", in the same write, and by one order only', () => {
    walk(1, 'received', 'claiming', 'claimed');
    expect(open().has('nonce-1')).toBe(false);
    walk(1, 'applying');
    expect(open().has('nonce-1')).toBe(true);
    // Also when a later step leaves the field out.
    open().put(entry(1, { state: 'applied' }));
    expect(open().has('nonce-1')).toBe(true);
    open().put(entry(2, { nonce: 'nonce-1', cmd: 'stopSprint' }));
    expect(() => open().put({ ...open().get(id(2))!, state: 'applying' })).toThrow(/nonce was used/);
    expect(() => open().put({ ...open().get(id(2))!, nonce: 'other' })).toThrow(/never changes/);
    expect(open().get(id(2))!.state).toBe('received');
  });

  it.each<[OrderState[], OrderState]>([
    [['received', 'claiming', 'claimed', 'applying'], 'received'], [['received', 'claiming', 'claimed', 'applying'], 'claimed'], [['received', 'claiming', 'claimed'], 'received'],
    [['received', 'refused'], 'received'], [['received', 'refused'], 'applying'], [['received', 'over'], 'applying'], [['received'], 'applied'],
    [['received', 'applying', 'applied'], 'applying'], [['received', 'applying', 'applied'], 'refused'],
  ])('%j -> %s is not a step', (states, to) => {
    walk(1, ...states);
    const before = fs.readFileSync(file, 'utf8');
    expect(() => open().put({ ...open().get(id(1))!, state: to, error: { code: 'x', message: '' } })).toThrow(/is not a step/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('an order never begins at a later step', () => { expect(() => open().put(entry(1, { state: 'applied' }))).toThrow(/is not a step/); });

  it('stopped before a write: the state before; stopped after it: the state after; nothing in between', () => {
    const steps: OrderState[] = ['received', 'claiming', 'claimed', 'applying', 'applied'];
    for (let kill = 0; kill < steps.length; kill++) {
      for (const landed of [false, true]) {
        fs.rmSync(file, { force: true });
        walk(1, ...steps.slice(0, kill));
        const log = open({ write: (f, d) => { if (landed) writeAtomic(f, d); throw Object.assign(new Error('stopped'), { code: 'KILL' }); } });
        expect(() => log.put({ ...(open().get(id(1)) ?? entry(1)), state: steps[kill] })).toThrow(OrderLogUnavailableError);
        const after = open().get(id(1));
        expect(after?.state).toBe(landed ? steps[kill] : steps[kill - 1]);
        expect(open().has('nonce-1')).toBe(kill > 3 || (kill === 3 && landed));
        expect(open().lostBefore()).toBeNull();
      }
    }
  });

  it('a process killed while it writes leaves a whole log, never a damaged one', async () => {
    const js = path.join(dir, 'writer.mjs');
    await build({
      stdin: { contents: `import { OrderLog } from './cloud-order-log.ts'; const log = new OrderLog(${JSON.stringify(JOIN)}, { file: process.argv[2] });
        for (let i = 1; ; i++) { log.put({ orderId: String(i % 400).padStart(26, '0'), projectId: 'p', state: 'received', reported: false, receivedAt: i, waiting: 'w'.repeat(200) }); if (i === 20) console.log('going'); }`,
        resolveDir: path.resolve(__dirname, '../src/services'), loader: 'ts' },
      bundle: true, platform: 'node', format: 'esm', outfile: js, logLevel: 'error', banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    });
    for (let round = 0; round < 4; round++) {
      const child = spawn(process.execPath, [js, file], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      const gone = new Promise((done) => child.once('exit', done));
      await Promise.race([new Promise((go) => child.stdout.once('data', go)), gone.then(() => { throw new Error(`the writer ended: ${err}`); })]);
      await new Promise((r) => setTimeout(r, 5 + round * 17));
      child.kill('SIGKILL');
      await gone;
      // Killed between making the lock and writing into it: such a lock is only let go by its age.
      const lock = `${file}.lock`;
      if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === '') { const old = (Date.now() - 31_000) / 1000; fs.utimesSync(lock, old, old); }
      expect(open().all().length).toBeGreaterThanOrEqual(20);
      expect(open().lostBefore()).toBeNull();
    }
  });

  it('a lock left by a process that is gone is dropped, also when the first try alone took longer than the wait', () => {
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    open().put(entry(1));
    fs.writeFileSync(`${file}.lock`, `${dead} left`);
    const real = Date.now;
    let t = real();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (t += 40)); // each look at the clock is 40 ms later
    try { open().put(entry(2)); } finally { clock.mockRestore(); }
    expect(open().all()).toHaveLength(2);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  it('two processes write at the same time: no entry is lost, and a step with `from` is taken by one of them', async () => {
    const js = path.join(dir, 'two.mjs');
    await build({
      stdin: { contents: `import { OrderLog } from './cloud-order-log.ts'; const log = new OrderLog(${JSON.stringify(JOIN)}, { file: process.argv[2], now: () => ${T} }); const who = process.argv[3];
        const id = (n) => String(n).padStart(26, '0'); let won = 0;
        const retry = (fn) => { for (;;) try { return fn(); } catch (e) { if (e.name !== 'OrderLogUnavailableError') throw e; } };
        while (Date.now() < Number(process.argv[4])) { /* both begin together */ }
        for (let i = 0; i < 15; i++) {
          retry(() => log.put({ orderId: who + id(i).slice(1), projectId: 'p', state: 'received', reported: false, receivedAt: 1 }));
          const e = retry(() => log.get(id(i)));
          try { retry(() => log.put({ ...e, state: 'applying' }, 'received')); won++; } catch { /* the other one */ }
        }
        console.log(won);`,
        resolveDir: path.resolve(__dirname, '../src/services'), loader: 'ts' },
      bundle: true, platform: 'node', format: 'esm', outfile: js, logLevel: 'error', banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    });
    for (let i = 0; i < 15; i++) open().put(entry(i, { nonce: `own-${i}` }));
    const at = String(Date.now() + 1500);
    const run = (who: string) => new Promise<number>((done, fail) => {
      const child = spawn(process.execPath, [js, file, who, at], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
      child.once('exit', (code) => (code === 0 ? done(Number(out)) : fail(new Error(err))));
    });
    const won = await Promise.all([run('A'), run('B')]);
    expect(won[0] + won[1]).toBe(15);
    expect(open().all()).toHaveLength(45);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['cloud-orders.json']);
  }, 60_000);

  it('a lock of a live process: unavailable, nothing changes; of a process that is gone, or an old one: taken over', () => {
    open().put(entry(1));
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, `${process.pid} other`);
    const began = performance.now();
    expect(() => open().put(entry(2))).toThrow(OrderLogUnavailableError);
    // The server stands still meanwhile.
    expect(performance.now() - began).toBeLessThan(250);
    expect([open().all().length, open().available(), fs.readFileSync(lock, 'utf8')]).toEqual([1, true, `${process.pid} other`]);
    fs.utimesSync(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    open().put(entry(2));
    fs.writeFileSync(lock, '999999999 gone');
    open().put(entry(3));
    expect(open().all()).toHaveLength(3);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('the unfinished file of a killed writer goes with the next write', () => {
    open().put(entry(1));
    fs.writeFileSync(`${file}.4711.tmp`, '{');
    fs.writeFileSync(`${file}.damaged`, 'kept');
    open().put(entry(2));
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(['cloud-orders.json', 'cloud-orders.json.damaged']);
  });

  it.each([['not JSON', '{"version":1,"ord'], ['empty', ''], ['a list', '[]'], ['without a version', '{"orders":{}}'], ['without a binding', '{"version":1,"orders":{}}']])('damaged (%s): kept aside, and it says that something is lost', (_n, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    const lines: string[] = [];
    const log = open({ log: (m) => lines.push(m) });
    expect([log.all(), log.lostBefore()]).toEqual([[], T]);
    expect(fs.readFileSync(`${file}.damaged`, 'utf8')).toBe(text);
    now += 1000;
    // Said once, and it stays after a restart and after new orders.
    log.put(entry(1));
    expect(open().lostBefore()).toBe(T);
    expect(lines).toEqual([expect.stringMatching(/^cloud orders: the order log .* was damaged; a copy is kept beside it/)]);
  });

  it('one damaged entry costs that entry; an entry with a state of a later version is kept and never changed', () => {
    walk(1, 'received');
    walk(2, 'received');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.orders[id(1)].state = 'paused';
    raw.orders[id(1)].extra = { a: 1 };
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(open().lostBefore()).toBeNull();
    walk(3, 'received');
    expect(open().get(id(1))).toMatchObject({ state: 'paused', extra: { a: 1 } });
    expect(() => open().put({ ...open().get(id(1))!, state: 'refused' })).toThrow(/is not a step/);
    raw.orders[id(2)].orderId = 7;
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(open().all().map((e) => e.orderId)).toEqual([id(1)]);
    expect(open().lostBefore()).toBe(T);
  });

  it('a log of a newer format is not touched and nothing rests on it', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"version":2,"orders":{}}');
    expect(open().available()).toBe(false);
    expect(() => open().put(entry(1))).toThrow(/newer version/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version":2,"orders":{}}');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['cloud-orders.json']);
  });

  it('a file that cannot be read: unavailable, not empty', () => {
    fs.mkdirSync(file, { recursive: true });
    expect(open().available()).toBe(false);
    expect(() => open().all()).toThrow(OrderLogUnavailableError);
    expect(() => open().put(entry(1))).toThrow(OrderLogUnavailableError);
  });

  it('a place where nothing can be written: put says so, and nothing changes', () => {
    fs.writeFileSync(path.join(dir, 'data'), 'a file where the folder should be');
    expect(() => open().put(entry(1))).toThrow(OrderLogUnavailableError);
  });

  // Windows folders have no such mode; there the case above stands for it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a read-only folder: put says so, what was there still reads', () => {
    walk(1, 'received');
    fs.chmodSync(path.dirname(file), 0o500);
    try {
      expect(() => open().put(entry(2))).toThrow(OrderLogUnavailableError);
      expect(open().all().map((e) => e.orderId)).toEqual([id(1)]);
    } finally { fs.chmodSync(path.dirname(file), 0o700); }
  });

  it('another workspace or device: nothing of the old log is used; it is kept aside when the new one begins', () => {
    walk(1, 'received', 'applying', 'applied');
    const old = fs.readFileSync(file, 'utf8');
    for (const join of [{ ...JOIN, workspaceId: 'ws2' }, { ...JOIN, deviceId: 'dev-2' }]) {
      fs.writeFileSync(file, old);
      const log = open({}, join);
      expect([log.all(), log.has('nonce-1'), log.lostBefore()]).toEqual([[], false, null]);
      expect(fs.readFileSync(file, 'utf8')).toBe(old);
      log.put(entry(2));
      expect(fs.readFileSync(`${file}.other-join`, 'utf8')).toBe(old);
      expect(open({}, join).all().map((e) => e.orderId)).toEqual([id(2)]);
    }
  });

  it('ended entries go 30 days after their end, waiting ones 30 days after their expiry, one that may have an effect or whose run may be open never', () => {
    walk(1, 'received', 'applying', 'applied');
    walk(6, 'received', 'applying', 'applied');
    open().put({ ...open().get(id(6))!, runEnd: { status: 'success', reported: true } });
    walk(2, 'received', 'applying');
    walk(3, 'received');
    now = T + ORDER_KEEP_MS;
    walk(4, 'received');
    expect(open().all()).toHaveLength(5);
    now = T + ORDER_KEEP_MS + 25 * 3_600_000;
    walk(5, 'received');
    expect(open().all().map((e) => e.orderId).sort()).toEqual([id(1), id(2), id(5)]);
  });
});
