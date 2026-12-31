/**
 * Sprint texts (src/services/cloud-sprint-texts*.ts): the switch, cleaning,
 * the prompt files and the log parts, every answer of the cloud, and that the
 * files written by fleet-sprint's recorder are the files read here. A fake
 * cloud and bucket on a fake clock, a temporary data folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  createCloudSprintTexts, createRoleTextResolver, memberInstruction, buildPromptFile, logLine, fitPromptFile, cutMiddle, fillPart, parseLocalPrompt, stepAt, textCleaner, LEFT_OUT,
  type CloudSprintTexts, type CloudSprintTextsDeps,
} from '../src/services/cloud-sprint-texts.js';
import { createTextsSwitch, HOUSEKEEP_MS, type TextsSwitch } from '../src/services/cloud-texts-switch.js';
import { deviceSecrets } from '../src/services/cloud-texts-secrets.js';
import { encryptPassword } from '../src/utils/crypto.js';
import * as files from '../src/services/sprint-texts-files.js';
import type { DeviceCredentials } from '../src/services/cloud-device.js';
import { getProvider } from '../src/providers/index.js';
import { LinuxCommands } from '../src/os/linux.js';
import { WindowsCommands } from '../src/os/windows.js';
// @ts-expect-error -- plain JavaScript module of the fleet-sprint package, without types
import * as recorderModule from '../packages/apra-fleet-se/src/sprint-texts.mjs';
import { at, phase, START } from './helpers/sprint-run.js';

type Obj = Record<string, any>;
const RUN = 'shop-1-abc123';
const VIEW = `${Date.parse(START)}-0123456789abcdef01234567`;
const SECRET = 'S3cr3t-Value-Declared-9f2c';
const creds: DeviceCredentials = { server: 'https://cloud.test', workspaceId: 'ws1', deviceId: 'dev-1', installId: 'i', credential: 'DEVICE-CRED' };
/** Secrets as the sender gets them; the mark is the value's place in the test. */
const known = (...values: string[]) => values.map((value) => ({ value, mark: `m:${value.length}:${value.slice(-4)}` }));
const { createPromptTextRecorder } = recorderModule as any;

let dir: string;
let clock: number;
let timers: { at: number; ms: number; fn: () => void; id: number }[];
/** The sender's own loop; the look at the secrets once a minute goes on while texts are on. */
const loops = () => timers.filter((t) => t.ms < 60_000);
let nextId: number;
let logs: string[];
let calls: { what: string; url: string; body: any; headers: Obj }[];
let answers: { link: [number, Obj?][]; bucket: number[] };
let stored: Map<string, Obj>;
let sw: TextsSwitch;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (url.startsWith('https://bucket.test/')) {
    const key = new URL(url).searchParams.get('k')!;
    const file = JSON.parse(gunzipSync(Buffer.from(init.body as Uint8Array)).toString());
    calls.push({ what: 'PUT bucket', url, body: file, headers: (init.headers ?? {}) as Obj });
    const status = answers.bucket.shift() ?? 200;
    if (status === 200) stored.set(key, file);
    return new Response(null, { status });
  }
  const body = JSON.parse(String(init.body));
  calls.push({ what: 'POST link', url, body, headers: (init.headers ?? {}) as Obj });
  const [status, reply] = answers.link.shift() ?? [200];
  if (status !== 200) return json(status, reply ?? {});
  const key = body.piece === 'prompt' ? `p${body.n}` : `log-${body.part}`;
  return json(200, { url: `https://bucket.test/x?k=${key}&sig=SIG`, headers: { 'Content-Type': 'application/json' }, expiresAt: 1 });
}) as typeof fetch;

const run = (over: Obj = {}): Obj => ({
  status: 'running', startedAt: START, updatedAt: at(100), endedAt: null,
  tree: [{ title: 'Cycle 1', phases: [phase('Initialization', 0, 0), phase('Plan C1 R1', 1, 5), phase('Develop C1 R1', 5, null)] }],
  ...over,
});

const stateFile = () => path.join(dir, 'cloud-sprint-texts.json');
/** A sender after an earlier server process that knew no secret, unless the test left another state file. */
function make(over: Partial<CloudSprintTextsDeps> = {}): CloudSprintTexts {
  if (!fs.existsSync(stateFile())) fs.writeFileSync(stateFile(), JSON.stringify({ version: 1, binding: { deviceId: creds.deviceId, workspaceId: creds.workspaceId }, sprints: {}, marks: [], runs: {} }));
  return start(over);
}
function start(over: Partial<CloudSprintTextsDeps> = {}): CloudSprintTexts {
  return createCloudSprintTexts({
    fetch: fakeFetch, readCredentials: () => creds, log: (m) => logs.push(m),
    setTimeout: (fn, ms) => { const id = ++nextId; timers.push({ at: clock + ms, ms, fn, id }); return id; },
    clearTimeout: (h) => { timers = timers.filter((t) => t.id !== h); },
    switch: sw, secretValues: () => known(SECRET, 'DEVICE-CRED'), now: () => clock, random: () => 1, dataDir: dir,
    memberProvider: () => 'claude', roleText: (_m, _p, role) => `You are the ${role}. ${SECRET}`, instruction: (r) => `Read the task file${r ? ' again' : ''}.`,
    endRecord: () => null,
    ...over,
  });
}
async function advance(t: CloudSprintTexts, ms: number): Promise<void> {
  const end = clock + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    if (!timers[0] || timers[0].at > end) break;
    const x = timers.shift()!;
    clock = Math.max(clock, x.at);
    x.fn();
    await t.idle();
  }
  clock = end;
}
const recorder = () => createPromptTextRecorder({ dataDir: dir, runId: RUN, now: () => clock });
const target = (over: Obj = {}) => ({ runId: RUN, viewId: VIEW, projectId: 'proj-shop', generation: 3, rowTaken: true, run: run(), ended: false, ...over });
const runDir = () => files.sprintTextsPaths(dir).runDir(RUN);
const links = () => calls.filter((c) => c.what === 'POST link').map((c) => c.body);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-texts-'));
  clock = Date.parse(at(30)); timers = []; nextId = 0; logs = []; calls = [];
  answers = { link: [], bucket: [] };
  stored = new Map();
  sw = createTextsSwitch({ log: (m) => logs.push(m), dataDir: dir, now: () => clock, setInterval: () => 0, clearInterval: () => {} });
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('the local files', () => {
  it('fleet-sprint and the fleet server use the same names', () => {
    const r = recorderModule as any;
    expect(r.SPRINT_TEXTS_SWITCH_FILE).toBe(files.SPRINT_TEXTS_SWITCH_FILE);
    expect(r.SPRINT_TEXTS_DIR).toBe(files.SPRINT_TEXTS_DIR);
    expect(r.SPRINT_TEXTS_SEQ_FILE).toBe(files.SPRINT_TEXTS_SEQ_FILE);
    expect(r.SPRINT_TEXTS_LOG_FILE).toBe(files.SPRINT_TEXTS_LOG_FILE);
    for (const id of ['a/b', 'x\\y:z', '..', 'shop-1-abc123', 'feat/x y']) expect(r.sprintTextsRunDirName(id)).toBe(files.sprintTextsRunDirName(id));
  });

  it('without the sync running the server start removes the switch and the texts; with nothing there it creates nothing', () => {
    files.removeAllSprintTexts(dir);
    expect(fs.readdirSync(dir)).toEqual([]);
    sw.learn(true);
    recorder().sent({ prompt: 'x' });
    files.removeAllSprintTexts(dir);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('the switch', () => {
  it('heartbeat on writes the switch; missing sprintTexts is off and deletes what waits, keeping the counter', () => {
    sw.fromHeartbeat({ on: true, days: 90 });
    expect(JSON.parse(fs.readFileSync(path.join(dir, files.SPRINT_TEXTS_SWITCH_FILE), 'utf-8'))).toEqual({ days: 90 });
    const r = recorder();
    const n = r.sent({ prompt: 'x' });
    r.log('line');
    sw.fromHeartbeat(null);
    expect(sw.on()).toBe(false);
    expect(fs.existsSync(path.join(dir, files.SPRINT_TEXTS_SWITCH_FILE))).toBe(false);
    expect(fs.readdirSync(runDir())).toEqual(['seq']);
    clock += 2000;
    expect(r.sent({ prompt: 'y' })).toBeNull();
    sw.fromHeartbeat({ on: true });
    clock += 2000;
    expect(r.sent({ prompt: 'z' })).toBe(n + 1);
    expect(logs.filter((l) => l.includes('cloud sprint texts: o'))).toHaveLength(3);
  });

  it('a switch file of another join is off: removed with the texts at start, and texts of the old join go before a new on', () => {
    let join = { deviceId: 'dev-1', workspaceId: 'ws1' };
    const bound = () => createTextsSwitch({ log: () => {}, dataDir: dir, binding: () => join });
    const a = bound();
    a.learn(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, files.SPRINT_TEXTS_SWITCH_FILE), 'utf-8'))).toEqual({ days: 90, deviceId: 'dev-1', workspaceId: 'ws1' });
    recorder().sent({ prompt: 'old workspace' });
    expect(bound().on()).toBe(true);
    join = { deviceId: 'dev-9', workspaceId: 'ws2' };
    const b = bound();
    expect(b.on()).toBe(false);
    expect(fs.existsSync(path.join(dir, files.SPRINT_TEXTS_SWITCH_FILE))).toBe(false);
    expect(fs.readdirSync(runDir())).toEqual(['seq']);
    // A rejoin while the server runs: the running switch learns on for the new join.
    join = { deviceId: 'dev-1', workspaceId: 'ws1' };
    const c = bound();
    c.learn(true);
    recorder().sent({ prompt: 'old again' });
    join = { deviceId: 'dev-9', workspaceId: 'ws2' };
    c.learn(true);
    expect(fs.readdirSync(runDir())).toEqual(['seq']);
  });

  it('a rejoin while the server runs: the switch file goes at the next look, not only the texts', () => {
    let join: { deviceId: string; workspaceId: string } | null = { deviceId: 'dev-1', workspaceId: 'ws1' };
    const heard: boolean[] = [];
    const s = createTextsSwitch({ log: () => {}, dataDir: dir, now: () => clock, binding: () => join, setInterval: () => 0, clearInterval: () => {} });
    s.subscribe((v) => heard.push(v));
    s.learn(true);
    recorder().sent({ prompt: 'old workspace' });
    const file = path.join(dir, files.SPRINT_TEXTS_SWITCH_FILE);
    // Credentials that cannot be read for a moment are no other join.
    join = null;
    s.housekeep();
    expect(fs.existsSync(file)).toBe(true);
    join = { deviceId: 'dev-9', workspaceId: 'ws2' };
    s.housekeep();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(runDir())).toEqual(['seq']);
    expect(heard).toEqual([true, false]);
    s.learn(true);
    expect(s.on()).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).workspaceId).toBe('ws2');
    // Also without the look-over: whoever asks first.
    join = { deviceId: 'dev-3', workspaceId: 'ws3' };
    expect([s.on(), fs.existsSync(file)]).toEqual([false, false]);
  });

  it('listeners hear each turn', () => {
    const heard: boolean[] = [];
    sw.subscribe((v) => heard.push(v));
    sw.learn(true); sw.learn(true); sw.learn(false); sw.fromHeartbeat(null); sw.fromHeartbeat({ on: true });
    expect(heard).toEqual([true, false, true]);
  });

  it('anything but {on: true} is off', () => {
    for (const v of [undefined, null, {}, { on: 'true' }, { on: false, days: 90 }, 'on']) {
      sw.learn(true);
      sw.fromHeartbeat(v);
      expect(sw.on()).toBe(false);
    }
  });
});

