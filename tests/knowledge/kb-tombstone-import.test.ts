import { describe, it, expect, beforeEach, afterEach, afterAll, vi, inject } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import { kbBibleCommit } from '../../src/tools/kb-bible-commit.js';
import { kbDemote } from '../../src/tools/kb-demote.js';
import { kbImport } from '../../src/tools/kb-import.js';
import { kbExport } from '../../src/tools/kb-export.js';
import { kbSessionPrime } from '../../src/tools/kb-session-prime.js';
import {
  getMemberBibleView,
  memberBibleViewLoadCount,
  memberBiblePath,
  resetMemberBibleViews,
} from '../../src/services/knowledge/member-bible-view.js';
import * as kbProvidersModule from '../../src/services/knowledge/kb-providers.js';
import type { KBEntryInput, KBEntry } from '../../src/services/knowledge/types.js';
import { commitWorkTree } from '../helpers/commit-work-tree.js';
import { releaseFileDataDir, fileDataDirViolations } from '../helpers/file-kb-data-dir.js';
import { FLEET_DIR as ISOLATED_FLEET_DIR } from '../../src/paths.js';
import { KB_CONFIG_PATH as ISOLATED_KB_CONFIG_PATH } from '../../src/services/knowledge/kb-config.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// This file's OWN fleet data dir, claimed before any src module loads
// (src/paths.ts fixes FLEET_DIR at import). tests/setup.ts already gives each
// file its own data dir; this claim keeps that explicit, and checked, for the
// KB config file in it (<data dir>/knowledge/config.json), which the code under test reads:
// http provider selection, and kb_export's auto-commit mode. Under parallel
// files another suite's http config was read here mid-test
// (E-KB-HTTP-PROJECT-MISMATCH naming the other suite's kb-server project).
const fileDataDir = await vi.hoisted(async () =>
  (await import('../helpers/file-kb-data-dir.js')).claimFileDataDir('kb-tombstone-import'));
afterAll(() => releaseFileDataDir(fileDataDir), GIT_HEAVY_TIMEOUT_MS);

// ISOLATION GUARD: fails if this suite reads the run-shared data dir again --
// the hoisted claim removed, moved below the imports (FLEET_DIR is then fixed
// to the shared dir), or the dir not unique to this file.
describe('isolation guard', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('this suite reads its own fleet data dir and KB config file, not the run-shared ones', () => {
    expect(fileDataDirViolations({
      label: 'kb-tombstone-import', claimed: fileDataDir, fleetDir: ISOLATED_FLEET_DIR,
      kbConfigPath: ISOLATED_KB_CONFIG_PATH, runSharedDir: inject('APRA_FLEET_TEST_DATA_DIR'),
    })).toEqual([]);
  });
});

// Does a demotion actually CROSS CLONES? kb_demote lowers trust here;
// kb_bible_commit records the tombstone; this file proves the other side --
// that another clone importing that bible applies the demotion, that the
// member bible view and the cold seed stop surfacing the entry, and above all
// that NOTHING ELSE is demoted along the way.
//
// Real everything: TWO SqliteProviders over TWO real temp git checkouts, the
// real kb_demote / kb_bible_commit / kb_import / kb_session_prime handlers, and
// the real bible FILE kb_bible_commit wrote. The only vi.spyOn is
// getKbProviders, the seam that points the handlers at this test's providers
// instead of the host's KB -- the same seam
// tests/knowledge/kb-bible-tombstones.test.ts uses. Nothing under test is
// mocked.
//
// THE BINDING RULE OF THIS EPIC, and the reason scenario 1 asserts two halves:
// absence from the bible is NEVER evidence of demotion. A clone legitimately
// holds CONFIRMED rows that were never exported (local-only promotions,
// basis_mismatch refusals). Entry X exists only to be the row that must come
// through an import BYTE-UNCHANGED.
//
// FALSIFICATION (verified by actually making each edit and re-running):
//   - make importBibleEntries demote local CONFIRMED rows merely MISSING from
//     the bible -> scenario 1's X assertions fail (X comes back INFERRED with a
//     demotion note).
//   - drop the `if (!row) return false` guard in applyBibleDemotion so a
//     tombstone upserts -> scenario 3 fails (the ghost id gains a row).
//   - replace isStrictlyBefore with `true` in applyBibleDemotion -> scenario 2
//     fails (the re-promoted row is demoted anyway).
//   - drop the excludeTombstonedEntries call in importBibleEntries -> scenario
//     3b fails (a bible carrying both an entry and a tombstone for one id
//     imports it as a fresh CONFIRMED row, resurrecting what was withdrawn).
//   - drop the excludeTombstonedEntries call in member-bible-view's buildView
//     -> the HAND-EDITED-FILE member-view test fails (the view lists gone-1).
//     Note which test that is, and which it is NOT: after a normal
//     kb_bible_commit the bible carries no entry for the demoted id at all, so
//     the first member-view test below cannot guard the exclusion -- what it
//     guards is that the rewritten file is re-read instead of the cached slot.
//     The hand-edited case is the only one where the exclusion is observable.
//   - replace the cold seed's live-CONFIRMED predicate with `true` -> cold-seed
//     cases 1-4 (and the all-cases read) fail at once.
//   - drop the cold seed's tombstone filter -> cold-seed case 5 fails.
//
// All temp state lives under one root removed in afterEach; nothing is written
// outside it.
//
// ASCII only.

// baseCommit is HEAD: kb_bible_commit tombstones a demoted id only when the
// bible at baseCommit carries it (and writes no new demoted tombstone when
// baseCommit does not resolve). In these single-branch scenarios the committed
// bible at HEAD is the base each call builds on.
const BASE = { baseBranch: 'main', baseCommit: 'HEAD' };
const DEMOTE_REASON = 'the cited behaviour did not hold on the case checked this round';
// kb_demote requires evidence (Rulebook P-1, 2026-10-13); README.md is the seed file every clone holds.
const DEMOTE_EVIDENCE = ['README.md'];
// The note applyBibleDemotion appends. Pinned as a literal (not imported from
// the provider) so a silent change to the recorded reason has to be made twice.
const BIBLE_NOTE = (author: string) => '\n[Demoted: demoted in the project bible -- ' + author + ']';

