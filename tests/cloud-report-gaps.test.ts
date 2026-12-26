/**
 * What a joined computer reports: every verdict word of the engine, the busy
 * or idle of its members in the heartbeat, a publish step without a pull
 * request, and the final review in the run file (the one reply whose texts
 * leave the device).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, vi } from 'vitest';
import {
  buildSprintView, cleanText, packRun, prepareClean, replyFacts, replyWord, PR_SKIPPED_OTHER, PR_SKIPPED_SENTENCES, type SprintInput,
} from '../src/services/cloud-sprint-view.js';
import { collectMemberStatus, type MemberStatusDeps } from '../src/services/cloud-member-status.js';
import { markBusy, noteDetachedTask, ownWork } from '../src/services/member-busy.js';
import { inFlightAgents } from '../src/services/in-flight-agents.js';
import { realHeartbeatDeps, startDeviceHeartbeat, type HeartbeatDeps } from '../src/services/cloud-device.js';
// @ts-expect-error -- the engine's contracts are plain .mjs
import { SCHEMAS, FALLBACK_SCHEMAS } from '../packages/apra-fleet-se/fleet-sprint/contracts.mjs';
import { agent, at, listRow, phase, PRIVATE, REPLIES, sampleRun, START } from './helpers/sprint-run.js';

type Obj = Record<string, any>;
const STEPS = ['plan', 'review', 'final-review', 'integ-test', 'regression-test', 'deploy', 'harvest', 'develop'];

describe('every verdict and status word of the engine', () => {
  const words = [...new Set([...Object.values(SCHEMAS as Obj), ...Object.values(FALLBACK_SCHEMAS as Obj)].flatMap((s: Obj) =>
    ['verdict', 'status'].flatMap((k) => (s.properties?.[k]?.enum ?? []) as string[])))];

  it('has a meaning here: a new word fails this test until it is mapped', () => {
    expect(words).toEqual(expect.arrayContaining(['APPROVED', 'PASS', 'FAIL', 'INCONCLUSIVE', 'FAILED', 'OK', 'VERIFY', 'green']));
    for (const w of words) for (const step of STEPS) expect(replyWord(w, step), `${w} in ${step}`).not.toBeNull();
    expect(replyWord('SOMETHING_NEW', 'review')).toBeNull();
  });

  it.each<[Obj, string, string, string | null]>([
    [{ verdict: 'PASS' }, 'final-review', 'approved', 'approved'],
    [{ verdict: 'FAIL' }, 'final-review', 'failed', 'failed'],
    [{ verdict: 'PASS', passed: true }, 'regression-test', 'done', 'done'],
    [{ verdict: 'FAIL', passed: false }, 'regression-test', 'failed', 'failed'],
    [{ verdict: 'PASS', passed: false }, 'regression-test', 'failed', 'failed'],
    [{ verdict: 'INCONCLUSIVE', passed: false }, 'regression-test', 'part_not_run', 'part_not_run'],
    [{ status: 'FAILED' }, 'harvest', 'failed', 'failed'],
    [{ status: 'OK' }, 'harvest', 'done', null],
    [{ status: 'OK' }, 'plan', 'done', null],
  ])('%j in %s is %s', (reply, step, outcome, result) => {
    expect(replyFacts(JSON.stringify(reply), step)).toMatchObject({ outcome, step: result });
  });

  it('the final review names the items it reopens in {id, reason} rows', () => {
    const f = replyFacts(JSON.stringify({ verdict: 'FAIL', notes: 'n', reopenIds: [{ id: 'shop-a2', reason: PRIVATE }] }), 'final-review');
    expect(f.sentBack).toEqual(['shop-a2']);
    expect(f.reasons).toEqual([{ kind: 'sent_back', item: 'shop-a2', text: 'The review asked to reopen this item' }]);
  });

  it('only the final review keeps any text of a reply', () => {
    const reply = JSON.stringify({ verdict: 'FAIL', notes: PRIVATE, reopenIds: [] });
    for (const step of STEPS) {
      expect(JSON.stringify(replyFacts(reply, step)).includes(PRIVATE), step).toBe(step === 'final-review');
    }
    expect(JSON.stringify(replyFacts(reply))).not.toContain(PRIVATE);
  });
});

// ------------------------------------------------------------ the run file

const SECRET = 'known-secret-value';
const REVIEW = {
  verdict: 'PASS',
  notes: 'Line one.\nLine two with\u0007 a bell.\r\nPath C:\\Users\\jdoe\\work\\shop\\a.ts and D:\\src dir\\x\\b.ts and /opt/build/shop/c.ts; key known-secret-value; see src/api/x.ts and /api/x',
  reopenIds: [{ id: 'shop-a2', reason: `Not done: ${SECRET}\nat /home/jdoe/shop` }, { id: 'nobody-1', reason: 'gone' }],
  newTasks: [{ title: `Fix ${SECRET}`, description: PRIVATE, priority: 'P1' }, { title: 'Second', description: PRIVATE, priority: '2' }, { title: 'Third', description: PRIVATE, priority: 'high' }],
  merge_assessment: { value: 'v', risk: 'r ' + SECRET, default_path_changes: 'none', blast_radius: 'b', upgrade_impact: 'none', proof: 'p', recommendation: 'merge', reason: 'why', extra: PRIVATE },
  kb_captures: [{ title: PRIVATE }],
};

function finalRun(record: Obj | null, over: Obj = {}): Obj {
  const run = sampleRun();
  run.tree[0].phases.at(-1).phaseEndedAt = at(20);
  run.tree[0].phases.push(phase('Final Review C1', 20, 25, [agent('f1', 20, { label: 'Final Review', member: 'elm' })]));
  if (record) run.extensions.finalReview = record;
  Object.assign(run, over);
  return run;
}
const replies = (review: Obj | string | null) => {
  const m = new Map(Object.entries(REPLIES).map(([k, v]) => [k, replyFacts(v, 'review')]));
  if (review) m.set('f1', replyFacts(typeof review === 'string' ? review : JSON.stringify(review), 'final-review'));
  return m;
};
const input = (run: Obj, review: Obj | null = REVIEW, over: Partial<SprintInput> = {}): SprintInput => ({
  sprintId: 'shop-1-abc123', viewId: 'v', row: listRow(), run, ended: null, unresponsive: false, replies: replies(review), clean: prepareClean([SECRET], 'jdoe'), ...over,
});
const view = (run: Obj, review: Obj | null = REVIEW) => buildSprintView(input(run, review))!;
const record = (over: Obj = {}) => ({ verdict: 'PASS', at: at(25), ...over });

describe('finalReview', () => {
  it('the reviewer passed and the engine kept it: cleaned texts, line breaks kept, the eight names', () => {
    const v = view(finalRun(record()));
    expect(v.run.finalReview).toEqual({
      result: 'approved', at: at(21),
      notes: 'Line one.\nLine two with  a bell.\nPath [path] and [path] and [path]; key [redacted]; see src/api/x.ts and /api/x',
      reopened: [{ item: 'shop-a2', reason: 'Not done: [redacted] at [path]' }, { item: null, reason: 'gone' }],
      newItems: [{ title: 'Fix [redacted]', priority: 1 }, { title: 'Second', priority: 2 }, { title: 'Third', priority: null }],
      mergeAssessment: { value: 'v', risk: 'r [redacted]', defaultPathChanges: 'none', blastRadius: 'b', upgradeImpact: 'none', proof: 'p', recommendation: 'merge', reason: 'why' },
    });
    const sent = JSON.stringify(v);
    for (const gone of [SECRET, PRIVATE, 'jdoe', 'shop\\\\a.ts', '/opt/', 'kb_', 'description']) expect(sent, gone).not.toContain(gone);
    // Never in the state row.
    expect(JSON.stringify(v.row)).not.toContain('Line one');
    expect(v.run.items.find((i) => i.id === 'shop-a2')!.marks).toContain('sent_back');
    expect(v.run.steps.at(-1)).toMatchObject({ kind: 'final-review', result: 'approved' });
  });

  it.each([
    ['deploy', 'last deployment did not succeed'], ['open-work', 'still open'], ['verify-block', 'could not run'], ['carry-over', 'carried over'],
    ['verify-carry-over', 'waiting for verification'], ['red-build', 'failing build'], ['a-newer-gate', 'although the final review passed it'],
  ])('the engine forced FAIL (%s): failed, the notes stay, one fixed sentence', (forcedBy, words) => {
    const v = view(finalRun(record({ verdict: 'FAIL', forcedBy })));
    expect(v.run.finalReview).toMatchObject({ result: 'failed', forced: expect.stringContaining(words), mergeAssessment: { value: 'v', reason: 'why' } });
    expect(v.run.finalReview!.mergeAssessment).not.toHaveProperty('recommendation');
    expect(v.run.finalReview!.notes).toContain('Line one.');
    expect(v.run.finalReview).not.toHaveProperty('made');
    expect(v.run.steps.at(-1)!.result).toBe('failed');
    expect(v.run.activity.at(-1)!.outcome).toBe('failed');
    expect(v.run.items.find((i) => i.id === 'shop-a2')!.marks).toContain('sent_back');
  });

  it.each([['merge', undefined], ['merge_after_proof', 'merge_after_proof'], ['do_not_merge', 'do_not_merge']])(
    'the reviewer said FAIL and recommended %s: sent as %s, never rewritten', (said, sent) => {
      const v = view(finalRun(record({ verdict: 'FAIL' })), { verdict: 'FAIL', notes: 'n', merge_assessment: { value: 'v', recommendation: said } });
      expect(v.run.finalReview!.result).toBe('failed');
      expect(v.run.finalReview!.mergeAssessment).toEqual({ value: 'v', ...(sent ? { recommendation: sent } : {}) });
    });

  it('no answer of a reviewer: made by the engine, no notes', () => {
    const v = view(finalRun(record({ verdict: 'FAIL', made: 'engine' })), null);
    expect(v.run.finalReview).toEqual({ result: 'failed', at: at(25), notes: null, reopened: [], newItems: [], made: 'engine' });
    expect(v.run.steps.at(-1)!.result).toBe('failed');
  });

  it('nothing while the engine has not said what it made of it, or the answer is not read', () => {
    expect(view(finalRun(null)).run.finalReview).toBeUndefined();
    expect(view(finalRun(record()), null).run.finalReview).toBeUndefined();
    // An engine that records nothing: the ended run's verdict counts.
    const ended = view(finalRun(null, { status: 'failed', endedAt: at(30), result: { verdict: 'FAIL' } }));
    expect(ended.run.finalReview).toMatchObject({ result: 'failed', forced: 'The engine marked the sprint failed although the final review passed it' });
  });

  it.each<[string, Obj]>([
    ['aborted before the gates', { status: 'failed', endedAt: at(30), result: { verdict: 'ABORTED' }, extensions: { terminal: { verdict: 'ABORTED' } } }],
    ['stopped without a verdict', { status: 'cancelled', endedAt: at(30) }],
  ])('%s after a PASS of the reviewer: result null, the notes kept, a fixed sentence', (_n, over) => {
    const run = finalRun(null);
    Object.assign(run, over, { extensions: { ...run.extensions, ...over.extensions } });
    const v = view(run).run;
    expect(v.finalReview).toMatchObject({ result: null, forced: 'The sprint ended before the result of the final review was decided', mergeAssessment: { value: 'v' } });
    expect(v.finalReview!.notes).toContain('Line one.');
    expect(v.finalReview!.mergeAssessment).not.toHaveProperty('recommendation');
    expect(v.steps.at(-1)!.result).toBeNull();
    expect(v.activity.at(-1)!.outcome).toBeNull();
  });

  it('a run that goes on with no verdict of the engine sends no final review and no result', () => {
    const v = view(finalRun(null)).run;
    expect([v.finalReview, v.steps.at(-1)!.result, v.activity.at(-1)!.outcome]).toEqual([undefined, null, null]);
  });

  it.each<[string, string, string]>([
    ['stored with CRLF, quoted with LF', 'first-line-of-key\r\nsecond-line-of-key', 'first-line-of-key\nsecond-line-of-key'],
    ['stored with LF, quoted with CRLF', 'first-line-of-key\nsecond-line-of-key', 'first-line-of-key\r\nsecond-line-of-key'],
    ['stored with a line break at the end', 'known-token-value-1\n', 'known-token-value-1'],
    ['of one line, broken over lines', 'known-token-value-1', 'known-tok\nen-va\r\nlue-1'],
  ])('a known secret %s does not leave, in the notes and in a one-line text', (_n, stored, quoted) => {
    const clean = prepareClean([stored], null);
    for (const lines of [true, false]) {
      expect(cleanText(`before ${quoted} after`, clean, 500, { lines, paths: true }), `lines ${lines}`).toBe('before [redacted] after');
    }
  });

  it('the newest final review counts', () => {
    const run = finalRun(record({ verdict: 'FAIL' }));
    run.tree[0].phases.push(phase('Final Review C2', 30, 35, [agent('f2', 30, { label: 'Final Review' })]));
    const m = replies(REVIEW);
    m.set('f2', replyFacts(JSON.stringify({ verdict: 'FAIL', notes: 'second' }), 'final-review'));
    expect(buildSprintView(input(run, REVIEW, { replies: m }))!.run.finalReview).toMatchObject({ result: 'failed', notes: 'second', reopened: [] });
  });

  it('no other step sends text, whatever its reply holds', () => {
    const talk = JSON.stringify({ verdict: 'PASS', notes: PRIVATE, newTasks: [{ title: PRIVATE, priority: 'P1' }], merge_assessment: { value: PRIVATE } });
    const m = new Map(['p1', 'p2', 'd1b', 'r1'].map((id) => [id, replyFacts(talk, 'review')]));
    const v = buildSprintView(input(finalRun(record()), null, { replies: m }))!;
    expect(JSON.stringify(v)).not.toContain(PRIVATE);
    expect(v.run.finalReview).toBeUndefined();
  });

  it('limits: notes 8000, other texts 500, 50 entries, and truncated says so inside it', () => {
    const big = {
      verdict: 'PASS', notes: 'word '.repeat(3000),
      reopenIds: Array.from({ length: 60 }, (_, i) => ({ id: `x-${i}`, reason: 'r'.repeat(900) })),
      newTasks: [{ title: 't'.repeat(900), priority: 0 }],
    };
    const v = view(finalRun(record()), big).run;
    expect(v.finalReview!.notes).toHaveLength(8000);
    expect(v.finalReview!.reopened).toHaveLength(50);
    expect(v.finalReview!.reopened[0].reason).toHaveLength(500);
    expect(v.finalReview!.newItems[0]).toEqual({ title: 't'.repeat(500), priority: 0 });
    expect(v.finalReview!.truncated).toBe(true);
    expect(v.truncated).toBe(false);
  });

  it('a secret across the 8000 limit, or across the scanned limit, leaves no part of itself', () => {
    for (const before of [8000 - 7, 20_000 - 3]) {
      const notes = `${'a '.repeat(before).slice(0, before)}${SECRET} end`;
      const v = view(finalRun(record()), { verdict: 'PASS', notes }).run.finalReview!;
      expect(v.notes).not.toContain('known-');
      expect(v.truncated).toBe(true);
    }
    // A long text whose redactions make it shorter still has nothing of a later secret.
    const notes = `${`${SECRET} `.repeat(1100)}${SECRET}`;
    expect(view(finalRun(record()), { verdict: 'PASS', notes }).run.finalReview!.notes).not.toContain('known');
  });

  it('paths are only replaced where asked for: other texts are unchanged', () => {
    const ctx = prepareClean([], null);
    expect(cleanText('see /opt/x/y', ctx, 100)).toBe('see /opt/x/y');
    expect(cleanText('see /opt/x/y', ctx, 100, { paths: true })).toBe('see [path]');
    expect(cleanText('a\nb', ctx, 100)).toBe('a b');
    expect(cleanText('a\nb', ctx, 100, { lines: true })).toBe('a\nb');
    for (const p of ['\\\\nas\\share\\a b\\c.txt', '~/.ssh/id_x', '"C:/Program Files/app/bin"', 'file /var/log/x.log']) {
      expect(cleanText(p, ctx, 200, { paths: true }), p).toMatch(/\[path\]/);
      expect(cleanText(p, ctx, 200, { paths: true }), p).not.toMatch(/nas|ssh|Program|log\/x/);
    }
    expect(cleanText('https://host.example/opt/x and packages/a/data/b', ctx, 200, { paths: true })).toBe('https://host.example/opt/x and packages/a/data/b');
  });

  it.each([
    'file:///opt/build/x.mjs', 'file:///app/dist/x.js', 'file:///srv2/x', '/app/build/x', '/__w/repo/build', '/nix/store/x', '/code/x', '/projects/x',
    'C:\\Users\\Jane Doe', '\\\\nas\\share\\Team Notes', 'D:\\work\\My Old Files 2',
  ])('a file URL, a container root and a last name with a space go whole: %s', (p) => {
    expect(cleanText(`at ${p}, then`, prepareClean([], null), 200, { paths: true })).toBe('at [path], then');
  });

  it('words after a file name are not taken for the path', () => {
    expect(cleanText('C:\\work\\a.ts Failed here', prepareClean([], null), 200, { paths: true })).toBe('[path] Failed here');
  });

  it.each(['/c/work/repo/x', '/d/w/x', '/mnt/c/work/x', '/root/w', 'file:///C:/work/x', '/runner/_work/x', '$HOME/work/x', '%USERPROFILE%\\work\\x', '${HOME}/work'])('a local path is hidden: %s', (p) => {
    const out = cleanText(`at ${p} now`, prepareClean([], null), 200, { paths: true });
    expect(out).toMatch(/\[(path|home)\]/);
    expect(out).not.toMatch(/work|repo/);
  });

  it('over the size limit: the reasons go first and finalReview last', () => {
    const noise = Array.from({ length: 120 }, (_, i) => Buffer.from(`${i * 7919}-${Math.sin(i)}`).toString('base64')).join(' ');
    const { run } = view(finalRun(record()), { verdict: 'PASS', notes: noise });
    const open = (gz: Buffer) => JSON.parse(gunzipSync(gz).toString());
    const full = packRun(run, 1, at(1))!;
    const without = packRun({ ...run, activity: run.activity.map((a) => ({ ...a, reasons: [] })) }, 1, at(1))!;
    const kept = open(packRun(run, 1, at(1), full.gz.length - 1)!.gz);
    expect(kept.finalReview).toBeDefined();
    expect(kept.truncated).toBe(true);
    const dropped = open(packRun(run, 1, at(1), without.gz.length - 1000)!.gz);
    expect(dropped.finalReview).toBeUndefined();
    expect(dropped.truncated).toBe(true);
    const bare = { ...run, truncated: false, activity: run.activity.map((a) => ({ ...a, reasons: [] })) };
    expect(open(packRun(bare, 1, at(1), packRun(bare, 1, at(1))!.gz.length - 1)!.gz).truncated).toBe(true);
    expect(dropped.activity.every((a: Obj) => a.reasons.length === 0)).toBe(true);
    expect(packRun(run, 1, at(1), 100)).toBeNull();
  });
});

describe('a publish step without a pull request', () => {
  const published = (ext: Obj | null, result: Obj | null) => {
    const run = finalRun(record());
    run.tree[0].phases.push(phase('Publish PR C1', 26, 28, []));
    if (ext) run.extensions.publishPr = ext;
    if (result) Object.assign(run, { status: 'success', endedAt: at(30), result });
    const v = view(run).run;
    const step = v.steps.at(-1)!;
    const rows = v.problems.filter((p) => p.step === step.id);
    // Not a failed command: the console tells the two apart by the kind.
    for (const row of rows) expect(row.kind).toBe('pull_request');
    return { result: step.result, problems: rows.map((p) => p.text) };
  };

  it.each<[string, 'part_not_run' | null]>([
    ['host', 'part_not_run'], ['remote', 'part_not_run'], ['push', 'part_not_run'], ['no-service', 'part_not_run'],
    ['no-credential', 'part_not_run'], ['auth', 'part_not_run'], ['response', null], ['create-failed', null],
  ])('%s: %s, with its own fixed sentence', (code, result) => {
    expect(published({ skipped: code }, null)).toEqual({ result, problems: [PR_SKIPPED_SENTENCES[code]] });
  });

  it('every sentence has a code here, and none of the uncertain ones says that nothing was opened', () => {
    expect(Object.keys(PR_SKIPPED_SENTENCES).sort()).toEqual(['auth', 'create-failed', 'host', 'no-credential', 'no-service', 'push', 'remote', 'response']);
    for (const s of [PR_SKIPPED_SENTENCES.response, PR_SKIPPED_SENTENCES['create-failed'], PR_SKIPPED_OTHER]) expect(s).not.toMatch(/no pull request|was not opened/i);
  });

  it('a code of a newer engine, or a run that ended without saying that it published: null', () => {
    expect(published({ skipped: 'something-new' }, null)).toEqual({ result: null, problems: [PR_SKIPPED_OTHER] });
    expect(published(null, { pushed: true, prSkipped: { reason: 'something-new' } })).toEqual({ result: null, problems: [PR_SKIPPED_OTHER] });
    expect(published(null, { verdict: 'ABORTED' })).toEqual({ result: null, problems: [] });
  });

  it('read from the result when nothing else was recorded; a code of a newer engine gets the general sentence', () => {
    expect(published(null, { pushed: false })).toEqual({ result: 'part_not_run', problems: [PR_SKIPPED_SENTENCES.push] });
    expect(published(null, { pushed: true, prSkipped: { reason: 'auth-failure', message: PRIVATE } }).problems).toEqual([PR_SKIPPED_SENTENCES.auth]);
    expect(published(null, { pushed: true, prSkipped: { reason: 'pr-response-unmapped', message: PRIVATE } }).problems).toEqual([PR_SKIPPED_SENTENCES.response]);
    expect(published({ skipped: PRIVATE }, null).problems).toEqual([PR_SKIPPED_OTHER]);
    expect(published(null, { pushed: true, prSkipped: { reason: 'pr-response-unmapped' } }).result).toBeNull();
  });

  it('a pull request without a link in the result is done', () => {
    expect(published(null, { pushed: true, verdict: 'PASS' })).toEqual({ result: 'done', problems: [] });
  });
});

// ------------------------------------------------------------ step results

describe('a step has a result only with an answer', () => {
  const ANSWER = ['Plan C2 R1', 'Replan C2', 'Review C2 R1', 'Re-Review C2', 'Final Review C2', 'Integ Test C2', 'Regression Test C2', 'Deploy C2'];
  /** A sprint whose newest phase is `title`, with these prompts and their replies. */
  const step = (title: string, prompts: [string, Obj | string | null][], over: Obj = {}, record: Obj | null = null) => {
    const run = sampleRun();
    run.tree[0].phases.at(-1).phaseEndedAt = at(20);
    const events = prompts.map(([id, out]) => agent(id, 20, { label: title, ...(out === null ? { duration: undefined, success: undefined } : {}) }));
    run.tree[0].phases.push(phase(title, 20, 25, events));
    if (record) run.extensions.finalReview = record;
    Object.assign(run, over);
    const kind = title.startsWith('Final') ? 'final-review' : 'review';
    const m = new Map(prompts.filter(([, out]) => out !== null).map(([id, out]) => [id, replyFacts(typeof out === 'string' ? out : JSON.stringify(out), kind)]));
    return buildSprintView(input(run, null, { replies: m }))!.run.steps.at(-1)!.result;
  };
  // A stop records no verdict of its own: the run is cancelled and has no result.
  const stopped = { status: 'cancelled', endedAt: at(30) };

  it.each(ANSWER)('%s: no prompt, an open prompt, a reply that is not read or not JSON: null', (title) => {
    expect(step(title, [])).toBeNull();
    expect(step(title, [['x1', null]])).toBeNull();
    expect(step(title, [['x1', null]], stopped)).toBeNull();
    expect(step(title, [['x1', 'all good, not JSON']])).toBeNull();
    expect(step(title, [['x1', { note: 'no verdict' }]])).toBeNull();
  });

  it('a catch-up review that answered is no answer of the final review, and one still running is no result', () => {
    expect(step('Final Review C2', [['c1', { verdict: 'APPROVED' }]], stopped)).toBeNull();
    expect(step('Final Review C2', [['c1', { verdict: 'APPROVED' }], ['x1', null]])).toBeNull();
    expect(step('Review C1 catch-up', [['c1', null]], stopped)).toBeNull();
    expect(step('Review C2 R1', [['c1', { verdict: 'APPROVED' }], ['c2', null]])).toBeNull();
    expect(step('Review C2 R1', [['c1', { verdict: 'CHANGES_NEEDED' }], ['c2', null]])).toBe('sent_back');
  });

  it.each<[string, Obj, string]>([
    ['Plan C2 R1', { verdict: 'APPROVED' }, 'approved'],
    ['Review C2 R1', { verdict: 'CHANGES_NEEDED' }, 'sent_back'],
    ['Integ Test C2', { passed: true }, 'done'],
    ['Integ Test C2', { passed: false }, 'failed'],
    ['Regression Test C2', { verdict: 'INCONCLUSIVE', passed: false }, 'part_not_run'],
    ['Deploy C2', { deployed: true }, 'done'],
    ['Deploy C2', { deployed: false }, 'failed'],
    ['Harvest C2', { status: 'OK' }, 'done'],
  ])('%s that finished with %j is %s', (title, reply, result) => {
    expect(step(title, [['x1', reply]])).toBe(result);
  });

  it('the final reviewer\'s answer alone is no result, whether the run goes on or ended', () => {
    for (const over of [{}, stopped, { status: 'failed', endedAt: at(30), result: { verdict: 'ABORTED' } }]) {
      expect(step('Final Review C2', [['x1', { verdict: 'PASS', notes: 'n' }]], over)).toBeNull();
      expect(step('Final Review C2', [['x1', { verdict: 'FAIL', notes: 'n' }]], over)).toBeNull();
    }
    expect(step('Final Review C2', [['x1', { verdict: 'PASS' }]], {}, record())).toBe('approved');
  });

  it('the part of a final review before its catch-up review is no step of its own', () => {
    const run = sampleRun();
    run.tree[0].phases.at(-1).phaseEndedAt = at(20);
    run.tree[0].phases.push(phase('Final Review C2', 20, 21, []), phase('Review C2 catch-up', 21, 23, [agent('c1', 21, { label: 'Review' })]), phase('Final Review C2', 23, 25, [agent('x1', 23, { label: 'Final Review' })]));
    const steps = buildSprintView(input(run, null))!.run.steps;
    expect(steps.filter((s) => s.kind === 'final-review').map((s) => s.startedAt)).toEqual([at(23)]);
  });

  it('steps that need no answer are done; the engine\'s recorded verdict counts without one', () => {
    for (const title of ['Develop C2 R1', 'Ensure Sprint Branch', 'Harvest C2', 'Publish PR C2']) expect(step(title, []), title).toBe('done');
    expect(step('Final Review C2', [], stopped, record({ verdict: 'FAIL', made: 'engine' }))).toBe('failed');
  });
});