describe('cleaning', () => {
  it('a declared secret and token shapes become [removed], line breaks and names stay, also far into a long text', () => {
    const clean = textCleaner([SECRET]);
    const long = `${'a'.repeat(30_000)}\n${SECRET}\nghp_${'A'.repeat(36)}\nmail jo@example.com in /home/jo\n`;
    const out = clean(long);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('ghp_AAAA');
    expect(out).toContain('[removed]');
    expect(out).toContain('jo@example.com in /home/jo');
    expect(out.split('\n')).toHaveLength(5);
  });

  it('a value is found however the text writes it', () => {
    const V = `p<a>&'s"s\\w/0rd+%41`;
    const PEM = '-----BEGIN KEY-----\nabcdefgh12345678\nijklmnop87654321\n-----END KEY-----';
    const clean = textCleaner([V, PEM]);
    const j = (s: string) => JSON.stringify(s);
    const html = (s: string) => j(s).replace(/[<>&']/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);
    const uni = (s: string) => [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()}`).join('');
    const ent = (s: string) => s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
    const pct = (s: string) => [...s].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
    const wrap = (s: string) => s.replace(/(.{20})/g, '$1\n    ');
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const forms: [string, string][] = [
      ['plain', V], ['JSON', j(V)], ['JSON with <>& escaped', html(V)], ['the same as JSON in JSON', html(j(html(V)))], ['four deep', j(j(j(j(V))))],
      ['all \\u', uni(V)], ['\\x', [...V].map((c) => `\\x${c.charCodeAt(0).toString(16)}`).join('')], ['\\u{}', [...V].map((c) => `\\u{${c.charCodeAt(0).toString(16)}}`).join('')],
      ['entities', ent(V)], ['entities in JSON', j(ent(V))], ['percent', pct(V)], ['percent twice in JSON', j(encodeURIComponent(pct(V)))], ['JSON in a URL', encodeURIComponent(j(V))],
      ['base64', b64(V)], ['base64 inside more', b64(`user:${V}!`)], ['base64 of 16-bit text', Buffer.from(`x${V}`, 'utf16le').toString('base64')], ['base64 with line breaks', wrap(b64(`some words ${V}`))],
      ['hex', Buffer.from(V).toString('hex')],
      ['key', PEM], ['key with CRLF', PEM.replaceAll('\n', '\r\n')], ['key in JSON', j(PEM)], ['key indented', PEM.replaceAll('\n', '\n      ')], ['key continued with a backslash', PEM.replaceAll('\n', '\\\n')],
    ];
    for (const [name, form] of forms) {
      const out = clean(`before ${form} after`);
      expect([name, out.startsWith('before '), out.endsWith(' after'), out.includes('[removed]')]).toEqual([name, true, true, true]);
      // Nothing of the form is left but quotes and, in base64, what belongs to its neighbours.
      expect([name, out.replace(/[\\"]/g, '').length < 'before [removed] after'.length + 22]).toEqual([name, true]);
    }
    const other = `C:\\new\\table "a\\u003cb" 100%25 &lt;p&gt; ${b64('nothing to hide here')}\nline`;
    expect(clean(other)).toBe(other);
  });

  /** Pieces of every kind of escape in random order: each order of decoding gives another text. */
  const tangled = (length: number): string => {
    const pieces = ['\\', '%', '&', 'u005c', '25', '#92;', 'amp;', '5c', 'x26'];
    let seed = 7;
    let out = '';
    while (out.length < length) { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; out += pieces[(seed >> 8) % pieces.length]; }
    return out;
  };

  // The square of these lengths takes far longer (47 s for spaces); the limit is wide for a slow machine.
  it.each([
    ['spaces', ' '], ['tabs', '\t'], ['newlines', '\n'], ['blank lines', ' \n'], ['CR', '\r'], ['backslashes', '\\'], ['percent', '%'], ['%25', '%25'], ['ampersands', '&'], ['&amp;', '&amp;'],
    ['&#', '&#1'], ['base64 letters', 'QUJD'], ['scheme letters', 'a-'], ['token starts', 'eyJ-'], ['token starts with a dot', 'eyJabcdefgh.'], ['key headers', '-----BEGIN PRIVATE KEY'], ['Bearer', 'Bearer '],
  ])('a long run of %s takes no more than a moment, and a value after it is still found', (_n, unit) => {
    const clean = textCleaner([SECRET]);
    const run = unit.repeat(Math.ceil(200_000 / unit.length));
    const t0 = performance.now();
    const out = clean(`x${run} "${SECRET}" y`);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(out).not.toContain(SECRET);
  }, 300_000);

  it('blanks and empty lines inside a broken value, and token shapes, are found as before', () => {
    const clean = textCleaner(['first-half-second-half']);
    expect(clean('a first-half- \t\n\n  \r\n\t second-half b')).toBe('a [removed] b');
    const jwt = `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.sig-1`;
    expect(clean(`x ${jwt} eyJab.${jwt} id-${jwt} eyJ${'c'.repeat(30)} end`)).toBe(`x [removed] eyJab.[removed] id-[removed] eyJ${'c'.repeat(30)} end`);
    expect(clean('go to git+https://jo:pass-word@host/x and https://host:80/a')).toBe('go to git+https://[removed]@host/x and https://host:80/a');
  });

  it('a text over the work limit is left out with a note, soon; ordinary long ones are not', () => {
    const clean = textCleaner([SECRET]);
    const t0 = performance.now();
    expect(clean(`${tangled(150_000)} ${SECRET}`)).toBe(LEFT_OUT);
    expect(performance.now() - t0).toBeLessThan(20_000);
    const code = `const a = "x\\n" + foo(bar) { "k": "va\\"lue" }; // ${SECRET}\n`;
    const out = clean(JSON.stringify(JSON.stringify(code.repeat(20_000))));
    expect(out).toContain('[removed]');
    expect(out).not.toContain(SECRET);
  }, 60_000);

  it('cleaning in pieces gives the same and lets the server work between them', async () => {
    const clean = textCleaner([SECRET]);
    const text = `${'a "b\\\\n" %20 &lt; c\n'.repeat(60_000)}${SECRET}`;
    let turns = 0;
    let going = true;
    const tick = (): void => { turns++; if (going) setImmediate(tick); };
    setImmediate(tick);
    const out = await clean.later(text);
    going = false;
    expect(turns).toBeGreaterThan(3);
    expect(out).toBe(clean(text));
    expect(out).not.toContain(SECRET);
  }, 60_000);

  it('a reply that cannot be checked goes with a note in its place and one log line; the rest of the prompt goes', async () => {
    sw.learn(true);
    const r = recorder();
    for (let i = 0; i < 2; i++) r.reply(r.sent({ prompt: 'the task', member: 'm', role: 'doer', label: 'l', phase: 'p' }), { reply: `${tangled(150_000)} ${SECRET}` });
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    const sent = [...stored.values()].filter((f) => f.reply);
    expect(sent.map((f) => f.reply)).toEqual([{ text: LEFT_OUT }, { text: LEFT_OUT }]);
    expect(sent[0].sent.task).toEqual({ text: 'the task' });
    expect(logs.filter((l) => l.includes('too long to check'))).toHaveLength(1);
  }, 60_000);

  it('texts deleted or a secret stored while a text is cleaned: nothing old is sent, the new secret is not in it', async () => {
    const long = `${'a "b\\\\n" %20 &lt; c\n'.repeat(20_000)}late-value-333`;
    for (const what of ['off', 'off and on', 'secret']) {
      sw.learn(true);
      const r = recorder();
      clock += 2000;
      r.reply(r.sent({ prompt: 'x', role: 'doer', label: 'l', phase: 'p' }), { reply: long });
      let now_ = known(SECRET);
      const t = make({ secretValues: () => now_ });
      t.sprint(target());
      calls = [];
      setImmediate(() => { if (what !== 'secret') { sw.learn(false); if (what !== 'off') sw.learn(true); } else { now_ = known(SECRET, 'late-value-333'); t.secretsChanged(); } });
      await advance(t, 0);
      if (what !== 'secret') expect(calls).toEqual([]);
      else expect(calls.filter((c) => c.what === 'PUT bucket').map((c) => c.body.reply?.text.endsWith('[removed]'))).toEqual([true]);
      t.stop();
      timers = [];
    }
  }, 60_000);

  it('the instruction is the one the provider starts its CLI with, or null where it can not be told', () => {
    expect(memberInstruction(false, 'claude', 'doer')).toMatch(/\.fleet-task\.md in the current directory/);
    expect(memberInstruction(true, 'copilot', null)).toBe(memberInstruction(true, 'claude', null));
    expect(memberInstruction(false, 'codex', 'doer')).toMatch(/^You are the doer agent for this whole task\..*\.fleet-task\.md in the current directory/);
    expect(memberInstruction(false, 'agy', 'doer')).toBeNull();
    expect(memberInstruction(false, null, 'doer')).toBeNull();
  });

  it('cuts in the middle and never inside a character', () => {
    expect(cutMiddle('abcdef', 2)).toEqual({ text: 'abef', cut: { at: 2, left: 2 } });
    const s = `ab\u{1F600}cd`;
    const c = cutMiddle(s, 1);
    expect(c.text + '').not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(c.cut!.left).toBe(s.length - c.text.length);
  });

  it('a prompt file over its limit loses the middle of its longest text first', () => {
    const file = buildPromptFile(3, { sent: { kind: 'sent', task: 'T'.repeat(5000), startedAt: at(1) }, reply: { kind: 'reply', state: 'answered', reply: 'R'.repeat(500) } }, { instruction: 'go', role: 'role', provider: null }, (s) => s);
    const fit = fitPromptFile(file, 3000);
    expect(Buffer.byteLength(JSON.stringify(fit))).toBeLessThanOrEqual(3000);
    expect((fit.sent as any).task.cut.left).toBeGreaterThan(0);
    expect((fit.reply as any).text).toBe('R'.repeat(500));
  });

  it('an unfinished last line of a prompt file is left out', () => {
    expect(parseLocalPrompt('{"kind":"sent","n":1}\n{"kind":"reply","st').reply).toBeNull();
    expect(parseLocalPrompt('{"kind":"sent","n":1}\n{"kind":"reply","state":"answered"}\n').reply).toEqual({ kind: 'reply', state: 'answered' });
  });

  it('a log line belongs to the step whose time holds it; between two steps the one before; null before the first', () => {
    const steps = [{ id: 's1', startMs: 10 }, { id: 's2', startMs: 20 }];
    expect([stepAt(5, steps), stepAt(10, steps), stepAt(15, steps), stepAt(25, steps), stepAt(null, steps)]).toEqual([null, 's1', 's1', 's2', null]);
  });

  it('a log line is cleaned, then cut in the middle at 4,000 characters, and says so', () => {
    const msg = `${'a'.repeat(3000)} ${SECRET} ${'b'.repeat(2000)}`;
    const line = logLine({ atMs: null, msg }, [], textCleaner([SECRET]));
    expect(line.text).toHaveLength(4000);
    expect(line.text).not.toContain(SECRET);
    expect(line.text.startsWith('aaa')).toBe(true);
    expect(line.text.endsWith('bbb')).toBe(true);
    const cleanedLength = msg.length - SECRET.length + '[removed]'.length;
    expect(line.cut).toEqual({ at: 2000, left: cleanedLength - 4000 });
    expect('cut' in logLine({ atMs: null, msg: 'short' }, [], (x) => x)).toBe(false);
  });

  it('a part is full at 5,000 lines or 2,000,000 bytes', () => {
    const line = { at: null, step: null, text: 'x' };
    expect(fillPart(Array(5001).fill(line))).toEqual({ take: 5000, full: true });
    expect(fillPart(Array(10).fill(line))).toEqual({ take: 10, full: false });
    const big = { at: null, step: null, text: 'y'.repeat(4000) };
    const r = fillPart(Array(600).fill(big));
    expect(r.full).toBe(true);
    expect(r.take).toBeLessThan(600);
  });
});

describe('uploads', () => {
  it('a declared secret planted in a prompt, its reply, the role and a log line never reaches the cloud', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: `Use the key ${SECRET} to deploy.`, member: 'oak', role: 'doer', phase: 'Develop C1 R1', label: 'Streak [shop-a1]', startedAt: clock });
    r.reply(n, { reply: `Deployed with ${SECRET}.`, usage: { input_tokens: 1, output_tokens: 2 }, cost: 0.25 });
    r.log(`connecting with ${SECRET} now`, clock);
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    const put = calls.filter((c) => c.what === 'PUT bucket');
    expect(put.length).toBe(2);
    const everything = JSON.stringify(calls);
    expect(everything).not.toContain(SECRET);
    const prompt = stored.get(`p${n}`)!;
    expect(prompt).toMatchObject({ schema: 'fleet-sprint-prompt/1', n, state: 'answered', role: 'doer', items: ['shop-a1'], member: 'oak', provider: 'claude', costUsd: 0.25, step: { kind: 'develop', cycle: 1, round: 1 } });
    expect(prompt.sent.task.text).toBe('Use the key [removed] to deploy.');
    expect(prompt.reply.text).toBe('Deployed with [removed].');
    expect(prompt.sent.role.text).toBe('You are the doer. [removed]');
    expect(prompt.sent.instruction.text).toBe('Read the task file.');
    expect(stored.get('log-1')!.lines[0]).toMatchObject({ step: 's2', text: 'connecting with [removed] now' });
    // The ended prompt was taken: its file is gone, the counter stays.
    expect(fs.existsSync(path.join(runDir(), `${n}.jsonl`))).toBe(false);
    expect(t.logParts(RUN, run())).toBe(1);
  });

  it('a secret in the problem of a failed prompt is removed too', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'p', member: `oak-${SECRET}` });
    r.reply(n, { reply: null, problem: `connect failed: token=${SECRET}` });
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get(`p${n}`)).toMatchObject({ state: 'no_reply', problem: 'connect failed: token=[removed]', member: 'oak-[removed]' });
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });

  it('a rejoin while the server runs: texts of the old join are not sent under the new one', async () => {
    let join = { deviceId: 'dev-1', workspaceId: 'ws1' };
    let c: DeviceCredentials = creds;
    sw = createTextsSwitch({ log: () => {}, dataDir: dir, binding: () => join });
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'old' }); r.reply(n, { reply: 'R' });
    join = { deviceId: 'dev-9', workspaceId: 'ws2' };
    c = { ...creds, deviceId: 'dev-9', workspaceId: 'ws2' };
    const t = make({ readCredentials: () => c });
    t.sprint(target());
    await advance(t, 600_000);
    expect(calls).toEqual([]);
    // The new workspace's word: the old texts go, the counter stays.
    sw.learn(true);
    expect(fs.readdirSync(runDir())).toEqual(['seq']);
  });

  it('nothing is asked for before the cloud took the state row', async () => {
    sw.learn(true);
    recorder().sent({ prompt: 'x' });
    const t = make();
    t.sprint(target({ rowTaken: false }));
    await advance(t, 60_000);
    expect(calls).toEqual([]);
    t.sprint(target());
    await advance(t, 0);
    expect(links().map((b) => b.piece)).toEqual(['prompt']);
  });

  it('a waiting prompt is sent with waiting: true and kept; its reply is sent again, then the file goes', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'x', phase: 'Plan C1 R1' });
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(links()).toMatchObject([{ piece: 'prompt', n, waiting: true, generation: 3 }]);
    expect(stored.get(`p${n}`)!.state).toBe('waiting');
    await advance(t, 30_000);
    expect(links()).toHaveLength(1);
    r.reply(n, { reply: '{"verdict":"APPROVED"}' });
    await advance(t, 15_000);
    expect(links().at(-1)).toMatchObject({ piece: 'prompt', n, waiting: false });
    expect(stored.get(`p${n}`)!.reply.text).toBe('{"verdict":"APPROVED"}');
    expect(fs.existsSync(path.join(runDir(), `${n}.jsonl`))).toBe(false);
  });

  it('403 texts_off: the switch goes off and what waits is deleted', async () => {
    sw.learn(true);
    recorder().sent({ prompt: 'x' });
    answers.link.push([403, { error: { code: 'texts_off' } }]);
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(sw.on()).toBe(false);
    expect(fs.readdirSync(runDir())).toEqual(['seq']);
    await advance(t, 600_000);
    expect(links()).toHaveLength(1);
  });

  it('403 texts_daily_limit: this text is dropped, one log line a day, the next text goes on', async () => {
    sw.learn(true);
    const r = recorder();
    const a = r.sent({ prompt: 'a' }); r.reply(a, { reply: 'A' });
    const b = r.sent({ prompt: 'b' }); r.reply(b, { reply: 'B' });
    const c = r.sent({ prompt: 'c' }); r.reply(c, { reply: 'C' });
    answers.link.push([403, { error: { code: 'texts_daily_limit' } }], [403, { error: { code: 'texts_daily_limit' } }]);
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(stored.has(`p${a}`)).toBe(false);
    expect(stored.has(`p${b}`)).toBe(false);
    expect(stored.get(`p${c}`)!.reply.text).toBe('C');
    expect(logs.filter((l) => l.includes('for today'))).toHaveLength(1);
    expect(fs.readdirSync(runDir()).filter((f) => f.endsWith('.jsonl'))).toEqual([]);
  });

  it('403 texts_closed: the sprint\'s texts are deleted and no more links are asked for it', async () => {
    sw.learn(true);
    const r = recorder();
    r.sent({ prompt: 'a' });
    answers.link.push([403, { error: { code: 'texts_closed' } }]);
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(fs.existsSync(runDir())).toBe(false);
    r.sent({ prompt: 'b' });
    t.sprint(target());
    await advance(t, 600_000);
    expect(links()).toHaveLength(1);
  });

  it('5xx and network failures are tried again later, with growing waits; nothing throws', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'a' }); r.reply(n, { reply: 'A' });
    answers.link.push([503], [503], [503]);
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(links()).toHaveLength(1);
    await advance(t, 4_000);
    expect(links()).toHaveLength(1);
    await advance(t, 10 * 60_000);
    expect(stored.get(`p${n}`)!.reply.text).toBe('A');
  });

  it('413: cut more and ask again; 400: dropped with one log line', async () => {
    sw.learn(true);
    const r = recorder();
    const a = r.sent({ prompt: 'a' }); r.reply(a, { reply: 'A' });
    const b = r.sent({ prompt: 'b' }); r.reply(b, { reply: 'B' });
    answers.link.push([413, { error: { code: 'too_large' } }], [200], [400, { error: { code: 'invalid_request', field: 'n' } }]);
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(links().map((x) => x.n)).toEqual([a, a, b]);
    expect(stored.has(`p${a}`)).toBe(true);
    expect(logs.filter((l) => l.includes('field n'))).toHaveLength(1);
  });

  it('the log: lines after the state the steps came from wait; the open part goes at most every 60 s; once more at the end', async () => {
    sw.learn(true);
    const r = recorder();
    r.log('first', Date.parse(at(2)));
    r.log('later than the state', Date.parse(at(200)));
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get('log-1')!.lines.map((l: Obj) => l.text)).toEqual(['first']);
    r.log('second', Date.parse(at(6)));
    t.sprint(target({ run: run({ updatedAt: at(300) }) }));
    await advance(t, 15_000);
    expect(links().filter((x) => x.piece === 'log')).toHaveLength(1);
    await advance(t, 60_000);
    expect(stored.get('log-1')!.lines.map((l: Obj) => [l.text, l.step])).toEqual([['first', 's1'], ['later than the state', 's2'], ['second', 's2']]);
    t.sprint(target({ ended: true }));
    await advance(t, 0);
    await advance(t, 120_000);
    // Nothing left: the sprint's folder and record are gone.
    expect(fs.existsSync(runDir())).toBe(false);
  });

  it('a log of more than 5,000 lines is in closed parts that never change, and a restart keeps the boundaries', async () => {
    sw.learn(true);
    const r = recorder();
    for (let i = 0; i < 5003; i++) r.log(`line ${i}`, Date.parse(at(2)));
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get('log-1')!.lines).toHaveLength(5000);
    expect(stored.get('log-2')!.lines).toHaveLength(3);
    expect(t.logParts(RUN, run())).toBe(2);
    t.stop();
    calls = [];
    const again = make();
    again.sprint(target());
    expect(again.logParts(RUN, run())).toBe(2);
    await advance(again, 0);
    expect(links().filter((x) => x.piece === 'log').map((x) => x.part)).toEqual([2]);
  });

  it('a waiting prompt of a sprint that ended gets no reply: sent as no_reply, then deleted', async () => {
    sw.learn(true);
    const n = recorder().sent({ prompt: 'x' });
    const t = make();
    t.sprint(target({ ended: true }));
    await advance(t, 0);
    await advance(t, 120_000);
    expect(stored.get(`p${n}`)!.state).toBe('no_reply');
    expect(fs.existsSync(runDir())).toBe(false);
  });

  it('after a restart the texts of an ended sprint go without any news of it', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'a' }); r.reply(n, { reply: 'A' });
    answers.link.push([503]);
    const t = make();
    t.sprint(target({ ended: true }));
    await advance(t, 0);
    expect(stored.size).toBe(0);
    t.stop();
    const again = make();
    expect(again.logParts(RUN, null)).toBe(0);
    await advance(again, 10 * 60_000);
    expect(stored.get(`p${n}`)!.reply.text).toBe('A');
    expect(fs.existsSync(runDir())).toBe(false);
  });

  it('the mark changes with a new prompt or log line, and is empty while off', () => {
    const t = make();
    expect(t.mark(RUN)).toBe('');
    sw.learn(true);
    const r = recorder();
    expect(t.mark(RUN)).toBe('');
    r.sent({ prompt: 'a' });
    const m1 = t.mark(RUN);
    r.log('x', clock);
    const m2 = t.mark(RUN);
    expect(new Set(['', m1, m2]).size).toBe(3);
  });

  it('the open part of a log that began anew stays a part of its own, also after a restart', async () => {
    sw.learn(true);
    const r = recorder();
    r.log('one', Date.parse(at(2)));
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get('log-1')!.lines).toHaveLength(1);
    t.stop();
    fs.rmSync(path.join(runDir(), files.SPRINT_TEXTS_LOG_FILE));
    r.log('two', Date.parse(at(3)));
    const again = make();
    again.sprint(target({ run: run({ updatedAt: at(300) }) }));
    await advance(again, 61_000);
    expect(stored.get('log-1')!.lines.map((l: Obj) => l.text)).toEqual(['one']);
    expect(stored.get('log-2')!.lines.map((l: Obj) => l.text)).toEqual(['two']);
  });

  it('while the switch is off nothing is asked for and nothing is written', async () => {
    const t = start();
    t.sprint(target());
    expect(t.logParts(RUN, run())).toBe(0);
    await advance(t, 3_600_000);
    expect(calls).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('the role text a member really used', () => {
  const sha = (t: string) => createHash('sha256').update(t, 'utf-8').digest('hex');
  const CANON = 'canonical doer text\n';
  const file = { relPath: 'doer.md', content: CANON, sha256: sha(CANON) };
  const setup = (installed: Map<string, string> | null | 'hang', readText: string | null = null) => {
    const probes: string[] = [];
    const reads: string[] = [];
    const resolve = createRoleTextResolver({
      member: (name) => (name === 'oak' ? { id: 'id-oak', provider: 'claude' } : null),
      canonical: (_p, role) => (role === 'doer' ? file : null),
      agentsDir: () => '.claude/agents',
      probe: async (id) => { probes.push(id); return installed === 'hang' ? new Promise(() => {}) : installed; },
      read: async (id, _d, rel) => { reads.push(`${id}:${rel}`); return readText; },
      now: () => clock,
      timeoutMs: 50,
    });
    return { resolve, probes, reads };
  };

  it('the installed file has the canonical hash: the canonical text; one probe per member and version', async () => {
    const { resolve, probes, reads } = setup(new Map([['doer.md', sha(CANON)]]));
    expect(await resolve('oak', 'claude', 'doer')).toBe(CANON);
    expect(await resolve('oak', 'claude', 'doer')).toBe(CANON);
    expect(probes).toEqual(['id-oak']);
    expect(reads).toEqual([]);
  });

  it('the installed file differs: its own text, when what was read has the hash the member gave', async () => {
    const OLD = 'older doer text\n';
    const { resolve, reads } = setup(new Map([['doer.md', sha(OLD)]]), OLD);
    expect(await resolve('oak', 'claude', 'doer')).toBe(OLD);
    expect(reads).toEqual(['id-oak:doer.md']);
  });

  it('cannot tell: null (read text with another hash, file missing, probe failed or too slow, unknown member or role)', async () => {
    expect(await setup(new Map([['doer.md', sha('x')]]), 'not x').resolve('oak', 'claude', 'doer')).toBeNull();
    expect(await setup(new Map()).resolve('oak', 'claude', 'doer')).toBeNull();
    expect(await setup(null).resolve('oak', 'claude', 'doer')).toBeNull();
    expect(await setup('hang').resolve('oak', 'claude', 'doer')).toBeNull();
    expect(await setup(new Map([['doer.md', sha(CANON)]])).resolve('elm', 'claude', 'doer')).toBeNull();
    expect(await setup(new Map([['doer.md', sha(CANON)]])).resolve('oak', 'claude', 'planner')).toBeNull();
    expect(await setup(new Map([['doer.md', sha(CANON)]])).resolve('oak', 'claude', '../x')).toBeNull();
  });
});

describe('a cloud secret that went before it could be read', () => {
  it('deletes the texts that wait at once, sends none of them, and new ones go again', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'old text', member: 'm', role: 'doer', label: 'l', phase: 'p' });
    let lost = 0;
    let unreadable = true;
    const t = make({ secretsLost: () => lost, secretValues: () => { if (unreadable) throw Object.assign(new Error('x'), { code: 'secret_unreadable' }); return known(SECRET); } });
    t.sprint(target());
    await advance(t, 0);
    expect(calls).toEqual([]);
    lost = 1;
    t.secretsChanged();
    expect(fs.readdirSync(runDir())).toEqual(['seq']);
    unreadable = false;
    r.reply(n, { reply: 'late' });
    r.log('new line', clock);
    t.sprint(target());
    await advance(t, 10 * 60_000);
    expect(links().map((b) => b.piece)).toEqual(['log']);
    expect(logs.join()).toContain('before it could be read');
  });
});