interface Tombstone { id: string; at: string; reason: string }
interface BibleFile {
  version?: number;
  provenance?: { commit: string | null; branch: string | null; entry_count: number };
  entries: { id: string; updated_at: string }[];
  demotions?: Tombstone[];
}

let root: string;
let cloneA: string;
let cloneB: string;
let providerA: SqliteProvider;
let providerB: SqliteProvider;

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A real bare-origin + clone pair, so kb_bible_commit can actually commit. */
function makeCheckout(name: string): string {
  const origin = path.join(root, name + '.git');
  const clone = path.join(root, name);
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '--quiet', origin, clone], { stdio: ['ignore', 'pipe', 'pipe'] });
  git(clone, ['config', 'user.name', 'test']);
  git(clone, ['config', 'user.email', 'test@example.invalid']);
  git(clone, ['config', 'commit.gpgsign', 'false']);
  git(clone, ['checkout', '--quiet', '-B', 'main']);
  fs.writeFileSync(path.join(clone, 'README.md'), 'seed\n');
  git(clone, ['add', '-A']);
  git(clone, ['commit', '--quiet', '-m', 'seed']);
  git(clone, ['push', '--quiet', 'origin', 'main']);
  return clone;
}

function makeInput(over: Partial<KBEntryInput> = {}): KBEntryInput {
  return {
    type: 'knowledge', title: 'T', summary: 'Summary', content: 'Content body.',
    source_files: ['src/a.ts'], symbols: [], tags: [], content_hash: '', content_hash_type: 'sha256',
    flagged_for_review: false, author: 'test-agent', source: 'doer', confidence: 'INFERRED',
    ...over,
  };
}

function writeSrc(clone: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(clone, rel)), { recursive: true });
  fs.writeFileSync(path.join(clone, rel), body);
  // The bible admission predicate reads cited files at HEAD, so a written
  // source file is committed at once: on disk and at HEAD stay the same.
  commitWorkTree(clone);
}

/**
 * The two checkouts are clones of ONE repository, so a file an entry cites
 * exists in both. This matters, not just for realism: the capture basis check
 * runs on the import side too, so a bible entry citing a file absent from the
 * importing checkout is REJECTED rather than imported, and the clone would
 * never hold the row a tombstone is supposed to demote.
 */
function writeSrcBothClones(rel: string, body: string): void {
  writeSrc(cloneA, rel, body);
  writeSrc(cloneB, rel, body);
}

/**
 * A live CONFIRMED entry citing `file`, captured after the file exists so its
 * recorded basis matches and kb_bible_commit will admit it. Two promotes: the
 * ladder is UNVERIFIED -> INFERRED -> CONFIRMED.
 */
async function confirmedCiting(
  provider: SqliteProvider, clone: string, title: string, file: string, id?: string,
): Promise<string> {
  writeSrcBothClones(file, 'export const ' + title.toLowerCase() + ' = 1;\n');
  const input = makeInput({
    title, summary: 'Summary of ' + title, symbols: ['sym' + title], source_files: [file],
  });
  const captured = id
    ? await provider.capture(input, { preferredId: id })
    : await provider.capture(input);
  await provider.promote(captured.id, 'test fixture: verified');
  await provider.promote(captured.id, 'test fixture: verified');
  return captured.id;
}

function db(provider: SqliteProvider): any {
  return (provider as any).getDb();
}

function row(provider: SqliteProvider, id: string): {
  confidence: string; content: string; promoted_at: string | null;
  demoted_at: string | null; created_at: string; author: string;
} | undefined {
  return db(provider)
    .prepare('SELECT confidence, content, promoted_at, demoted_at, created_at, author FROM entries WHERE id = ?')
    .get(id);
}

function rowCount(provider: SqliteProvider): number {
  return (db(provider).prepare('SELECT COUNT(*) AS c FROM entries').get() as { c: number }).c;
}

/** Pin a row's clock fields, so ordering never depends on wall-clock resolution. */
function setTimes(provider: SqliteProvider, id: string, over: { created_at?: string; promoted_at?: string | null }): void {
  if (over.created_at !== undefined) {
    db(provider).prepare('UPDATE entries SET created_at = ? WHERE id = ?').run(over.created_at, id);
  }
  if (over.promoted_at !== undefined) {
    db(provider).prepare('UPDATE entries SET promoted_at = ? WHERE id = ?').run(over.promoted_at, id);
  }
}

function biblePathOf(clone: string): string {
  return path.join(clone, '.fleet', 'kb-canonical.json');
}

function readBible(clone: string): BibleFile {
  return JSON.parse(fs.readFileSync(biblePathOf(clone), 'utf-8')) as BibleFile;
}

