/**
 * The pure part of the sprint views (src/services/cloud-sprint-view.ts): what
 * the cloud gets of a fleet-sprint run, and what never leaves the device. The
 * last test builds from the state that the engine's own viewer serves.
 */
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import { buildSprintView, cleanText, contentHashOf, cut, endWordOf, packRun, parsePhaseTitle, prepareClean, replyFacts, stateWord, streakIds, viewIdOf, type SprintInput } from '../src/services/cloud-sprint-view.js';
import { at, listRow, phase, PRIVATE, REPLIES, sampleRun, START } from './helpers/sprint-run.js';
// @ts-expect-error -- the engine's viewer is plain .mjs
import { createDashboardViewer } from '../packages/apra-fleet-workflow/src/viewer/index.mjs';
// @ts-expect-error -- the engine's cutting is plain .mjs
import { leanifyState } from '../packages/apra-fleet-workflow/src/viewer/lean-state.mjs';
// @ts-expect-error -- the supervisor is plain .mjs
import { resolveChildState } from '../packages/apra-fleet-se/src/supervisor/api.mjs';

const VID = viewIdOf('dev-1', 'shop-1-abc123', START)!;
const replies = () => new Map(Object.entries(REPLIES).map(([k, v]) => [k, replyFacts(v)]));
const input = (over: Partial<SprintInput> = {}): SprintInput => ({
  sprintId: 'shop-1-abc123', viewId: VID, row: listRow(), run: sampleRun(), ended: null, unresponsive: false, replies: replies(), clean: prepareClean(['known-secret-value'], 'jdoe'), ...over,
});
const view = (over: Partial<SprintInput> = {}) => buildSprintView(input(over))!;

describe('state row', () => {
  it('a running sprint, every field', () => {
    expect(view().row).toEqual({
      runId: 'shop-1-abc123', cloudRunId: null, name: 'A small shop', state: 'running', pause: null,
      now: { step: 'develop', cycle: 1, round: 2, since: at(15), streak: { name: 'basket', member: 'oak', items: 2 } },
      items: { done: 1, total: 5 }, questions: 1, startedAt: START, endedAt: null, cost: { usd: 2.5, unknownPrompts: 1 },
      goal: 'P1/P2', maxCycles: 3, branch: 'feat/shop', base: 'main', result: null, reason: null, prUrl: null,
    });
  });

  it('the name falls back to the branch', () => {
    expect(view({ row: listRow({ name: null }) }).row.name).toBe('feat/shop');
  });

  it.each([
    ['success', 'none', 'succeeded'], ['success-with-warnings', 'none', 'succeeded'], ['failed', 'none', 'failed'], ['cancelled', 'none', 'stopped'],
    ['running', 'pausing', 'pausing'], ['running', 'paused', 'paused'], ['running', 'none', 'running'], ['something-new', 'none', null], [null, 'none', null],
  ])('status %s with pause %s is %s', (status, pause, word) => { expect(stateWord(status, pause)).toBe(word); });

  it.each([
    ['a usage limit', { resumeAt: at(90) }, 'running', 'usage_limit'],
    ['a question', { resumeAt: null }, 'paused-awaiting-decision', 'question'],
    ['a person, while a question is open that holds nothing up', { resumeAt: null }, 'running', 'other'],
  ])('paused by %s; the pause text is not sent', (_n, pause, decisions, kind) => {
    const run = sampleRun();
    run.pause = { status: 'paused', reason: PRIVATE, since: at(20), ...pause };
    run.extensions.decisions.state = decisions;
    expect(view({ run }).row).toMatchObject({ state: 'paused', pause: { kind, member: null, since: at(20), resumeAt: pause.resumeAt } });
  });

  it('an ended sprint: no "now", nothing given out, the reason is the engine code in words, never its message', () => {
    const run = sampleRun();
    Object.assign(run, { status: 'failed', endedAt: at(40) });
    run.extensions.terminal = { verdict: 'ABORTED', terminalReason: 'BEADS_SYNC_CONFLICT', message: PRIVATE, prUrl: 'https://git.example/pr/1' };
    const v = view({ run });
    expect(v.row).toMatchObject({ state: 'failed', now: null, endedAt: at(40), questions: 0, result: 'ABORTED', reason: 'Ended: beads sync conflict', prUrl: 'https://git.example/pr/1' });
    expect(v.run.items.some((i) => i.state === 'given_out')).toBe(false);
    expect(v.run.activity.at(-1)).toMatchObject({ ms: null, ok: false, outcome: 'failed' });
  });

  it('ended by a signal: the record still says running, but it has an end time', () => {
    const run = sampleRun();
    Object.assign(run, { endedAt: at(40), terminalReason: 'SIGTERM' });
    expect(view({ run }).row).toMatchObject({ state: 'stopped', now: null, endedAt: at(40) });
    expect(endWordOf(sampleRun())).toBeNull();
  });

  it('the reason does not repeat the state', () => {
    const run = sampleRun();
    Object.assign(run, { status: 'success', endedAt: at(40), terminalReason: 'success' });
    expect(view({ run }).row).toMatchObject({ state: 'succeeded', reason: null });
  });

  it('a crash and a forced stop have no end time', () => {
    expect(view({ ended: 'crashed' }).row).toMatchObject({ state: 'crashed', endedAt: null, now: null });
    expect(view({ ended: 'stopped' }).row).toMatchObject({ state: 'stopped', endedAt: null });
    expect(view({ unresponsive: true }).row.state).toBe('unresponsive');
  });

  it('a pull request link that is not https or carries a login is left out', () => {
    for (const prUrl of ['http://git.example/1', 'javascript:alert(1)', 'https://u:p@git.example/1']) {
      const run = sampleRun();
      Object.assign(run, { status: 'success', result: { verdict: 'PASS', prUrl } });
      expect(view({ run }).row).toMatchObject({ result: 'PASS', prUrl: null });
    }
  });
});