describe('409 stale_generation', () => {
  it('a generation that changed during the refused upload is tried at once', async () => {
    sw.learn(true);
    recorder().sent({ prompt: 'x' });
    let t!: CloudSprintTexts;
    let first = true;
    const asked: number[] = [];
    t = make({ refreshProjects: () => { asked.push(clock); }, fetch: (async (u: any, i: any) => {
      if (first && !String(u).includes('bucket')) { first = false; t.sprint(target({ generation: 4 })); return new Response(JSON.stringify({ error: { code: 'stale_generation' } }), { status: 409 }); }
      return fakeFetch(u, i);
    }) as typeof fetch });
    t.sprint(target());
    await advance(t, 1000);
    expect(first).toBe(false);
    expect(asked).toEqual([]);
    expect(links()[0].generation).toBe(4);
  });

  it('the project list is read again and the text sent with its generation', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'a' }); r.reply(n, { reply: 'A' });
    answers.link.push([409, { error: { code: 'stale_generation' } }]);
    let asked = 0;
    const t = make({ refreshProjects: () => { asked++; } });
    t.sprint(target());
    await advance(t, 0);
    expect(asked).toBe(1);
    expect(stored.size).toBe(0);
    t.generations([{ projectId: 'proj-shop', generation: 4 }]);
    await advance(t, 0);
    expect(links().map((b) => b.generation)).toEqual([3, 4]);
    expect(stored.get(`p${n}`)!.reply.text).toBe('A');
  });

  it('the project is no longer in the list (not the supervisor): texts deleted at once, no more links', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'a' }); r.reply(n, { reply: 'A' });
    answers.link.push([409, { error: { code: 'stale_generation' } }]);
    const t = make({ refreshProjects: () => {} });
    t.sprint(target());
    await advance(t, 0);
    t.generations([{ projectId: 'proj-other', generation: 1 }]);
    expect(fs.existsSync(runDir())).toBe(false);
    r.sent({ prompt: 'b' });
    await advance(t, 3_600_000);
    expect(links()).toHaveLength(1);
  });

  it('still the refused generation after two lists: stopped as well', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'a' }); r.reply(n, { reply: 'A' });
    answers.link.push([409, { error: { code: 'stale_generation' } }]);
    const t = make({ refreshProjects: () => {} });
    t.sprint(target());
    await advance(t, 0);
    t.generations([{ projectId: 'proj-shop', generation: 3 }]);
    expect(fs.existsSync(runDir())).toBe(true);
    t.generations([{ projectId: 'proj-shop', generation: 3 }]);
    expect(fs.existsSync(runDir())).toBe(false);
  });
});