/** The git-merge step: A's committed bible arrives in B's checkout. */
function mergeBibleIntoB(): void {
  fs.mkdirSync(path.dirname(biblePathOf(cloneB)), { recursive: true });
  fs.copyFileSync(biblePathOf(cloneA), biblePathOf(cloneB));
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-tombstone-import-'));
  cloneA = makeCheckout('clone-a');
  cloneB = makeCheckout('clone-b');

  providerA = new SqliteProvider(path.join(root, 'kb-a.sqlite'), cloneA);
  providerB = new SqliteProvider(path.join(root, 'kb-b.sqlite'), cloneB);
  await providerA.init();
  await providerB.init();

  // ONE seam, dispatching on the folder the handler resolved -- so kb_demote
  // and kb_bible_commit act on clone A's KB and kb_import on clone B's, exactly
  // as two separate machines would.
  vi.spyOn(kbProvidersModule, 'getKbProviders').mockImplementation(async (folder: string) => {
    const provider = path.resolve(folder) === path.resolve(cloneA) ? providerA : providerB;
    return { project: provider, global: provider, projectSlug: 'test' } as any;
  });
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(() => {
  providerA.close();
  providerB.close();
  resetMemberBibleViews();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, GIT_HEAVY_TIMEOUT_MS);

describe('a demotion crosses clones through the committed bible', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('scenario 1: B applies the tombstone to Y, and the never-exported X is byte-unchanged', async () => {
    // --- clone A publishes Y ---
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    const keep = await confirmedCiting(providerA, cloneA, 'Kappa', 'src/k.ts');
    await kbBibleCommit({ ids: [y, keep], ...BASE }, { folder: cloneA });

    // --- clone B holds Y (from that earlier bible) and a local-only X ---
    mergeBibleIntoB();
    const firstImport = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));
    expect(firstImport.imported).toBe(2);
    // Nothing was demoted on a bible that carries no tombstones.
    expect(firstImport.demoted).toBe(0);
    expect(row(providerB, y)!.confidence).toBe('CONFIRMED');

    const x = await confirmedCiting(providerB, cloneB, 'Xi', 'src/x.ts');
    expect(row(providerB, x)!.confidence).toBe('CONFIRMED');
    // X is LOCAL ONLY: it is in no bible, and must never be.
    expect(readBible(cloneB).entries.map(e => e.id)).not.toContain(x);

    // B's copy of Y was promoted (here: created) BEFORE A withdrew trust. Pinned
    // rather than left to the wall clock, so the ordering this scenario turns on
    // cannot flake on millisecond resolution.
    setTimes(providerB, y, { created_at: '2020-01-01T00:00:00.000Z', promoted_at: null });

    const xBefore = row(providerB, x)!;

    // --- clone A demotes Y and commits the tombstone ---
    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    const commit = JSON.parse(await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA }));
    expect(commit.demoted).toEqual([y]);
    const tombstoneAt = readBible(cloneA).demotions![0].at;
    expect(readBible(cloneA).demotions).toEqual([{ id: y, at: tombstoneAt, reason: 'demoted' }]);
    expect(readBible(cloneA).entries.map(e => e.id)).toEqual([keep]);

    // --- B imports A's bible ---
    mergeBibleIntoB();
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));

    // HALF ONE: Y is demoted, with the TOMBSTONE's timestamp, not now().
    const yAfter = row(providerB, y)!;
    expect(yAfter.confidence).toBe('INFERRED');
    expect(yAfter.demoted_at).toBe(tombstoneAt);
    expect(yAfter.content.endsWith(BIBLE_NOTE(yAfter.author))).toBe(true);

    // HALF TWO: X was never in the bible and carries no tombstone. Every field a
    // demotion would have touched is identical. THIS is the never-infer-from-
    // absence guard: make import demote rows merely missing from the bible and
    // this block fails.
    const xAfter = row(providerB, x)!;
    expect(xAfter.confidence).toBe('CONFIRMED');
    expect(xAfter.content).toBe(xBefore.content);
    expect(xAfter.promoted_at).toBe(xBefore.promoted_at);
    expect(xAfter.demoted_at).toBe(xBefore.demoted_at);
    expect(xAfter.demoted_at).toBeNull();

    // The count reports rows CHANGED: Y only.
    expect(report.demoted).toBe(1);
  });

  it('scenario 2: a row re-promoted AFTER the tombstone stays CONFIRMED', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA });
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });

    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA });
    const tombstoneAt = readBible(cloneA).demotions![0].at;

    // B re-promoted its copy AFTER A withdrew trust: newer evidence wins.
    const later = new Date(Date.parse(tombstoneAt) + 60_000).toISOString();
    setTimes(providerB, y, { promoted_at: later });

    mergeBibleIntoB();
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));

    const after = row(providerB, y)!;
    expect(after.confidence).toBe('CONFIRMED');
    expect(after.demoted_at).toBeNull();
    expect(after.content).not.toContain('[Demoted:');
    expect(report.demoted).toBe(0);
  });

  it('scenario 3: a tombstoned id with no row in B creates no row in B', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA });
    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA });
    expect(readBible(cloneA).demotions!.map(d => d.id)).toEqual([y]);

    // B never imported the earlier bible, so it has no row for y at all.
    const before = rowCount(providerB);
    expect(row(providerB, y)).toBeUndefined();

    mergeBibleIntoB();
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));

    expect(row(providerB, y)).toBeUndefined();
    expect(rowCount(providerB)).toBe(before);
    expect(report.demoted).toBe(0);
  });

  it('scenario 3b: a bible carrying BOTH an entry and a tombstone for an id does not import it', async () => {
    // kb_bible_commit removes an entry when it records that entry's tombstone,
    // so "the file says both" only arises from a hand-edited or partially merged
    // bible. It must resolve to the DEMOTION on the IMPORT path too, not just in
    // the member view: the tombstone loop never creates a row, so if the entry
    // loop imported this id the import would RESURRECT, as a fresh CONFIRMED
    // row, exactly the entry trust was withdrawn from -- and the tombstone could
    // not undo it, because the new row's created_at is import time.
    const bible = {
      version: 3,
      entries: [
        { id: 'keep-1', type: 'knowledge', title: 'Kept fact', summary: 'A kept summary.', symbols: [], source_files: ['src/k.ts'], confidence: 'CONFIRMED' },
        { id: 'zombie-1', type: 'knowledge', title: 'Withdrawn fact', summary: 'A withdrawn summary.', symbols: [], source_files: ['src/k.ts'], confidence: 'CONFIRMED' },
      ],
      demotions: [{ id: 'zombie-1', at: '2026-01-01T00:00:00.000Z', reason: 'demoted' }],
    };
    // The cited file must exist in the IMPORTING checkout or capture's basis
    // check rejects the entry, and `keep-1` would not prove anything.
    writeSrc(cloneB, 'src/k.ts', 'export const k = 1;\n');
    fs.mkdirSync(path.dirname(biblePathOf(cloneB)), { recursive: true });
    fs.writeFileSync(biblePathOf(cloneB), JSON.stringify(bible), 'utf-8');

    const before = rowCount(providerB);
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));

    // The tombstoned id gained NO row at all -- not a CONFIRMED one, not a
    // demoted one. Dropping the excludeTombstonedEntries filter in
    // importBibleEntries makes these three assertions fail (the id comes back as
    // a CONFIRMED row with demoted_at null, and imported is 2).
    expect(row(providerB, 'zombie-1')).toBeUndefined();
    expect(report.imported).toBe(1);
    expect(rowCount(providerB)).toBe(before + 1);

    // ...and the filter is surgical: the un-tombstoned sibling still imports.
    expect(row(providerB, 'keep-1')!.confidence).toBe('CONFIRMED');
    // No local row existed for the tombstoned id, so nothing was DEMOTED either:
    // the entry was excluded, not demoted into existence.
    expect(report.demoted).toBe(0);
  });

  it('scenario 4: the demoted count is the number of rows actually demoted', async () => {
    const one = await confirmedCiting(providerA, cloneA, 'Alpha', 'src/alpha.ts');
    const two = await confirmedCiting(providerA, cloneA, 'Beta', 'src/beta.ts');
    const three = await confirmedCiting(providerA, cloneA, 'Gamma', 'src/gamma.ts');
    await kbBibleCommit({ ids: [one, two, three], ...BASE }, { folder: cloneA });
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });

    // A demotes all THREE. B holds all three, but re-promoted `three` later.
    for (const id of [one, two, three]) {
      await kbDemote({ id, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    }
    await kbBibleCommit({ ids: [], demoted_ids: [one, two, three], ...BASE }, { folder: cloneA });
    const stones = readBible(cloneA).demotions!;
    expect(stones).toHaveLength(3);

    const atOf = (id: string) => stones.find(s => s.id === id)!.at;
    setTimes(providerB, one, { created_at: '2020-01-01T00:00:00.000Z', promoted_at: null });
    setTimes(providerB, two, { created_at: '2020-01-01T00:00:00.000Z', promoted_at: null });
    setTimes(providerB, three, { promoted_at: new Date(Date.parse(atOf(three)) + 60_000).toISOString() });

    mergeBibleIntoB();
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));

    // THREE tombstones read, TWO rows changed.
    expect(report.demoted).toBe(2);
    expect(row(providerB, one)!.confidence).toBe('INFERRED');
    expect(row(providerB, two)!.confidence).toBe('INFERRED');
    expect(row(providerB, three)!.confidence).toBe('CONFIRMED');
  });
});