describe('run file', () => {
  it('steps in order, with their results', () => {
    expect(view().run.steps.map((s) => [s.id, s.kind, s.cycle, s.round, s.result])).toEqual([
      ['s1', 'ensure-sprint-branch', null, null, 'done'], ['s2', 'plan', 1, 1, 'approved'], ['s3', 'develop', 1, 1, 'done'],
      ['s4', 'review', 1, 1, 'sent_back'], ['s5', 'develop', 1, 2, null],
    ]);
    // A verdict that was not read is not "done".
    expect(view({ replies: new Map() }).run.steps.map((s) => s.result)).toEqual(['done', null, 'done', null, null]);
  });

  it('never tells which single item of a streak is worked on', () => {
    const items = Object.fromEntries(view().run.items.map((i) => [i.id, i]));
    expect(items['shop-b1']).toMatchObject({ state: 'given_out', ready: true, streak: 'basket', order: 1, tier: 'premium' });
    expect(items['shop-b2']).toMatchObject({ state: 'given_out', ready: true, waits: ['shop-b1'] });
    // A leftover in_progress outside the running streak.
    expect(items['shop-c1']).toMatchObject({ state: 'open', ready: true });
    for (const id of ['shop-b1', 'shop-b2', 'shop-c1']) expect(items[id]).not.toHaveProperty('updatedAt');
    expect(items['shop-a2'].updatedAt).toBe(at(-30));
    // Whichever item is in progress, the same is sent.
    const other = sampleRun();
    const [b1, b2] = other.extensions.beads.sprintTasks.slice(3, 5);
    Object.assign(b1, { status: 'open', ready: true, updated_at: at(1) });
    Object.assign(b2, { status: 'in_progress', ready: false, updated_at: at(18) });
    expect(view({ run: other }).run).toEqual(view().run);
    expect(JSON.stringify(view())).not.toContain('in_progress');
  });

  it('a label cut in the middle of an id finds the rest of the streak by its name', () => {
    expect(streakIds('Streak [shop-b1, sho...')).toEqual({ ids: ['shop-b1'], whole: false });
    const run = sampleRun();
    run.tree[0].phases.at(-1).events[0].data.label = 'Streak [shop-b1, sho...';
    expect(view({ run }).run.items.filter((i) => i.state === 'given_out').map((i) => i.id)).toEqual(['shop-b1', 'shop-b2']);
  });

  it('counts by the rule of the engine: no parents, nothing below the goal', () => {
    const { run } = view();
    expect(run.counts).toEqual({ done: 1, total: 5 });
    expect(run.items.filter((i) => !i.counts).map((i) => i.id)).toEqual(['shop-1', 'shop-z1']);
  });

  it('activity: repeated prompts are one row, roles and words from the reply, fixed sentences as reasons', () => {
    const { activity } = view().run;
    expect(activity.map((a) => [a.id, a.step, a.role, a.outcome, a.asked, a.streak])).toEqual([
      ['p1', 's2', 'planner', 'done', 1, null], ['p2', 's2', 'plan-reviewer', 'approved', 1, null], ['d1', 's3', 'doer', 'done', 2, 'list'],
      ['r1', 's4', 'reviewer', 'sent_back', 1, null], ['d2', 's5', 'doer', null, 1, 'basket'],
    ]);
    expect(activity[2]).toMatchObject({ ms: 120_000, costUsd: 0.6, tokens: { in: 20, out: 40, cacheRead: 60, cacheWrite: 80 }, startedAt: at(5), ok: true });
    expect(activity[3].reasons).toEqual([{ kind: 'sent_back', item: 'shop-a2', text: 'The review asked to reopen this item' }, { kind: 'new_item', item: null, text: 'The review proposed an item (P1)' }]);
    expect(activity[1].reasons).toEqual([{ kind: 'finding', item: 'shop-a2', text: 'The plan review found: missing test task' }]);
    expect(activity[4]).toMatchObject({ ms: null, costUsd: null, tokens: null, ok: true, reasons: [], text: { sent: null, received: null } });
    expect(activity[3].text.received).toBe(REPLIES.r1.length);
  });

  it('sprint texts: a row lists the numbers of its prompts, a repeated prompt joins them; logParts only when begun', () => {
    const plain = view().run;
    expect(plain.activity.some((a) => 'prompts' in a)).toBe(false);
    expect('logParts' in plain).toBe(false);
    const run = sampleRun();
    const develop = run.tree[0].phases[3].events;
    develop[0].data.textN = 12;
    develop[1].data.textN = 13;
    run.tree[0].phases[2].events[0].data.textN = 7;
    const withTexts = view({ run, logParts: 2 }).run;
    expect(withTexts.activity.map((a) => [a.id, a.prompts])).toEqual([['p1', [7]], ['p2', undefined], ['d1', [12, 13]], ['r1', undefined], ['d2', undefined]]);
    expect(withTexts.logParts).toBe(2);
    expect(view({ run: sampleRun(), logParts: 0 }).run).toEqual(plain);
  });

  it('questions, problems and details', () => {
    const { run } = view();
    expect(run.questions).toEqual([{ id: 'dec-1', item: 'shop-a2', question: 'Which colour? ask [e-mail]', options: ['red', 'blue'], recommendation: 'red', raisedAt: at(12), answer: null }]);
    expect(run.problems).toEqual([
      { step: 's1', at: new Date(Date.parse(at(0)) + 5).toISOString(), kind: 'command', text: 'A command failed on oak' },
      { step: 's3', at: at(6), kind: 'prompt', text: 'A prompt failed on oak' },
    ]);
    expect(run.details).toEqual({
      why: null, roots: ['shop-1'], behindBase: null, roles: null,
      members: [{ name: 'oak', agent: 'claude', os: null, fleetVersion: null, warnings: [{ text: 'member offline', fix: 'bring the member back online' }] }],
      tools: [{ member: 'oak', role: 'doer', tool: 'knowledge', calls: 3 }, { member: 'oak', role: 'doer', tool: 'code', calls: 3 }],
      database: { prefix: 'shop' },
    });
    expect(run).not.toHaveProperty('plans');
    expect(run).not.toHaveProperty('rounds');
  });

  it('no prompt, reply, note, command, log line, error, description or folder leaves the device', () => {
    for (const ended of [null, 'crashed'] as const) expect(JSON.stringify(view({ ended }))).not.toContain(PRIVATE);
    expect(JSON.stringify(view())).not.toContain('/home/');
  });

  it.each([
    [{ passed: false, sections: [{ name: PRIVATE, passed: true }, { name: PRIVATE, passed: false, detail: PRIVATE }] }, 'failed', 'failed', [['part_failed', 'Part 2 of 2 failed']]],
    [{ verdict: 'INCONCLUSIVE', passed: false, sections: [{ name: PRIVATE, passed: false }] }, 'part_not_run', 'part_not_run', [['part_not_run', 'Part 1 of 1 was not confirmed']]],
    [{ deployed: false, notes: PRIVATE }, 'failed', 'failed', [['failed', 'The deployment failed']]],
    [{ passed: true, verifySetLeftOpen: [{ id: 'x', reason: PRIVATE }] }, 'done', 'done', [['left_open', 'Left open by the integration test']]],
    [{ status: 'NEEDS-DECISION', decision: { question: PRIVATE } }, 'needs_answer', null, []],
  ])('the reply %j is reduced to words', (reply, outcome, step, reasons) => {
    const f = replyFacts(JSON.stringify(reply));
    expect([f.outcome, f.step, f.reasons.map((r) => [r.kind, r.text])]).toEqual([outcome, step, reasons]);
    expect(JSON.stringify(f)).not.toContain(PRIVATE);
  });

  it('a reply that is not JSON is done, and an id in a reply that is no item of the sprint is not passed on', () => {
    expect(replyFacts(`${PRIVATE} text`)).toMatchObject({ outcome: 'done', reasons: [] });
    const r = replies().set('r1', replyFacts(JSON.stringify({ verdict: 'CHANGES_NEEDED', reopenIds: [PRIVATE] })));
    expect(view({ replies: r }).run.activity[3].reasons).toEqual([{ kind: 'sent_back', item: null, text: 'The review asked to reopen this item' }]);
  });

  it('a run with missing or broken parts gives a smaller view, never an error', () => {
    expect(buildSprintView(input({ run: {} }))).toBeNull();
    const run = { status: 'running', startedAt: START, tree: [null, { phases: 'x' }, { phases: [phase('Develop C1 R1', 1, null, [{ type: 'activity', data: null }])] }], extensions: { beads: { sprintTasks: [null, {}, { id: 'a-1', dependencies: 'x', metadata: 3 }] }, decisions: 4 } };
    expect(view({ run, row: null }).run.items).toHaveLength(1);
  });
});