describe('round 3: local texts never outlive their limit, residue after off, owner-only, bounded log memory', () => {
  const age = (p: string, days: number) => { const t = new Date(clock - days * 86_400_000); fs.utimesSync(p, t, t); };
  const plantRun = (name: string, days: number) => {
    const d = path.join(dir, files.SPRINT_TEXTS_DIR, name);
    fs.mkdirSync(d, { recursive: true });
    for (const f of ['seq', '1.jsonl', 'log.jsonl']) { fs.writeFileSync(path.join(d, f), 'x\n'); age(path.join(d, f), days); }
    age(d, days);
    return d;
  };

  it('a sprint folder silent for 7 days goes at the start and on the look-over timer, with no cloud sprint and no sender', () => {
    sw.learn(true);
    const old = plantRun('old-run', 8);
    const fresh = plantRun('fresh-run', 1);
    const ticks: (() => void)[] = [];
    const s2 = createTextsSwitch({ log: () => {}, dataDir: dir, now: () => clock, setInterval: (fn, ms) => { expect(ms).toBe(HOUSEKEEP_MS); ticks.push(fn); return 1; }, clearInterval: () => {} });
    expect(fs.readdirSync(old)).toEqual(['seq']);
    expect(fs.readdirSync(fresh).sort()).toEqual(['1.jsonl', 'log.jsonl', 'seq']);
    clock += 7 * 86_400_000;
    ticks[0]();
    // The texts go; the number counter stays, so a sprint paused for more than a week never repeats a number.
    expect(fs.readdirSync(fresh)).toEqual(['seq']);
    // The real clock moved the folder's time when its files went: set it back to the fake one.
    age(fresh, 31); age(path.join(fresh, 'seq'), 31);
    ticks[0]();
    expect(fs.existsSync(fresh)).toBe(false);
    s2.stop();
  });

  it('lines written in the second after off are deleted at the next off word and never uploaded when texts come back', async () => {
    sw.learn(true);
    const r = recorder();
    r.log('before off', Date.parse(at(2)));
    sw.learn(false);
    // The recorder still sees the switch for up to a second.
    r.log('after off', Date.parse(at(2)));
    expect(fs.readFileSync(path.join(runDir(), files.SPRINT_TEXTS_LOG_FILE), 'utf-8')).toContain('after off');
    sw.learn(false);
    expect(fs.readdirSync(runDir()).filter((f) => f !== 'seq')).toEqual([]);
    // Off, residue, then on at once: the residue goes before anything is recorded or sent.
    r.log('after off again', Date.parse(at(2)));
    sw.learn(true);
    const t = make();
    t.sprint(target());
    await advance(t, 120_000);
    expect(JSON.stringify(calls)).not.toContain('after off');
  });

  it('the texts folder is owner-only on Windows by its ACL (icacls, inherited by what fleet-sprint writes)', () => {
    const ran: [string, string[]][] = [];
    const s2 = createTextsSwitch({ log: () => {}, dataDir: dir, setInterval: () => 0, clearInterval: () => {}, ownerOnly: { platform: 'win32', windowsUser: 'PC\\me', execFile: (f, a) => { ran.push([f, a]); } } });
    s2.learn(true);
    expect(ran).toEqual([['icacls', [path.join(dir, files.SPRINT_TEXTS_DIR), '/inheritance:r', '/grant:r', 'PC\\me:(OI)(CI)F']]]);
    s2.learn(true);
    expect(ran).toHaveLength(1);
  });

  it('off then on during a running sprint: the new log is read from its start, nothing from before off goes again', async () => {
    sw.learn(true);
    const r = recorder();
    r.log('old one', Date.parse(at(2)));
    r.log('old two', Date.parse(at(2)));
    const t = make();
    t.sprint(target({ run: run({ updatedAt: at(300) }) }));
    await advance(t, 0);
    expect(stored.get('log-1')!.lines.map((l: Obj) => l.text)).toEqual(['old one', 'old two']);
    sw.learn(false);
    sw.learn(true);
    clock += 2000;
    // The new log grows past the old read position before the first pass after on.
    for (let i = 0; i < 5; i++) r.log(`new line ${i} ${'x'.repeat(40)}`, Date.parse(at(3)));
    await advance(t, 61_000);
    expect(stored.get('log-1')!.lines.map((l: Obj) => l.text)).toEqual(['old one', 'old two']);
    expect(stored.get('log-2')!.lines.map((l: Obj) => l.text.slice(0, 10))).toEqual(['new line 0', 'new line 1', 'new line 2', 'new line 3', 'new line 4']);
  });

  it('a texts folder that can not be made owner-only: nothing is recorded', () => {
    const logs2: string[] = [];
    const s2 = createTextsSwitch({ log: (m) => logs2.push(m), dataDir: dir, setInterval: () => 0, clearInterval: () => {}, ownerOnly: { platform: 'win32', windowsUser: 'PC\\me', execFile: () => { throw new Error('icacls failed'); } } });
    s2.learn(true);
    expect(s2.on()).toBe(false);
    expect(fs.existsSync(path.join(dir, files.SPRINT_TEXTS_SWITCH_FILE))).toBe(false);
    expect(recorder().sent({ prompt: 'x' })).toBeNull();
    expect(logs2.some((l) => l.includes('could not restrict'))).toBe(true);
  });

  it('only the open part of the log is held, and each line is cleaned once', async () => {
    sw.learn(true);
    const r = recorder();
    for (let i = 0; i < 5003; i++) r.log(`line ${i}`, Date.parse(at(2)));
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get('log-1')!.lines).toHaveLength(5000);
    expect(t.logStats(RUN).held).toBe(3);
    const cleaned = t.logStats(RUN).cleaned;
    for (let i = 0; i < 10; i++) t.logParts(RUN, run());
    await advance(t, 120_000);
    expect(t.logStats(RUN).cleaned).toBe(cleaned);
    r.log('one more', Date.parse(at(3)));
    r.log('and another', Date.parse(at(3)));
    t.logParts(RUN, run());
    expect(t.logStats(RUN).cleaned).toBe(cleaned + 2);
    expect(t.logStats(RUN).held).toBe(5);
  });

  it('a very long log line keeps only its ends in memory; its secret is removed and cut.left counts every character taken out', async () => {
    sw.learn(true);
    const msg = `${'a'.repeat(100_000)} ${SECRET} end`;
    recorder().log(msg, Date.parse(at(2)));
    const t = make();
    t.sprint(target({ ended: true }));
    await advance(t, 0);
    const line = stored.get('log-1')!.lines[0];
    expect(line.text).toHaveLength(4000);
    expect(line.text.endsWith(' [removed] end')).toBe(true);
    expect(line.cut.at).toBe(2000);
    expect(line.cut.left).toBe(msg.length - SECRET.length + '[removed]'.length - 4000);
  });
});