describe('the member bible view stops listing a tombstoned entry', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('after the commit the LOCAL view omits Y, and the new bible is read rather than the cached slot', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    const keep = await confirmedCiting(providerA, cloneA, 'Kappa', 'src/k.ts');
    await kbBibleCommit({ ids: [y, keep], ...BASE }, { folder: cloneA });

    const viewPath = memberBiblePath(cloneA);
    const before = await getMemberBibleView({ folder: cloneA });
    expect((await before.list({})).map((e: KBEntry) => e.id).sort()).toEqual([y, keep].sort());
    expect(memberBibleViewLoadCount(viewPath)).toBe(1);
    // A second read with the file untouched must NOT rebuild -- otherwise the
    // rebuild asserted below would prove nothing about the cache.
    await getMemberBibleView({ folder: cloneA });
    expect(memberBibleViewLoadCount(viewPath)).toBe(1);
    const statBefore = fs.statSync(viewPath);

    // A demotes Y and commits the tombstone: the bible file is REWRITTEN.
    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA });
    expect(readBible(cloneA).demotions!.map(d => d.id)).toEqual([y]);

    // WHAT FORCES THE RELOAD: the view caches a slot keyed on (mtimeMs, size)
    // of the bible file and rebuilds when EITHER differs. SIZE is the signal
    // that can be relied on -- recording a tombstone drops a whole entry object
    // and adds a small {id, at, reason}, so the file length necessarily
    // changes, whereas two writes landing inside the filesystem's timestamp
    // granularity can share one mtimeMs (observed on ext4). Asserted, not
    // assumed, so a future change that preserved the byte length would be
    // caught here rather than silently serving a stale view:
    const statAfter = fs.statSync(viewPath);
    expect(statAfter.size).not.toBe(statBefore.size);

    const after = await getMemberBibleView({ folder: cloneA });
    expect(memberBibleViewLoadCount(viewPath)).toBe(2); // a REBUILD, not the cached slot

    const listed = (await after.list({})).map((e: KBEntry) => e.id);
    expect(listed).toEqual([keep]);
    expect(listed).not.toContain(y);
  });

  it('the tombstone is honoured even when the bible still carries the entry (hand-edited file)', async () => {
    // kb_bible_commit normally removes a tombstoned entry, so this is the only
    // way "the file says both" can arise. It must resolve to the DEMOTION: a
    // view that lists a demoted entry is the staleness the tombstone exists to
    // stop.
    const bible = {
      version: 3,
      entries: [
        { id: 'keep-1', type: 'knowledge', title: 'Kept fact', summary: 'A kept summary.', symbols: [], source_files: ['src/k.ts'], confidence: 'CONFIRMED' },
        { id: 'gone-1', type: 'knowledge', title: 'Gone fact', summary: 'A withdrawn summary.', symbols: [], source_files: ['src/k.ts'], confidence: 'CONFIRMED' },
      ],
      demotions: [{ id: 'gone-1', at: '2026-01-01T00:00:00.000Z', reason: 'demoted' }],
    };
    writeSrc(cloneA, 'src/k.ts', 'export const k = 1;\n');
    fs.mkdirSync(path.dirname(biblePathOf(cloneA)), { recursive: true });
    fs.writeFileSync(biblePathOf(cloneA), JSON.stringify(bible), 'utf-8');

    const view = await getMemberBibleView({ folder: cloneA });
    expect((await view.list({})).map((e: KBEntry) => e.id)).toEqual(['keep-1']);
  });
});