describe('cleaning', () => {
  const ctx = prepareClean(['known-secret-value', 'short'], 'jdoe');
  const clean = (s: string) => cleanText(s, ctx, 900);
  it.each([
    ['use known-secret-value now', 'use [redacted] now'],
    ['use ghp_' + 'a'.repeat(36), 'use [redacted]'],
    ['key sk-abcdefghijkl0123', 'key [redacted]'],
    ['see https://user:pw@git.example/x', 'see https://[redacted]@git.example/x'],
    ['password=hunter2 and pwd: "a b"', 'password=[redacted] and pwd: [redacted]'],
    ['mail to a.b+c@example.co.uk', 'mail to [e-mail]'],
    ['in /home/jane/src and C:\\Users\\jane\\src and /Users/jane/x', 'in [home]/src and [home]\\src and [home]/x'],
    ['jdoe wrote it, jdoes did not', '[user] wrote it, jdoes did not'],
    ['on 192.168.1.20 and 10.0.0.7 and 172.20.1.1, not 8.8.8.8 or 1.2.3', 'on [address] and [address] and [address], not 8.8.8.8 or 1.2.3'],
    ['two\nlines\u0000', 'two lines'],
  ])('%s', (from, to) => { expect(clean(from)).toBe(to); });

  it('cuts after cleaning, between two characters', () => {
    expect(cut('ab\u{1F600}', 3)).toBe('ab');
    expect(cleanText(`${'x'.repeat(295)} known-secret-value`, ctx, 300)).toBe(`${'x'.repeat(295)} [red`);
  });

  const engineCut = (question: string): string => leanifyState({ status: 'running', tree: [], extensions: { decisions: { pending: [{ question }] } } }).extensions.decisions.pending[0].question;
  it('a secret that the engine cut is replaced, at every place of the cut', () => {
    const secret = 'Zq8vLmT4xWn2RbYc7KpD9sHf';
    const phrase = 'correct horse battery staple';
    const c = prepareClean([secret, phrase], null);
    for (const [value, before] of [[secret, 'word '], [secret, 'key='], [secret, '('], [phrase, 'say ']] as const) {
      for (let kept = 1; kept <= value.length + 3; kept++) {
        const start = 400 - kept;
        const text = `${'lorem ipsum '.repeat(50).slice(0, start - before.length)}${before}${value} and more text after it`;
        const cutText = engineCut(text);
        expect(cutText).toHaveLength(403);
        const out = cleanText(cutText, c, 900)!;
        // Nothing of it is left, but for a few letters of a secret with spaces.
        const left = value === secret ? `${before}${value.slice(0, Math.min(3, kept))}` : value.slice(0, 6);
        expect([kept, out.includes(left)]).toEqual([kept, false]);
        expect(out.startsWith('lorem ipsum lorem')).toBe(true);
      }
    }
    // A token of a known shape that was cut is not recognised by its shape any more.
    expect(cleanText(engineCut(`${'x '.repeat(195)}ghp_${'a'.repeat(36)}`), c, 900)).not.toContain('ghp_');
  });

  it('a secret cut by anyone else is found from 6 characters on; a short text keeps its last word', () => {
    const c = prepareClean(['Zq8vLmT4xWn2RbYc7KpD9sHf'], null);
    expect(cleanText('use Zq8vLm...', c, 300)).toBe('use [redacted]...');
    expect(cleanText('use Zq8vLmT4xW', c, 300)).toBe('use [redacted]');
    expect(cleanText('use Zq8vL', c, 300)).toBe('use Zq8vL');
    expect(cleanText('Fix the login...', c, 300)).toBe('Fix the login...');
  });

  it('secrets that overlap leave nothing of the longer one', () => {
    const c = prepareClean(['abcdefgh1234', 'gh1234XYZW98', '1234XYZW'], null);
    expect(cleanText('a abcdefgh1234XYZW98 b gh1234XYZW98 c', c, 300)).toBe('a [redacted] b [redacted] c');
  });

  it('a long hostile text is cleaned in little time', () => {
    const t = performance.now();
    for (const s of ['a@'.repeat(50_000), 'a://'.repeat(50_000), '/home/'.repeat(50_000), 'token='.repeat(50_000), 'a.'.repeat(50_000)]) clean(s);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe('ids, hash and size', () => {
  it('the view id: the start in 13 digits and 24 hex of the hash; the same again after a lost state', () => {
    expect(VID).toBe(`${Date.parse(START)}-${createHash('sha256').update(`dev-1|shop-1-abc123|${START}`).digest('hex').slice(0, 24)}`);
    expect(VID).toMatch(/^[0-9]{13}-[0-9a-f]{24}$/);
    expect(viewIdOf('dev-1', 'x', 'not a time')).toBeNull();
  });

  it('the content hash is that of the file without seq and writtenAt', () => {
    const { run } = view();
    const a = packRun(run, 1, at(1))!;
    const b = packRun(run, 9, at(2))!;
    expect(a.contentHash).toBe(b.contentHash);
    const { seq, writtenAt, ...rest } = JSON.parse(gunzipSync(b.gz).toString());
    expect([seq, writtenAt]).toEqual([9, at(2)]);
    expect(createHash('sha256').update(JSON.stringify(rest)).digest('hex')).toBe(a.contentHash);
    expect(a.checksumSha256).toBe(createHash('sha256').update(a.gz).digest('base64'));
  });

  it('too large: the oldest reasons go first and truncated says so; without any reason left it is not sent', () => {
    const { run } = view();
    const noise = (n: number) => createHash('sha512').update(String(n)).digest('base64');
    const big = { ...run, activity: Array.from({ length: 40 }, (_, i) => ({ ...run.activity[3], reasons: [{ kind: 'finding' as const, item: null, text: noise(i).repeat(1) }] })) };
    const p = packRun(big, 1, at(1), 2500)!;
    const got = JSON.parse(gunzipSync(p.gz).toString());
    expect(got.truncated).toBe(true);
    expect(got.activity[0].reasons).toEqual([]);
    expect(got.activity.at(-1).reasons).toHaveLength(1);
    expect(p.gz.length).toBeLessThanOrEqual(2500);
    expect(contentHashOf({ ...got, seq: undefined, writtenAt: undefined })).toBe(p.contentHash);
    expect(packRun(big, 1, at(1), 100)).toBeNull();
  });

  it('phase titles', () => {
    expect(parsePhaseTitle('Develop C2 R3')).toEqual({ kind: 'develop', cycle: 2, round: 3 });
    expect(parsePhaseTitle('Final Review C3')).toEqual({ kind: 'final-review', cycle: 3, round: null });
    expect(parsePhaseTitle('Ensure Sprint Branch')).toEqual({ kind: 'ensure-sprint-branch', cycle: null, round: null });
  });
});

describe('the state that the engine itself serves', () => {
  it('is understood as it is: a finished prompt, a running streak, a failed command', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprint-view-'));
    const workflow = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const server = createDashboardViewer(workflow, { port: 0, runId: 'shop-1-abc123', env: { ...process.env, APRA_FLEET_DATA_DIR: dir }, outDir: dir, name: 'x' });
    try {
      if (!server.listening) await new Promise((done) => server.once('listening', done));
      const { port } = server.address();
      const meta = (id: string, label: string, textN: number) => ({ id, type: 'agent', label, member: 'oak', model: 'standard', startTime: Date.now(), textN });
      workflow.emit('group:start', { title: 'Cycle 1' });
      workflow.emit('phase', 'Plan C1 R1');
      workflow.emit('activity:start', meta('p2', 'plan', 4));
      workflow.emit('activity:end', { ...meta('p2', 'plan', 4), duration: 10, success: true, cost: null, output: REPLIES.p2 + ' '.repeat(300) });
      workflow.emit('phase', 'Develop C1 R1');
      workflow.emit('activity:start', meta('d1', 'Streak [shop-b1, shop-b2]', 5));
      workflow.emit('state', { namespace: 'beads', data: sampleRun().extensions.beads });
      const base = `http://127.0.0.1:${port}`;
      const run = resolveChildState(await (await fetch(`${base}/state`)).json());
      const reply = await (await fetch(`${base}/activities/p2/output`)).json() as { output: string };
      const v = view({ run, replies: new Map([['p2', replyFacts(reply.output)]]) });
      expect(v.row).toMatchObject({ state: 'running', cost: { usd: null, unknownPrompts: 1 }, now: { step: 'develop', streak: { name: 'basket', member: 'oak', items: 2 } } });
      expect(v.run.steps.map((s) => [s.kind, s.result])).toEqual([['plan', 'approved'], ['develop', null]]);
      expect(v.run.activity.map((a) => [a.role, a.outcome])).toEqual([['plan-reviewer', 'approved'], ['doer', null]]);
      // The prompt numbers (Sprint texts) come through the stored and the lean state.
      expect(v.run.activity.map((a) => a.prompts)).toEqual([[4], [5]]);
      expect(v.run.items.find((i) => i.id === 'shop-b1')?.state).toBe('given_out');
      expect(JSON.stringify(v)).not.toContain(PRIVATE);
    } finally {
      // Its debounced state write (300 ms) goes to the temp folder first.
      await new Promise((done) => setTimeout(done, 600));
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