describe('secrets that could be missed', () => {
  const sentAll = () => JSON.stringify([...stored.values()]);
  const record = (reply: string) => { const r = recorder(); const n = r.sent({ prompt: 'p' }); r.reply(n, { reply }); return n; };

  it('a secret inside a JSON reply: with line breaks, tabs, quotes and other letters, also quoted twice', () => {
    for (const secret of ['first-line-1a\nsecond-line-2b\n\tthird', 'pa"ss$wo\\rd-77', 'gehe\u00edm-wort-\u{1F600}9']) {
      const clean = textCleaner([secret]);
      const inner = JSON.stringify({ key: secret, n: 1 });
      const ascii = inner.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
      expect(clean(inner)).toBe('{"key":"[removed]","n":1}');
      expect(clean(JSON.stringify({ key: secret.replace(/\n/g, '\r\n') }))).toBe('{"key":"[removed]"}');
      expect(clean(ascii)).toBe('{"key":"[removed]","n":1}');
      expect(clean(JSON.stringify({ out: inner }))).toBe('{"out":"{\\"key\\":\\"[removed]\\",\\"n\\":1}"}');
    }
  });

  it('a secret in JSON three strings deep, with other letters escaped in capitals, or with an escaped slash', () => {
    const V = 'pa"ss/wo\\rd\nline-two-\u00e9\u00fc';
    const esc = (s: string, up = false) => s.replace(/[^\x00-\x7f]/g, (c) => { const h = c.charCodeAt(0).toString(16).padStart(4, '0'); return `\\u${up ? h.toUpperCase() : h}`; });
    const j = (k: string) => JSON.stringify({ k });
    const clean = textCleaner([V]);
    for (const text of [j(j(j(V))), esc(j(V), true), j(esc(j(V))), j(V).split('/').join('\\/'), j(j(V).split('/').join('\\/')), j(j(V.replace(/\n/g, '\r\n')))]) {
      expect(clean(text)).toMatch(/^\{[\\"]*k[\\"]*:.*\[removed\][\\"}]*$/);
      expect(clean(text)).not.toContain('line-two');
    }
  });

  it('while the secrets can not be read nothing is asked for or sent; it goes on once they can', async () => {
    sw.learn(true);
    const n = record(`x ${SECRET}`);
    recorder().log(`log ${SECRET}`, Date.parse(at(2)));
    let broken = true;
    const t = make({ secretValues: () => { if (broken) throw new SyntaxError('Unexpected token S3cr3t'); return known(SECRET); } });
    t.sprint(target());
    await advance(t, 60_000);
    expect(calls).toEqual([]);
    expect(t.logParts(RUN, run())).toBe(0);
    expect(logs.some((l) => l.includes('the secrets of this computer can not be read'))).toBe(true);
    expect(logs.join()).not.toContain('S3cr3t');
    broken = false;
    await advance(t, 10 * 60_000);
    expect(stored.get(`p${n}`)!.reply.text).toBe('x [removed]');
  });

  it('a secret replaced or deleted before the upload is still removed; so is one that was there only for a moment', async () => {
    sw.learn(true);
    let now_ = known(SECRET);
    const t = make({ secretValues: () => now_ });
    const n = record(`old ${SECRET} short short-lived-value-1`);
    t.mark(RUN);
    now_ = [...known(SECRET, 'short-lived-value-1')];
    t.secretsChanged();
    now_ = known('the-new-value-22');
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get(`p${n}`)!.reply.text).toBe('old [removed] short [removed]');
  });

  it('earlier values are forgotten once no text waits', async () => {
    sw.learn(true);
    let now_ = known('ordinary-word');
    const t = make({ secretValues: () => now_ });
    now_ = known(SECRET);
    t.secretsChanged();
    const n = record('an ordinary-word here');
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get(`p${n}`)!.reply.text).toBe('an ordinary-word here');
  });

  it('a secret stored while a pass runs is removed from the next text of that pass', async () => {
    sw.learn(true);
    record('first');
    const n = record('has late-value-333');
    let now_ = known(SECRET);
    const t = make({ secretValues: () => now_, fetch: (async (u: any, i: any) => { now_ = known(SECRET, 'late-value-333'); return fakeFetch(u, i); }) as typeof fetch });
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get(`p${n}`)!.reply.text).toBe('has [removed]');
  });

  it.each([['gone', () => known('other-value-1')], ['new at the same time', () => known('other-value-1', 'another-value-2')]])('after a restart with a secret %s: the texts that wait are deleted, not sent; new ones go', async (_n, after) => {
    sw.learn(true);
    record(`x ${SECRET}`);
    recorder().log(`log ${SECRET}`, Date.parse(at(2)));
    const t = make({ secretValues: () => known(SECRET, 'other-value-1') });
    t.stop();
    const state = fs.readFileSync(path.join(dir, 'cloud-sprint-texts.json'), 'utf-8');
    expect(state).not.toContain(SECRET);
    let ready = false;
    const t2 = make({ secretValues: after, secretsReady: () => ready });
    t2.sprint(target());
    await advance(t2, 30_000);
    expect(calls).toEqual([]);
    ready = true;
    await advance(t2, 60_000);
    expect(sentAll()).not.toContain(SECRET);
    expect(calls).toEqual([]);
    expect(logs.filter((l) => l.includes('are deleted'))).toHaveLength(1);
    const n = record('later');
    await advance(t2, 60_000);
    expect(stored.get(`p${n}`)!.reply.text).toBe('later');
  });

  it('after a restart with the same secrets what waits is sent', async () => {
    sw.learn(true);
    const n = record(`x ${SECRET}`);
    make({ secretValues: () => known(SECRET) }).stop();
    const t = make({ secretValues: () => known('one-more-value', SECRET) });
    t.sprint(target());
    await advance(t, 0);
    expect(stored.get(`p${n}`)!.reply.text).toBe('x [removed]');
  });
});