// ------------------------------------------------------------ memberStatus

describe('memberStatus', () => {
  const link = (cloudId: string, deviceId = 'dev-1') => ({ id: cloudId, deviceId });
  const deps = (over: Partial<MemberStatusDeps> = {}): MemberStatusDeps => ({
    listAgents: () => [
      { id: 'l1', cloudMember: link('c-busy') }, { id: 'l2', cloudMember: link('c-idle') }, { id: 'l3', cloudMember: link('c-stalled') },
      { id: 'l4', cloudMember: link('c-off') }, { id: 'l5', cloudMember: link('c-prompt') }, { id: 'l6', cloudMember: link('c-other-device', 'dev-2') },
      { id: 'l7' }, { id: 'l8', cloudMember: link('c-twice') }, { id: 'l9', cloudMember: link('c-twice') }, { id: 'l10', cloudMember: link('c-new') },
    ],
    statuses: () => ({ l1: 'busy(02:14)', l2: 'idle', l3: 'unknown', l4: 'offline', l5: 'idle', l7: 'busy' }),
    inFlight: new Set(['l5']),
    work: () => 'idle',
    ...over,
  });

  it('is keyed by the cloud id of the members of this device', () => {
    expect(collectMemberStatus('dev-1', deps())).toEqual({ 'c-busy': 'busy', 'c-idle': 'idle', 'c-stalled': 'unknown', 'c-off': 'unknown', 'c-prompt': 'busy', 'c-new': 'unknown' });
  });

  it('idle is never a guess: only work that this server saw end, with nothing running', () => {
    const say = (id: string) => collectMemberStatus('dev-1', { listAgents: () => [{ id, cloudMember: link('c') }], statuses: () => ({ [id]: 'idle' }), inFlight: inFlightAgents, work: ownWork }).c;
    // Written idle at a start, or by a status check: nothing was seen to end.
    expect(say('w-new')).toBe('unknown');
    const first = markBusy('w-two');
    const second = markBusy('w-two');
    // The first to end, or a status check, writes idle while the other still runs.
    first();
    first();
    expect(say('w-two')).toBe('busy');
    second();
    expect(say('w-two')).toBe('idle');
    inFlightAgents.add('w-prompt');
    expect(say('w-prompt')).toBe('busy');
    inFlightAgents.delete('w-prompt');
    // A prompt alone is not counted as seen work.
    expect(say('w-prompt')).toBe('unknown');
    noteDetachedTask('w-two');
    expect(say('w-two')).toBe('unknown');
    markBusy('w-two')();
    expect(say('w-two')).toBe('unknown');
  });

  it('says unknown when the state can not be read, and names at most 500', () => {
    expect(collectMemberStatus('dev-1', deps({ statuses: () => null }))).toMatchObject({ 'c-idle': 'unknown', 'c-prompt': 'busy' });
    const many = Array.from({ length: 600 }, (_, i) => ({ id: `l${i}`, cloudMember: link(`c${i}`) }));
    expect(Object.keys(collectMemberStatus('dev-1', deps({ listAgents: () => many })))).toHaveLength(500);
  });

  const CREDS = { server: 'https://cloud.test', workspaceId: 'ws', deviceId: 'dev-1', installId: 'i', credential: 'c' };
  const beat = async (over: Partial<HeartbeatDeps>) => {
    const bodies: Obj[] = [];
    const statuses = [400, 200];
    const hb = startDeviceHeartbeat({
      fetch: (async (_u: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return new Response('{}', { status: over.now ? statuses.shift() ?? 200 : 200 }); }) as typeof fetch,
      readCredentials: () => CREDS,
      collectFacts: () => ({ hostname: 'h', osUser: 'u', os: 'linux', osVersion: '1', arch: 'x64', homeDir: '/h', agentVersion: 'v1', llmProviders: [] }),
      log: () => {}, setInterval: () => ({}), clearInterval: () => {}, ...over,
    });
    await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(over.now ? 1 : 0));
    // The first beat is over before the next one is asked for.
    await new Promise((r) => setTimeout(r, 20));
    await hb.beat();
    hb.stop();
    return bodies;
  };

  it('is in every beat, also when nothing changed and when empty', async () => {
    const bodies = await beat({ collectMemberStatus: () => ({ 'c-1': 'idle' }) });
    expect(bodies.map((b) => b.memberStatus)).toEqual([{ 'c-1': 'idle' }, { 'c-1': 'idle' }]);
    expect((await beat({ collectMemberStatus: () => ({}) }))[0].memberStatus).toEqual({});
  });

  it('a collector that throws costs only this field; the basic body of an older cloud has none', async () => {
    expect((await beat({ collectMemberStatus: () => { throw new Error('x'); } }))[0]).not.toHaveProperty('memberStatus');
    const bodies = await beat({ collectMemberStatus: () => ({ 'c-1': 'busy' }), now: () => 1000 });
    expect(bodies[0]).toHaveProperty('memberStatus');
    expect(bodies[1]).not.toHaveProperty('memberStatus');
  });

  it('a computer that never joined: nothing is collected, sent or written', async () => {
    const collect = vi.fn(() => ({}));
    const send = vi.fn();
    const dir = process.env.APRA_FLEET_DATA_DIR!;
    const listing = () => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
    const before = listing();
    expect(typeof realHeartbeatDeps(() => {}).collectMemberStatus).toBe('function');
    const hb = startDeviceHeartbeat({ ...realHeartbeatDeps(() => {}), readCredentials: () => null, collectMemberStatus: collect, fetch: send as unknown as typeof fetch, setInterval: () => ({}), clearInterval: () => {} });
    await hb.beat();
    hb.stop();
    expect(collect).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(listing()).toEqual(before);
  });

  it('through the real files: registry, statusline state, a dead owner, then a state that can not be read', async () => {
    const dir = process.env.APRA_FLEET_DATA_DIR!;
    const registry = path.join(dir, 'registry.json');
    const state = path.join(dir, 'statusline-state.json');
    const owners = path.join(dir, 'statusline-owners.json');
    fs.mkdirSync(dir, { recursive: true });
    const member = (id: string) => ({ id, friendlyName: `name-${id}`, icon: 'x', cloudMember: link(`c-${id}`) });
    fs.writeFileSync(registry, JSON.stringify({ version: '1.0', agents: ['a', 'b', 'c'].map(member) }));
    // Idle is said only of a member whose work this server saw end.
    markBusy('b')();
    fs.writeFileSync(state, JSON.stringify({ a: 'busy', b: 'idle', c: 'busy' }));
    fs.writeFileSync(owners, JSON.stringify({ a: process.pid, c: 2 ** 30 }));
    const bodies: Obj[] = [];
    const send = async () => {
      const hb = startDeviceHeartbeat({
        ...realHeartbeatDeps(() => {}), readCredentials: () => CREDS, setInterval: () => ({}), clearInterval: () => {},
        fetch: (async (_u: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return new Response('{}'); }) as typeof fetch,
      });
      await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(0));
      hb.stop();
      return bodies.splice(0)[0].memberStatus;
    };
    try {
      expect(await send()).toEqual({ 'c-a': 'busy', 'c-b': 'idle', 'c-c': 'unknown' });
      fs.writeFileSync(state, '{ not json');
      expect(await send()).toEqual({ 'c-a': 'unknown', 'c-b': 'unknown', 'c-c': 'unknown' });
    } finally {
      for (const f of [registry, state, owners]) fs.rmSync(f, { force: true });
    }
  });

  it('reading the members and their status creates no file', () => {
    const dir = process.env.APRA_FLEET_DATA_DIR!;
    const listing = () => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
    const before = listing();
    collectMemberStatus('dev-1');
    expect(listing()).toEqual(before);
  });
});