describe('the cold seed omits a bible id this clone no longer trusts', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  // The project-bible cold seed fires only for a NON-member session whose KB
  // returns fewer than COLD_KB_MAX top_entries. kbSessionPrime({}) passes no
  // hint_symbols/hint_modules/session_files, so prime() returns NOTHING and the
  // global-append and graph-neighbor blocks are skipped entirely -- the cold
  // seed is the only merge that runs, and no local row is deduped out of it by
  // the existing already-in-top_entries rule.
  const LIVE = 'seed-live';
  const INFERRED = 'seed-inferred';
  const STALE = 'seed-stale';
  const SUPERSEDED = 'seed-superseded';
  const FLAGGED = 'seed-flagged';
  const TOMBSTONED = 'seed-tombstoned';
  const NO_ROW = 'seed-no-local-row';

  function bibleEntry(id: string) {
    return {
      id, type: 'knowledge',
      title: 'Bible entry ' + id,
      summary: 'Bible summary for ' + id,
      symbols: [], source_files: ['src/seed.ts'],
      confidence: 'CONFIRMED', updated_at: '2026-01-01T00:00:00.000Z',
    };
  }

  /** Seed clone B with one local row per case, in the state its name says. */
  async function seedLocalRows(): Promise<void> {
    writeSrc(cloneB, 'src/seed.ts', 'export const seed = 1;\n');
    for (const id of [LIVE, INFERRED, STALE, SUPERSEDED, FLAGGED, TOMBSTONED]) {
      await providerB.capture(makeInput({
        title: 'Local ' + id, summary: 'Local summary for ' + id,
        source_files: ['src/seed.ts'], symbols: [],
      }), { preferredId: id });
    }
    // Everything except INFERRED climbs the ladder to CONFIRMED first; the
    // non-live cases are then put into their state directly, because what the
    // predicate reads is the ROW, not how it got there.
    for (const id of [LIVE, STALE, SUPERSEDED, FLAGGED, TOMBSTONED]) {
      await providerB.promote(id, 'test fixture: verified');
      await providerB.promote(id, 'test fixture: verified');
    }
    db(providerB).prepare('UPDATE entries SET stale = 1 WHERE id = ?').run(STALE);
    db(providerB).prepare('UPDATE entries SET superseded_at = ? WHERE id = ?')
      .run('2026-02-02T00:00:00.000Z', SUPERSEDED);
    db(providerB).prepare('UPDATE entries SET flagged_for_review = 1 WHERE id = ?').run(FLAGGED);

    for (const id of [LIVE, STALE, SUPERSEDED, FLAGGED, TOMBSTONED]) {
      expect(row(providerB, id)!.confidence).toBe('CONFIRMED');
    }
    expect(row(providerB, INFERRED)!.confidence).toBe('INFERRED');
    expect(row(providerB, NO_ROW)).toBeUndefined();
  }

  async function seededIds(): Promise<string[]> {
    const parsed = JSON.parse(await kbSessionPrime({}, { folder: cloneB }));
    return (parsed.top_entries ?? [])
      .filter((e: KBEntry & { via?: string }) => e.via === 'canonical-bible')
      .map((e: KBEntry) => e.id);
  }

  beforeEach(async () => {
    await seedLocalRows();
    fs.mkdirSync(path.dirname(biblePathOf(cloneB)), { recursive: true });
    fs.writeFileSync(biblePathOf(cloneB), JSON.stringify({
      version: 3,
      entries: [LIVE, INFERRED, STALE, SUPERSEDED, FLAGGED, TOMBSTONED, NO_ROW].map(bibleEntry),
      demotions: [{ id: TOMBSTONED, at: '2026-03-03T00:00:00.000Z', reason: 'demoted' }],
    }), 'utf-8');
    // The cold seed reads only the bible committed at HEAD.
    git(cloneB, ['add', '.fleet/kb-canonical.json']);
    git(cloneB, ['commit', '--quiet', '-m', 'bible', '--', '.fleet/kb-canonical.json']);
  }, GIT_HEAVY_TIMEOUT_MS);

  it('case 1: a bible id whose local row is INFERRED is omitted', async () => {
    expect(await seededIds()).not.toContain(INFERRED);
  });

  it('case 2: a bible id whose local row is STALE is omitted', async () => {
    expect(await seededIds()).not.toContain(STALE);
  });

  it('case 3: a bible id whose local row is SUPERSEDED is omitted', async () => {
    expect(await seededIds()).not.toContain(SUPERSEDED);
  });

  it('case 4: a bible id whose local row is FLAGGED FOR REVIEW is omitted', async () => {
    expect(await seededIds()).not.toContain(FLAGGED);
  });

  it('case 5: a TOMBSTONED bible id is omitted even though its local row is live CONFIRMED', async () => {
    // Deliberately the live-CONFIRMED row: this isolates the tombstone rule
    // from the liveness predicate. Only the tombstone can explain the omission.
    expect(row(providerB, TOMBSTONED)!.confidence).toBe('CONFIRMED');
    expect(await seededIds()).not.toContain(TOMBSTONED);
  });

  it('case 6: a bible id whose local row is LIVE CONFIRMED is still seeded', async () => {
    expect(await seededIds()).toContain(LIVE);
  });

  it('case 7: a bible id with NO local row keeps its existing behaviour and is still seeded', async () => {
    expect(await seededIds()).toContain(NO_ROW);
  });

  it('all seven cases in one read: exactly the live-CONFIRMED and the no-local-row ids are seeded', async () => {
    expect((await seededIds()).sort()).toEqual([LIVE, NO_ROW].sort());
  });
});