describe('which texts a restart deletes', () => {
  const S = (value: string, mark: string) => ({ value, mark });
  const filesOf = (id = RUN) => { try { return fs.readdirSync(files.sprintTextsPaths(dir).runDir(id)).filter((f) => f !== 'seq').sort(); } catch { return []; } };
  const deleted = () => logs.filter((l) => l.includes('are deleted')).length;
  const stop = (t: CloudSprintTexts) => { t.stop(); expect(timers).toEqual([]); };
  const begin = () => { const r = recorder(); const n = r.sent({ prompt: 'p' }); r.log('x', Date.parse(at(2))); return n; };

  describe('a secret only in the environment', () => {
    const sources = (env: Record<string, string>) => {
      const none = path.join(dir, 'none');
      const hubCredentialsPath = path.join(dir, 'hub.json');
      if (!fs.existsSync(hubCredentialsPath)) fs.writeFileSync(hubCredentialsPath, '{}');
      return { store: { heldSecrets: () => [] }, readCredentials: () => creds, local: () => [], live: () => [], agents: () => [], env, dataDir: none, fleetKeyPath: none, envDir: none, hubCredentialsPath };
    };
    const secrets = (value?: string) => () => deviceSecrets(sources(value === undefined ? {} : { FORGE_TOKEN: value }));
    beforeEach(() => { encryptPassword('makes the key'); sw.learn(true); });

    it.each([['unchanged', 'forge-token-1', true], ['changed', 'forge-token-2', false], ['removed', undefined, false]] as const)('a restart with it %s: the texts that wait stay only when it is the same', async (_n, next, stay) => {
      stop(make({ secretValues: secrets('forge-token-1') }));
      begin();
      stop(make({ secretValues: secrets('forge-token-1') }));
      // A new process has another start time.
      vi.resetModules();
      const { deviceSecrets: again } = await import('../src/services/cloud-texts-secrets.js');
      expect(again).not.toBe(deviceSecrets);
      stop(make({ secretValues: () => again(sources(next === undefined ? {} : { FORGE_TOKEN: next })) }));
      expect(fs.readdirSync(runDir()).sort()).toEqual(stay ? ['1.jsonl', 'log.jsonl', 'seq'] : ['seq']);
    });

    it('its mark is in the state file and in no upload or log line; the data folder holds neither the value nor a copy of it', async () => {
      const mark = secrets('forge-token-1')().find((s) => s.value === 'forge-token-1')!.mark;
      const r = recorder();
      r.reply(r.sent({ prompt: 'p', member: 'm', role: 'doer', label: 'l', phase: 'x' }), { reply: 'it says forge-token-1 here' });
      const t = make({ secretValues: secrets('forge-token-1') });
      t.sprint(target());
      await advance(t, 1000);
      expect(stored.get('p1')!.reply.text).toBe('it says [removed] here');
      expect(fs.readFileSync(stateFile(), 'utf-8')).toContain(mark);
      const out = JSON.stringify([calls, logs, [...stored.values()]]);
      for (const x of [mark, mark.split('@')[2], 'forge-token-1']) expect(out).not.toContain(x);
      const all = (fs.readdirSync(dir, { recursive: true }) as string[]).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile());
      expect(all.length).toBeGreaterThan(2);
      // An encrypted value is three hex texts with colons.
      for (const f of all) expect([f, /forge-token-1|[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]/.test(fs.readFileSync(f, 'utf-8'))]).toEqual([f, false]);
      stop(t);
    });
  });

  it('an idle restart after a session secret, the cloud secrets complete only later: a new sprint keeps its texts', async () => {
    sw.learn(true);
    stop(make({ secretValues: () => [S(SECRET, 'a'), S('session-value-1', 'sess')] }));
    let ready = false;
    const t = make({ secretValues: () => [S(SECRET, 'a')], secretsReady: () => ready });
    await advance(t, 1000);
    ready = true;
    await advance(t, 60 * 60_000);
    const n = begin();
    t.sprint(target()); t.mark(RUN);
    await advance(t, 0);
    expect([filesOf(), deleted()]).toEqual([[`${n}.jsonl`, 'log.jsonl'], 0]);
  });

  it('a sprint that begins right after the start, before the cloud secrets are complete, keeps its texts; an older one loses them', async () => {
    sw.learn(true);
    const n = begin();
    stop(make({ secretValues: () => [S(SECRET, 'a'), S('session-value-1', 'sess')] }));
    let ready = false;
    const t = make({ secretValues: () => [S(SECRET, 'a')], secretsReady: () => ready });
    const other = createPromptTextRecorder({ dataDir: dir, runId: 'later-1', now: () => clock });
    const m = other.sent({ prompt: 'q' });
    await advance(t, 20_000);
    expect(filesOf()).toContain(`${n}.jsonl`);
    ready = true;
    // No news of any sprint is needed for the check.
    await advance(t, 10_000);
    expect([filesOf(), filesOf('later-1'), deleted()]).toEqual([[], [`${m}.jsonl`], 1]);
  });

  it('a secret deleted while nothing waited, then a sprint and a restart: the texts stay', async () => {
    sw.learn(true);
    let now_ = [S(SECRET, 'a'), S('old-value-123', 'old')];
    const t = make({ secretValues: () => now_ });
    await advance(t, 60_000);
    now_ = [S(SECRET, 'a')];
    await advance(t, 24 * 60 * 60_000);
    const n = begin();
    t.sprint(target());
    await advance(t, 0);
    t.mark(RUN);
    stop(t);
    const t2 = make({ secretValues: () => now_ });
    t2.sprint(target());
    await advance(t2, 0);
    expect([filesOf().includes(`${n}.jsonl`), deleted()]).toEqual([true, 0]);
  });

  it('a secret deleted while one sprint waited: only that one loses its texts at the restart, not a later one', async () => {
    sw.learn(true);
    let now_ = [S(SECRET, 'a'), S('old-value-123', 'old')];
    begin();
    const t = make({ secretValues: () => now_ });
    now_ = [S(SECRET, 'a')];
    await advance(t, 2 * 60_000);
    const m = createPromptTextRecorder({ dataDir: dir, runId: 'later-1', now: () => clock }).sent({ prompt: 'q' });
    await advance(t, 2 * 60_000);
    stop(t);
    const t2 = make({ secretValues: () => now_ });
    await advance(t2, 0);
    expect([filesOf(), filesOf('later-1')]).toEqual([[], [`${m}.jsonl`]]);
  });

  it('a secret deleted just before the first look at a new sprint counts as one of its own', async () => {
    sw.learn(true);
    let now_ = [S(SECRET, 'a'), S('old-value-123', 'old')];
    const t = make({ secretValues: () => now_ });
    const r = recorder();
    const n = r.sent({ prompt: 'p' });
    r.reply(n, { reply: 'has old-value-123' });
    now_ = [S(SECRET, 'a')];
    clock += 11_000;
    t.mark(RUN);
    stop(t);
    const t2 = make({ secretValues: () => now_ });
    t2.sprint(target());
    await advance(t2, 60_000);
    expect(calls).toEqual([]);
    expect(filesOf()).toEqual([]);
  });

  it('the same value stored again, then a restart: the texts stay', async () => {
    sw.learn(true);
    let now_ = [S(SECRET, 'enc1')];
    const t = make({ secretValues: () => now_ });
    const n = begin();
    t.sprint(target());
    await advance(t, 0);
    now_ = [S(SECRET, 'enc2')];
    t.secretsChanged();
    stop(t);
    const t2 = make({ secretValues: () => now_ });
    t2.sprint(target());
    await advance(t2, 0);
    expect([filesOf().includes(`${n}.jsonl`), deleted()]).toEqual([true, 0]);
  });

  it('a running sprint, a session secret and a restart: the reply that comes later is not sent either', async () => {
    sw.learn(true);
    const t = make({ secretValues: () => [S(SECRET, 'a'), S('session-value-1', 'sess')] });
    const n = begin();
    t.sprint(target());
    await advance(t, 0);
    stop(t);
    const t2 = make({ secretValues: () => [S(SECRET, 'a')] });
    t2.sprint(target());
    await advance(t2, 0);
    recorder().reply(n, { reply: 'uses session-value-1' });
    await advance(t2, 120_000);
    expect(JSON.stringify([...stored.values()])).not.toContain('session-value-1');
  });

  it('off and on before the check: the old texts are gone, and those of the same sprint after it stay', async () => {
    sw.learn(true);
    begin();
    stop(make({ secretValues: () => [S(SECRET, 'a'), S('session-value-1', 'sess')] }));
    let ready = false;
    const t = make({ secretValues: () => [S(SECRET, 'a')], secretsReady: () => ready });
    sw.learn(false);
    sw.learn(true);
    clock += 2000;
    const n = begin();
    ready = true;
    await advance(t, 10_000);
    expect([filesOf(), deleted()]).toEqual([[`${n}.jsonl`, 'log.jsonl'], 0]);
  });

  it('texts that can not be deleted are not sent either; tried again until they are gone', async () => {
    sw.learn(true);
    begin();
    stop(make({ secretValues: () => [S(SECRET, 'a'), S('session-value-1', 'sess')] }));
    const rm = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
    let t: CloudSprintTexts;
    try {
      t = make({ secretValues: () => [S(SECRET, 'a')] });
      t.sprint(target());
      await advance(t, 60_000);
      expect(calls).toEqual([]);
      expect(filesOf()).toHaveLength(2);
    } finally { rm.mockRestore(); }
    await advance(t, 60_000);
    expect(calls).toEqual([]);
    expect(filesOf()).toEqual([]);
  });

  it.each([
    ['missing', () => fs.rmSync(stateFile())],
    ['damaged', () => fs.writeFileSync(stateFile(), '{"version":1,')],
    ['without marks', () => { const s = JSON.parse(fs.readFileSync(stateFile(), 'utf-8')); delete s.marks; delete s.runs; fs.writeFileSync(stateFile(), JSON.stringify(s)); }],
  ])('the state file is %s at the start: what waits is deleted with one log line, a later prompt is sent', async (_n, spoil) => {
    sw.learn(true);
    const r = recorder();
    r.reply(r.sent({ prompt: 'p' }), { reply: 'has old-value-123' });
    stop(make({ secretValues: () => [S(SECRET, 'a'), S('old-value-123', 'old')] }));
    spoil();
    const t = start({ secretValues: () => [S(SECRET, 'a')] });
    t.sprint(target());
    await advance(t, 60_000);
    expect([calls, filesOf(), deleted()]).toEqual([[], [], 1]);
    const n = recorder().sent({ prompt: 'later' });
    await advance(t, 60_000);
    expect(stored.get(`p${n}`)!.sent.task.text).toBe('later');
    expect(deleted()).toBe(1);
  });

  it('a first run without a state file and with nothing waiting: silent, and the first sprint is sent', async () => {
    sw.learn(true);
    logs = [];
    const t = start();
    await advance(t, 5 * 60_000);
    expect(logs).toEqual([]);
    const n = begin();
    t.sprint(target());
    await advance(t, 0);
    expect(stored.has(`p${n}`)).toBe(true);
    expect(deleted()).toBe(0);
  });

  it('marks that could not be stored are stored at the next look', async () => {
    sw.learn(true);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
    let t: CloudSprintTexts;
    try { t = make(); } finally { rename.mockRestore(); }
    expect(JSON.parse(fs.readFileSync(stateFile(), 'utf-8')).marks).toEqual([]);
    await advance(t, 60_000);
    expect(JSON.parse(fs.readFileSync(stateFile(), 'utf-8')).marks).toHaveLength(2);
  });

  it('a state file with damaged marks deletes rather than sends', async () => {
    sw.learn(true);
    begin();
    fs.writeFileSync(path.join(dir, 'cloud-sprint-texts.json'), JSON.stringify({ version: 1, binding: { deviceId: 'dev-1', workspaceId: 'ws1' }, sprints: {}, marks: [], runs: { [RUN]: 7 } }));
    const t = make();
    t.sprint(target());
    await advance(t, 60_000);
    expect([calls, filesOf()]).toEqual([[], []]);
  });
});

describe('the end of a sprint', () => {
  it('texts_off as a late answer to an earlier join deletes nothing of this one', async () => {
    sw.learn(true);
    const r = recorder();
    r.reply(r.sent({ prompt: 'p' }), { reply: 'x' });
    let now_ = creds;
    answers.link.push([403, { error: { code: 'texts_off' } }]);
    const t = make({ readCredentials: () => now_, fetch: (async (u: any, i: any) => { now_ = { ...creds, workspaceId: 'ws2', credential: 'other' }; return fakeFetch(u, i); }) as typeof fetch });
    t.sprint(target());
    await advance(t, 0);
    expect(calls).toHaveLength(1);
    expect(sw.on()).toBe(true);
  });

  const texts = (k: string) => (stored.get(k)?.lines ?? []).map((l: Obj) => l.text);
  const stateNow = () => JSON.parse(fs.readFileSync(path.join(dir, 'cloud-sprint-texts.json'), 'utf-8'));

  it('log lines after the first final upload still go; much later ones never begin part 1 anew', async () => {
    sw.learn(true);
    const r = recorder();
    r.log('one', Date.parse(at(2)));
    const t = make();
    t.sprint(target({ ended: true }));
    await advance(t, 0);
    expect(texts('log-1')).toEqual(['one']);
    r.log('last words', Date.parse(at(40)));
    await advance(t, 5 * 60_000);
    expect(texts('log-1')).toEqual(['one', 'last words']);
    expect(fs.existsSync(runDir())).toBe(false);
    clock += 2000;
    r.log('far too late', Date.parse(at(90)));
    t.sprint(target({ ended: true }));
    await advance(t, 5 * 60_000);
    expect(texts('log-1')).toEqual(['one', 'last words']);
    expect(fs.existsSync(runDir())).toBe(false);
    expect(loops()).toEqual([]);
  });

  it('a sprint that ends while texts are off is not waited for when they come back', async () => {
    sw.learn(true);
    recorder().log('one', Date.parse(at(2)));
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    sw.learn(false);
    t.sprint(target({ ended: true }));
    expect(stateNow().sprints[RUN].endedAt).toBe(clock);
    sw.learn(true);
    await advance(t, 3 * 60_000);
    expect(stateNow().sprints[RUN].shut).toBe(true);
    expect(loops()).toEqual([]);
  });

  it('a record without any news of its sprint keeps no loop going, and goes after 30 days', async () => {
    sw.learn(true);
    recorder().log('one', Date.parse(at(2)));
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    t.stop();
    timers = [];
    const t2 = make();
    await advance(t2, 60_000);
    expect(loops()).toEqual([]);
    t2.stop();
    timers = [];
    const file = path.join(runDir(), 'log.jsonl');
    fs.utimesSync(file, clock / 1000, clock / 1000);
    clock += 31 * 24 * 60 * 60_000;
    // Still written to: a sprint that runs so long keeps its texts over a restart.
    fs.utimesSync(file, clock / 1000 - 60, clock / 1000 - 60);
    const t3 = make();
    await advance(t3, 0);
    expect(Object.keys(stateNow().sprints)).toEqual([RUN]);
    expect(fs.existsSync(file)).toBe(true);
    t3.stop();
    timers = [];
    fs.utimesSync(file, clock / 1000 - 31 * 24 * 60 * 60, clock / 1000 - 31 * 24 * 60 * 60);
    const t4 = make();
    await advance(t4, 0);
    expect(stateNow().sprints).toEqual({});
  });
});