// One re-promotion rule for import and export, keyed on when the row was
// PROMOTED as its bible recorded it -- never on the local import time.
describe('one re-promotion rule, based on the bible-carried updated_at', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('B imported the OLD bible after A demoted: the later tombstone still demotes B', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA });
    const carriedUpdatedAt = readBible(cloneA).entries.find(e => e.id === y)!.updated_at;
    const oldBible = fs.readFileSync(biblePathOf(cloneA), 'utf-8');

    // A withdraws trust now, but does not commit the tombstone yet.
    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });

    // B imports the OLD bible (still carrying Y) AFTER A's demotion. Its local
    // created_at is the import time, later than the demotion; pinned far ahead
    // so the case does not depend on clock resolution.
    fs.mkdirSync(path.dirname(biblePathOf(cloneB)), { recursive: true });
    fs.writeFileSync(biblePathOf(cloneB), oldBible);
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    setTimes(providerB, y, { created_at: '2999-01-01T00:00:00.000Z' });
    expect(row(providerB, y)!.confidence).toBe('CONFIRMED');

    // Now A's tombstone arrives.
    await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA });
    const tombstoneAt = readBible(cloneA).demotions![0].at;
    expect(Date.parse(carriedUpdatedAt)).toBeLessThan(Date.parse(tombstoneAt));
    mergeBibleIntoB();

    // kb_export on B before the import: B still holds Y CONFIRMED, and must not
    // put it back -- its trust dates from the bible's updated_at, before `at`.
    await kbExport({ scope: 'project', ...BASE }, { folder: cloneB });
    expect(readBible(cloneB).entries.map(e => e.id)).not.toContain(y);
    expect(readBible(cloneB).demotions!.map(d => d.id)).toEqual([y]);

    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));
    expect(report.demoted).toBe(1);
    expect(row(providerB, y)!.confidence).toBe('INFERRED');
    expect(row(providerB, y)!.demoted_at).toBe(tombstoneAt);
  });

  it('a bible writer records an imported entry with the updated_at its bible carried, not the import time', async () => {
    const k = await confirmedCiting(providerA, cloneA, 'Kappa', 'src/k.ts');
    await kbBibleCommit({ ids: [k], ...BASE }, { folder: cloneA });
    const carriedUpdatedAt = readBible(cloneA).entries.find(e => e.id === k)!.updated_at;

    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    setTimes(providerB, k, { created_at: '2999-01-01T00:00:00.000Z' });

    // B re-admits the imported entry through its own bible commit.
    fs.rmSync(biblePathOf(cloneB));
    const commit = JSON.parse(await kbBibleCommit({ ids: [k], ...BASE }, { folder: cloneB }));
    expect(commit.merged).toEqual([k]);
    expect(readBible(cloneB).entries.find(e => e.id === k)!.updated_at).toBe(carriedUpdatedAt);
  });
});

describe('a re-promotion on one clone is not undone by another', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  // A demotes Y, B applies the tombstone, A re-promotes Y and commits it. B's
  // import skips Y (the id exists), so B stays INFERRED. B's next empty bible
  // commit must NOT tombstone Y again: the bible entry was promoted after B's
  // demotion. Without that, A's next export re-adds Y and the bible flaps.
  it('B keeps its INFERRED row, and its next bible commit leaves the re-promoted entry in the bible', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA });
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });

    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA });
    const tombstoneAt = readBible(cloneA).demotions![0].at;
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    expect(row(providerB, y)!.confidence).toBe('INFERRED');
    expect(row(providerB, y)!.demoted_at).toBe(tombstoneAt);

    // A re-promotes Y (INFERRED -> CONFIRMED), strictly after the tombstone.
    while (Date.now() <= Date.parse(tombstoneAt)) { /* wait out clock resolution */ }
    await providerA.promote(y, 'test fixture: re-verified after the demotion');
    const recommit = JSON.parse(await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA }));
    expect(recommit.merged).toEqual([y]);
    const repromoted = readBible(cloneA);
    expect(repromoted.entries.map(e => e.id)).toContain(y);
    expect(repromoted.demotions ?? []).toEqual([]);

    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    // Documented limit: the re-promotion does not raise B's existing row.
    expect(row(providerB, y)!.confidence).toBe('INFERRED');

    const before = fs.readFileSync(biblePathOf(cloneB), 'utf-8');
    const commit = JSON.parse(await kbBibleCommit({ ids: [], ...BASE }, { folder: cloneB }));
    expect(commit.demoted).toEqual([]);
    expect(commit.committed).toBe(false);
    expect(fs.readFileSync(biblePathOf(cloneB), 'utf-8')).toBe(before);
    expect(readBible(cloneB).entries.map(e => e.id)).toContain(y);
  });

  // The same no-flap rule from the DEMOTING clone's side: A demotes Y with its
  // own kb_demote, B re-promotes Y and commits it. A's local row stays demoted
  // (an import never raises an existing row), so only the rule -- a bible
  // entry promoted after this clone's demotion is not tombstoned again --
  // keeps A's next bible commit from undoing B's re-promotion.
  it('A demotes, B re-promotes and commits; A\'s next bible commit does not tombstone the entry again', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA });
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });

    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA });
    const demotedAt = row(providerA, y)!.demoted_at!;
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    expect(row(providerB, y)!.confidence).toBe('INFERRED');

    // B re-promotes Y (INFERRED -> CONFIRMED), strictly after A's demotion, and commits it.
    while (Date.now() <= Date.parse(demotedAt)) { /* wait out clock resolution */ }
    await providerB.promote(y, 'test fixture: re-verified on B after the demotion');
    const recommit = JSON.parse(await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneB }));
    expect(recommit.merged).toEqual([y]);
    expect(readBible(cloneB).demotions ?? []).toEqual([]);

    // B's bible reaches A. A's own row is still the demoted one.
    fs.copyFileSync(biblePathOf(cloneB), biblePathOf(cloneA));
    commitWorkTree(cloneA);
    await kbImport({ skip_sweep: true }, { folder: cloneA });
    expect(row(providerA, y)!.confidence).toBe('INFERRED');
    expect(row(providerA, y)!.demoted_at).toBe(demotedAt);

    const before = fs.readFileSync(biblePathOf(cloneA), 'utf-8');
    const commit = JSON.parse(await kbBibleCommit({ ids: [], ...BASE }, { folder: cloneA }));
    expect(commit.demoted).toEqual([]);
    expect(commit.committed).toBe(false);
    expect(fs.readFileSync(biblePathOf(cloneA), 'utf-8')).toBe(before);
    expect(readBible(cloneA).entries.map(e => e.id)).toContain(y);
    expect(readBible(cloneA).demotions ?? []).toEqual([]);
  });
});