describe('the log during an upload and at its limit', () => {
  it('a part closed by the views during an upload is sent once under its own number, and the next lines under the next', async () => {
    sw.learn(true);
    const r = recorder();
    for (let i = 0; i < 5001; i++) r.log(`line ${i}`, Date.parse(at(2)));
    let t!: CloudSprintTexts;
    let once = true;
    t = make({
      fetch: (async (u: any, i: any) => {
        // While part 1 is on its way the log grows and the views ask for the parts.
        if (once && String(u).startsWith('https://bucket.test/')) { once = false; for (let k = 5001; k < 10_002; k++) r.log(`line ${k}`, Date.parse(at(2))); t.logParts(RUN, run()); }
        return fakeFetch(u, i);
      }) as typeof fetch,
    });
    t.sprint(target());
    await advance(t, 0);
    expect(links().map((b) => b.part)).toEqual([1, 2, 3]);
    expect([1, 2, 3].map((p) => [stored.get(`log-${p}`)!.lines.length, stored.get(`log-${p}`)!.lines[0].text])).toEqual([[5000, 'line 0'], [5000, 'line 5000'], [2, 'line 10000']]);
  });

  it('the open part closed during its own upload: the new open part still goes, also with as many lines', async () => {
    sw.learn(true);
    const r = recorder();
    r.log('line 0', Date.parse(at(2)));
    let t!: CloudSprintTexts;
    let once = true;
    t = make({
      fetch: (async (u: any, i: any) => {
        if (once && String(u).startsWith('https://bucket.test/')) { once = false; for (let k = 1; k <= 5000; k++) r.log(`line ${k}`, Date.parse(at(2))); t.logParts(RUN, run()); }
        return fakeFetch(u, i);
      }) as typeof fetch,
    });
    t.sprint(target({ ended: true }));
    await advance(t, 5 * 60_000);
    expect(stored.get('log-1')!.lines).toHaveLength(5000);
    expect(stored.get('log-2')!.lines.map((l: Obj) => l.text)).toEqual(['line 5000']);
  });

  it('413 for a prompt that was already cut to the limit: cut still counts from the whole text', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'q '.repeat(5_500_000) });
    r.reply(n, { reply: 'ok' });
    answers.link.push([413, { error: { code: 'too_large' } }]);
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    const task = stored.get(`p${n}`)!.sent.task;
    expect(task.text.length).toBeLessThan(5_000_000);
    expect(task.text.length + task.cut.left).toBe(11_000_000);
  });

  it('after 100 parts new lines are counted, not kept', async () => {
    sw.learn(true);
    const r = recorder();
    r.log('one', Date.parse(at(2)));
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    t.stop();
    const f = path.join(dir, 'cloud-sprint-texts.json');
    const st = JSON.parse(fs.readFileSync(f, 'utf-8'));
    st.sprints[RUN].closedParts = 100;
    fs.writeFileSync(f, JSON.stringify(st));
    const t2 = make();
    for (let i = 0; i < 500; i++) r.log(`more ${i}`, Date.parse(at(2)));
    expect(t2.logParts(RUN, run())).toBe(100);
    expect(t2.logStats(RUN).held).toBe(0);
  });

  it('413 for a prompt under the limit: the second upload is half as large, and cut counts all that is missing', async () => {
    sw.learn(true);
    const r = recorder();
    const n = r.sent({ prompt: 'q'.repeat(100_000) });
    r.reply(n, { reply: 'ok' });
    answers.link.push([413, { error: { code: 'too_large' } }]);
    const t = make();
    t.sprint(target());
    await advance(t, 0);
    const file = stored.get(`p${n}`)!;
    expect(JSON.stringify(file).length).toBeLessThan(55_000);
    expect(file.sent.task.text.length + file.sent.task.cut.left).toBe(100_000);
  });
});

describe('the sentence a member is started with', () => {
  const all = ['claude', 'agy', 'opencode', 'codex', 'copilot'];
  it.each(all)('%s: what is told is what the command holds, on every OS; else null', (name) => {
    const provider = getProvider(name as any);
    for (const resuming of [false, true]) {
      for (const agentName of [undefined, 'doer']) {
        const said = memberInstruction(resuming, name, agentName ?? null);
        if (said === null) { expect(['claude', 'codex', 'copilot']).not.toContain(name); continue; }
        const opts = { folder: '/w', promptFile: '.fleet-task.md', sessionId: 'a0b1c2d3-0000-4000-8000-000000000000', resuming, agentName };
        for (const os_ of [new LinuxCommands(), new WindowsCommands()]) expect(os_.buildAgentPromptCommand(provider, opts)).toContain(`"${said}"`);
      }
    }
  });
});