describe('a bible-carried updated_at is clamped to the import time', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('a future-dated entry is stored at the import time, so a later tombstone still demotes it', async () => {
    const k = await confirmedCiting(providerA, cloneA, 'Kappa', 'src/k.ts');
    await kbBibleCommit({ ids: [k], ...BASE }, { folder: cloneA });
    const future = readBible(cloneA);
    future.entries.find(e => e.id === k)!.updated_at = '2999-01-01T00:00:00.000Z';
    fs.mkdirSync(path.dirname(biblePathOf(cloneB)), { recursive: true });
    fs.writeFileSync(biblePathOf(cloneB), JSON.stringify(future, null, 2) + '\n');

    const importedAt = Date.now();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    const stored = db(providerB).prepare('SELECT bible_updated_at FROM entries WHERE id = ?').get(k) as { bible_updated_at: string };
    expect(Date.parse(stored.bible_updated_at)).toBeGreaterThanOrEqual(importedAt);
    expect(Date.parse(stored.bible_updated_at)).toBeLessThanOrEqual(Date.now());

    while (Date.now() <= Date.parse(stored.bible_updated_at)) { /* wait out clock resolution */ }
    const tombstoned = { ...future, entries: future.entries.filter(e => e.id !== k), demotions: [{ id: k, at: new Date().toISOString(), reason: 'demoted' }] };
    fs.writeFileSync(biblePathOf(cloneB), JSON.stringify(tombstoned, null, 2) + '\n');
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));
    expect(report.demoted).toBe(1);
    expect(row(providerB, k)!.confidence).toBe('INFERRED');
  });
});

// A future-dated tombstone `at` must not become a future demoted_at: a later
// re-promotion would then count as withdrawn against it, and B's every-call
// loop would tombstone the re-promoted entry again -- the flap.
describe('a bible-carried tombstone at is clamped to now where it is read', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('B stores a demoted_at no later than the import, and a later re-promotion on A is not re-tombstoned by B', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA });
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });

    const published = readBible(cloneA);
    const futureTombstone = {
      ...published,
      entries: published.entries.filter(e => e.id !== y),
      demotions: [{ id: y, at: '2999-01-01T00:00:00.000Z', reason: 'demoted' }],
    };
    fs.writeFileSync(biblePathOf(cloneB), JSON.stringify(futureTombstone, null, 2) + '\n');
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));
    expect(report.demoted).toBe(1);
    const demotedAt = row(providerB, y)!.demoted_at!;
    expect(Date.parse(demotedAt)).toBeLessThanOrEqual(Date.now());

    // A re-promotes Y strictly after B's demotion and commits it.
    while (Date.now() <= Date.parse(demotedAt)) { /* wait out clock resolution */ }
    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    await providerA.promote(y, 'test fixture: re-verified after the demotion');
    await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA });
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });

    const before = fs.readFileSync(biblePathOf(cloneB), 'utf-8');
    const commit = JSON.parse(await kbBibleCommit({ ids: [], ...BASE }, { folder: cloneB }));
    expect(commit.demoted).toEqual([]);
    expect(commit.committed).toBe(false);
    expect(fs.readFileSync(biblePathOf(cloneB), 'utf-8')).toBe(before);
    expect(readBible(cloneB).entries.map(e => e.id)).toContain(y);
  });
});

// The every-call exception must not trust a bible entry dated in the future:
// clamping it to now would still put it after every past demoted_at, so a
// future-dated entry would block the tombstone forever.
describe('a future-dated bible entry is not a re-promotion', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('the next bible commit from the demoted clone removes it and restores the tombstone', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    const keep = await confirmedCiting(providerA, cloneA, 'Kappa', 'src/k.ts');
    await kbBibleCommit({ ids: [y, keep], ...BASE }, { folder: cloneA });
    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });

    const futureDated = readBible(cloneA);
    futureDated.entries.find(e => e.id === y)!.updated_at = '2999-01-01T00:00:00.000Z';
    fs.writeFileSync(biblePathOf(cloneA), JSON.stringify(futureDated, null, 2) + '\n');
    commitWorkTree(cloneA);

    const commit = JSON.parse(await kbBibleCommit({ ids: [], ...BASE }, { folder: cloneA }));
    expect(commit.demoted).toEqual([y]);
    const restored = readBible(cloneA);
    expect(restored.entries.map(e => e.id)).toEqual([keep]);
    expect(restored.demotions).toEqual([{ id: y, at: row(providerA, y)!.demoted_at, reason: 'demoted' }]);
  });
});

describe('the bible_updated_at migration is guarded and backfills', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('re-adds the column on re-init after it is dropped, and the next import records the carried updated_at', async () => {
    const k = await confirmedCiting(providerA, cloneA, 'Kappa', 'src/k.ts');
    await kbBibleCommit({ ids: [k], ...BASE }, { folder: cloneA });
    const carriedUpdatedAt = readBible(cloneA).entries.find(e => e.id === k)!.updated_at;

    // Simulate a DB created before the column existed.
    db(providerB).exec('ALTER TABLE entries DROP COLUMN bible_updated_at');
    const cols = (p2: SqliteProvider) => (db(p2).prepare('PRAGMA table_info(entries)').all() as { name: string }[]).map(c => c.name);
    expect(cols(providerB)).not.toContain('bible_updated_at');
    providerB.close();

    providerB = new SqliteProvider(path.join(root, 'kb-b.sqlite'), cloneB);
    await providerB.init();
    expect(cols(providerB)).toContain('bible_updated_at');

    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    expect(providerB.getBibleTrustTimes([k]).get(k)).toBe(carriedUpdatedAt);

    // A second init on a DB that already has the column is a caught no-op.
    providerB.close();
    providerB = new SqliteProvider(path.join(root, 'kb-b.sqlite'), cloneB);
    await expect(providerB.init()).resolves.toBeUndefined();
  });
});

describe('tombstones are a v3 envelope field only', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('a v2 envelope carrying demotions demotes nothing', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    await kbBibleCommit({ ids: [y], ...BASE }, { folder: cloneA });
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });

    const v2 = { ...readBible(cloneA), version: 2, demotions: [{ id: y, at: '2999-01-01T00:00:00.000Z', reason: 'demoted' }] };
    fs.writeFileSync(biblePathOf(cloneB), JSON.stringify(v2));
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));

    expect(report.demoted).toBe(0);
    expect(row(providerB, y)!.confidence).toBe('CONFIRMED');
  });
});

// A 0.4.4 kb_export / kb_bible_commit predates tombstones: it rewrites the
// bible without `demotions` and its kb_export re-adds a demoted id from any
// clone still holding it CONFIRMED, with updated_at = promoted_at || created_at
// -- for an imported row, that clone's LOCAL IMPORT TIME. This builds that file
// exactly and checks what the current version then does with it.
describe('a 0.4.4 rewrite followed by the current version', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  /** The updated_at a 0.4.4 kb_export writes for a row: promoted_at || created_at. */
  function updatedAtWrittenBy044(provider: SqliteProvider, id: string): string {
    const r = row(provider, id)!;
    return r.promoted_at || r.created_at;
  }

  /** The 0.4.4 rewrite of A's tombstoned bible: Y re-added, no demotions field. */
  function rewriteAs044(yEntry: { id: string; updated_at: string }): void {
    const tombstoned = readBible(cloneA);
    const rewritten = {
      version: tombstoned.version,
      provenance: { ...tombstoned.provenance, entry_count: tombstoned.entries.length + 1 },
      entries: [...tombstoned.entries, yEntry].sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
    fs.writeFileSync(biblePathOf(cloneA), JSON.stringify(rewritten, null, 2) + '\n');
    commitWorkTree(cloneA);
  }

  it('drops the tombstone; a demoted clone keeps its demotion on import, and the next bible commit restores the tombstone', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    const keep = await confirmedCiting(providerA, cloneA, 'Kappa', 'src/k.ts');
    await kbBibleCommit({ ids: [y, keep], ...BASE }, { folder: cloneA });
    const yEntry = readBible(cloneA).entries.find(e => e.id === y)!;
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    // B stands in for the 0.4.4 clone: it imported Y BEFORE A's demotion, and
    // this is the updated_at a 0.4.4 writer on it would export.
    const writtenBy044 = updatedAtWrittenBy044(providerB, y);
    while (Date.now() <= Date.parse(writtenBy044)) { /* wait out clock resolution */ }

    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA });
    expect(Date.parse(writtenBy044)).toBeLessThan(Date.parse(row(providerA, y)!.demoted_at!));
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    expect(row(providerB, y)!.confidence).toBe('INFERRED');

    rewriteAs044({ ...yEntry, updated_at: writtenBy044 });
    mergeBibleIntoB();

    // Current-version import on B: Y is already a local row, so the rewritten
    // entry is skipped and B's demotion stands.
    const report = JSON.parse(await kbImport({ skip_sweep: true }, { folder: cloneB }));
    expect(report.demoted).toBe(0);
    expect(row(providerB, y)!.confidence).toBe('INFERRED');

    // A's next bible commit, naming nothing, removes Y and restores the tombstone.
    const commit = JSON.parse(await kbBibleCommit({ ids: [], ...BASE }, { folder: cloneA }));
    expect(commit.demoted).toEqual([y]);
    const restored = readBible(cloneA);
    expect(restored.entries.map(e => e.id)).toEqual([keep]);
    expect(restored.demotions).toEqual([{ id: y, at: row(providerA, y)!.demoted_at, reason: 'demoted' }]);
  });

  it('documented limit: a 0.4.4 clone that imported Y AFTER the demotion re-adds it later than demoted_at, so the tombstone is not restored', async () => {
    const y = await confirmedCiting(providerA, cloneA, 'Ypsilon', 'src/y.ts');
    const keep = await confirmedCiting(providerA, cloneA, 'Kappa', 'src/k.ts');
    await kbBibleCommit({ ids: [y, keep], ...BASE }, { folder: cloneA });
    const yEntry = readBible(cloneA).entries.find(e => e.id === y)!;

    // A demotes, but the tombstone has not reached B's branch yet.
    await kbDemote({ id: y, reason: DEMOTE_REASON, evidence_files: DEMOTE_EVIDENCE }, { folder: cloneA });
    const demotedAt = row(providerA, y)!.demoted_at!;
    while (Date.now() <= Date.parse(demotedAt)) { /* wait out clock resolution */ }

    // B (standing in for the 0.4.4 clone) imports the old bible after that.
    mergeBibleIntoB();
    await kbImport({ skip_sweep: true }, { folder: cloneB });
    const writtenBy044 = updatedAtWrittenBy044(providerB, y);
    expect(Date.parse(writtenBy044)).toBeGreaterThan(Date.parse(demotedAt));

    await kbBibleCommit({ ids: [], demoted_ids: [y], ...BASE }, { folder: cloneA });
    rewriteAs044({ ...yEntry, updated_at: writtenBy044 });

    // The re-added entry reads as re-promoted against A's demoted_at, so A's
    // next commit leaves it in the bible and does not restore the tombstone.
    const commit = JSON.parse(await kbBibleCommit({ ids: [], ...BASE }, { folder: cloneA }));
    expect(commit.demoted).toEqual([]);
    const after = readBible(cloneA);
    expect(after.entries.map(e => e.id).sort()).toEqual([keep, y].sort());
    expect(after.demotions ?? []).toEqual([]);
  });
});
