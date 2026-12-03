#!/usr/bin/env node
/**
 * check-kb-bible-drift.mjs -- reports the knowledge-bible entries a branch
 * OWNS whose recorded file basis no longer matches the branch head.
 *
 * Every entry in .fleet/kb-canonical.json carries source_file_hashes: for each
 * cited file, the git blob id of that file when the entry was last verified.
 * kb_bible_commit admits an entry only while every hash equals the file at
 * HEAD, and a sprint re-checks its own entries after its last commit. A later
 * merge of the base branch INTO the branch can still change a cited file and
 * leave the entry with a drifted basis. This check finds those, locally:
 *
 *   - the branch bible is read as committed at HEAD, the base bible as
 *     committed at the MERGE-BASE of HEAD and --base (default origin/main; a
 *     base with no bible is an empty bible). The merge-base is the base
 *     branch as this branch last saw it, so a base branch that moved on
 *     after the branch's last merge never makes the branch own an entry it
 *     did not touch -- and in a pull request's merge checkout (the base tip
 *     merged in) the merge-base is the base tip itself;
 *   - the trunk bible (--trunk, default origin/main) is read the same way, at
 *     the merge-base of HEAD and the trunk. When the base is not the trunk
 *     (a main -> feature sync PR), the entries main added or changed arrive
 *     through the merge and are the trunk's, not the PR's;
 *   - the branch OWNS an entry when it differs (absent, or different content)
 *     from the base bible and is not inherited from the trunk. An entry is
 *     trunk-inherited only when it is identical to the trunk bible AND every
 *     cited file has the same blob at HEAD as at the trunk merge-base (any
 *     drift already existed on the trunk). Drift the branch or its sync merge
 *     caused stays owned. Inherited entries are never reported, re-stamped or
 *     dropped -- they are that branch's to keep current. When
 *     the trunk is the base, this is the base comparison alone. A defaulted
 *     trunk that does not resolve falls back to the base; an explicit
 *     --trunk that does not resolve is an error;
 *   - each owned entry's cited files are hashed at HEAD exactly as
 *     kb_bible_commit hashes them (the git blob id of HEAD:<path>), and the
 *     entry is reported when any hash differs, the file is absent at HEAD, or
 *     the entry records no hash for it.
 *
 * Run from anywhere inside the repository:
 *   node scripts/check-kb-bible-drift.mjs [--base <ref>] [--trunk <ref>] [--bible <repo-relative path>]
 *   node scripts/check-kb-bible-drift.mjs [--base <ref>] [--trunk <ref>] --restamp <id>[,<id>...]
 *   node scripts/check-kb-bible-drift.mjs --all [--warn-only] [--summary <file>] [--bible <repo-relative path>]
 *
 * --all checks EVERY entry of the HEAD bible (no ownership): the report for
 * the trunk itself, which no PR re-checks. It prints "N drifted of M hashed,
 * K never hashed (T entries)" and the list; --summary <file> appends the list
 * to that file (a CI step summary) instead. --warn-only makes it exit 0.
 *
 * Exit codes: 0 no checked entry drifted (or no bible at HEAD, or
 * --warn-only); 1 one or more checked entries drifted (one line per entry,
 * naming the id and each file); 2 a usage or git error.
 *
 * Re-stamping after a base merge (docs/kb-bible-correctness.md): first
 * RE-VERIFY each reported entry's claim against the files at HEAD -- a hash is
 * only a record of what was checked. Then either
 *   (a) on the machine whose KB holds the entry, kb_promote it (re-stamps its
 *       basis at HEAD) and kb_bible_commit {ids: [<id>]} -- the preferred path,
 *       which also keeps that KB's basis in step; or
 *   (b) run this script with --restamp <id> for exactly the re-verified ids:
 *       it rewrites only their source_file_hashes in the work-tree bible to
 *       the blob ids at HEAD (exporter serialization, nothing else touched);
 *       review the diff and commit it.
 * An entry whose claim no longer holds is withdrawn instead (kb_bible_commit
 * withdrawals), never re-stamped. Re-run the check: it exits 0 once every
 * owned entry matches HEAD.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exporterSerialization } from './check-kb-canonical.mjs';

export const DEFAULT_BIBLE_PATH = '.fleet/kb-canonical.json';
export const DEFAULT_BASE = 'origin/main';
export const DEFAULT_TRUNK = 'origin/main';

export class DriftCheckError extends Error {}

function git(cwd, args, input) {
    try {
        return execFileSync('git', args, { cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
    } catch (err) {
        const stderr = err && err.stderr ? String(err.stderr).trim() : '';
        throw new DriftCheckError(`git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
    }
}

function gitOk(cwd, args) {
    try {
        execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'ignore'] });
        return true;
    } catch {
        return false;
    }
}

/** The repository's top level for `cwd`; throws outside a work tree. */
export function repoRoot(cwd) {
    return git(cwd, ['rev-parse', '--show-toplevel']).trim();
}

/** The bible committed at `ref`, parsed; null when `ref` holds none. Throws on an unknown ref or bad JSON. */
export function readBibleAt(root, ref, biblePath = DEFAULT_BIBLE_PATH) {
    if (!gitOk(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) {
        throw new DriftCheckError(`ref ${JSON.stringify(ref)} does not name a commit (fetch it, or pass --base <ref>)`);
    }
    if (!gitOk(root, ['cat-file', '-e', `${ref}:${biblePath}`])) return null;
    const raw = git(root, ['show', `${ref}:${biblePath}`]);
    try {
        return JSON.parse(raw);
    } catch (err) {
        throw new DriftCheckError(`the bible at ${ref}:${biblePath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
}

function entriesOf(doc) {
    return doc && Array.isArray(doc.entries) ? doc.entries.filter((e) => e && typeof e === 'object' && typeof e.id === 'string') : [];
}

/** Stable comparison of two entries (key order ignored). */
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

/**
 * The commit to read the base bible at: the merge-base of HEAD and `base`
 * (the base tip itself when HEAD contains it), else `base` when the two
 * histories share nothing. An unknown `base` is passed through so
 * readBibleAt reports it.
 */
export function mergeBaseOf(root, base) {
    if (!gitOk(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])) return base;
    try {
        const sha = git(root, ['merge-base', 'HEAD', base]).trim();
        return /^[0-9a-f]{40,64}$/.test(sha) ? sha : base;
    } catch {
        return base;
    }
}

/**
 * Entries of `head` the branch owns: absent from, or different in, `base`,
 * and not inherited from `trunk` (when given). An entry is trunk-inherited
 * only when it is identical to the trunk version AND `trunkFilesKept(e)`:
 * every cited file has the same blob at HEAD as at the trunk merge-base, so
 * any drift already existed on the trunk. Drift the branch caused (it changed
 * a cited file, or rolled the entry back to the trunk's stale stamp) stays owned.
 */
export function ownedEntries(head, base, trunk = undefined, trunkFilesKept = () => true) {
    const byId = (doc) => new Map(entriesOf(doc).map((e) => [e.id, canonical(e)]));
    const baseById = byId(base);
    const trunkById = trunk === undefined ? null : byId(trunk);
    return entriesOf(head).filter((e) => {
        const c = canonical(e);
        if (baseById.get(e.id) === c) return false;
        return !(trunkById && trunkById.get(e.id) === c && trunkFilesKept(e));
    });
}

function resolves(root, ref) {
    return gitOk(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

/**
 * The trunk to compare with -- { doc, at } (its bible and the merge-base it
 * was read at) -- or undefined when the trunk adds nothing: it is the base
 * commit, or a defaulted trunk does not resolve. An explicit --trunk that
 * does not resolve is an error.
 */
function trunkBible(root, base, trunk, trunkExplicit, biblePath) {
    if (!resolves(root, trunk)) {
        if (trunkExplicit) throw new DriftCheckError(`--trunk ref ${JSON.stringify(trunk)} does not name a commit (fetch it)`);
        return undefined;
    }
    const sha = (ref) => git(root, ['rev-parse', `${ref}^{commit}`]).trim();
    if (resolves(root, base) && sha(base) === sha(trunk)) return undefined;
    const at = mergeBaseOf(root, trunk);
    return { doc: readBibleAt(root, at, biblePath), at };
}

/**
 * Blob ids of `files` at `ref` (default HEAD), keyed by the given
 * repo-relative path (null: absent at `ref`, or not a repo-relative path) --
 * the hash kb_bible_commit records and compares.
 */
export function headBlobIds(root, files, ref = 'HEAD') {
    const out = {};
    const queried = [];
    for (const f of files) {
        out[f] = null;
        if (typeof f !== 'string' || f.length === 0 || /[\r\n]/.test(f) || path.isAbsolute(f) || path.win32.isAbsolute(f)) continue;
        const rel = path.posix.normalize(f.replace(/\\/g, '/'));
        if (rel === '.' || rel === '..' || rel.startsWith('../')) continue;
        queried.push([f, rel]);
    }
    if (queried.length === 0) return out;
    const stdout = git(root, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], queried.map(([, rel]) => `${ref}:${rel}`).join('\n') + '\n');
    const lines = stdout.split('\n');
    queried.forEach(([f], i) => {
        const [oid, type] = (lines[i] || '').trim().split(' ');
        if (type === 'blob' && /^[0-9a-f]{40,64}$/.test(oid)) out[f] = oid;
    });
    return out;
}

/**
 * The owned entries whose basis differs from HEAD:
 * [{ id, title, files: [{ path, reason: 'changed'|'absent'|'no_basis', recorded, head }] }].
 */
export function findOwnedDrift(root, { base = DEFAULT_BASE, trunk = DEFAULT_TRUNK, trunkExplicit = false, biblePath = DEFAULT_BIBLE_PATH, all = false } = {}) {
    const head = readBibleAt(root, 'HEAD', biblePath);
    if (!head) return { bible: false, owned: 0, drifted: [] };
    let owned;
    if (all) {
        owned = entriesOf(head);
    } else {
        const baseDoc = readBibleAt(root, mergeBaseOf(root, base), biblePath);
        const t = trunkBible(root, base, trunk, trunkExplicit, biblePath);
        let kept = () => true;
        if (t) {
            const files = [...new Set(entriesOf(head).flatMap((e) => (Array.isArray(e.source_files) ? e.source_files : [])))];
            const atHead = headBlobIds(root, files);
            const atTrunk = headBlobIds(root, files, t.at);
            kept = (e) => (Array.isArray(e.source_files) ? e.source_files : []).every((f) => atHead[f] === atTrunk[f]);
        }
        owned = ownedEntries(head, baseDoc, t && t.doc, kept);
    }
    const cited = [...new Set(owned.flatMap((e) => (Array.isArray(e.source_files) ? e.source_files : [])))];
    const current = headBlobIds(root, cited);
    const drifted = [];
    let hashed = 0;
    for (const e of owned) {
        const basis = e.source_file_hashes && typeof e.source_file_hashes === 'object' ? e.source_file_hashes : {};
        const files = [];
        for (const f of Array.isArray(e.source_files) ? e.source_files : []) {
            const recorded = typeof basis[f] === 'string' ? basis[f] : null;
            const now = current[f] ?? null;
            if (now === null) files.push({ path: f, reason: 'absent', recorded, head: null });
            else if (recorded === null) files.push({ path: f, reason: 'no_basis', recorded, head: now });
            else if (recorded !== now) files.push({ path: f, reason: 'changed', recorded, head: now });
        }
        const isHashed = Object.values(basis).some((h) => typeof h === 'string');
        if (isHashed) hashed++;
        if (files.length > 0) drifted.push({ id: e.id, title: typeof e.title === 'string' ? e.title : '', hashed: isHashed, files });
    }
    return { bible: true, owned: owned.length, hashed, drifted };
}

/**
 * Re-stamp the named owned, drifted entries in the work-tree bible: their
 * source_file_hashes become the blob ids at HEAD (keys sorted, as the writers
 * emit them). Starts from the bible committed at HEAD and refuses when the
 * work-tree file differs from it, so nothing uncommitted is overwritten.
 * Refuses an id that is not owned or not drifted, and one citing a file absent
 * at HEAD (that entry must be withdrawn, not re-stamped).
 * @returns {string[]} the re-stamped ids
 */
export function restampEntries(root, ids, { base = DEFAULT_BASE, trunk = DEFAULT_TRUNK, trunkExplicit = false, biblePath = DEFAULT_BIBLE_PATH } = {}) {
    const wanted = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
    if (wanted.length === 0) throw new DriftCheckError('--restamp needs at least one entry id');
    const headRaw = git(root, ['show', `HEAD:${biblePath}`]);
    const file = path.join(root, biblePath);
    // Git decides "uncommitted", not a byte compare: with core.autocrlf the
    // work-tree copy is CRLF while the committed blob is LF, and that is no
    // change at all.
    if (!gitOk(root, ['diff', '--quiet', 'HEAD', '--', biblePath])) throw new DriftCheckError(`${biblePath} has uncommitted changes -- commit or discard them before re-stamping`);
    const { drifted } = findOwnedDrift(root, { base, trunk, trunkExplicit, biblePath });
    const byId = new Map(drifted.map((d) => [d.id, d]));
    for (const id of wanted) {
        const d = byId.get(id);
        if (!d) throw new DriftCheckError(`entry ${id} is not an owned entry with a drifted basis -- nothing to re-stamp`);
        const absent = d.files.filter((f) => f.reason === 'absent').map((f) => f.path);
        if (absent.length > 0) throw new DriftCheckError(`entry ${id} cites file(s) absent at HEAD (${absent.join(', ')}) -- withdraw it instead of re-stamping`);
    }
    const doc = JSON.parse(headRaw);
    for (const e of doc.entries) {
        if (!wanted.includes(e.id)) continue;
        const current = headBlobIds(root, e.source_files);
        const basis = {};
        for (const f of [...e.source_files].sort()) basis[f] = current[f];
        e.source_file_hashes = basis;
    }
    // Exporter format (LF), as check-kb-canonical requires; git applies
    // core.autocrlf itself on commit.
    fs.writeFileSync(file, exporterSerialization(doc));
    return wanted;
}

/**
 * The --all counts line: entries with at least one recorded hash ("hashed")
 * that drifted, and entries that record no hash at all ("never hashed").
 */
export function allDriftCounts(drifted, total, hashed) {
    const driftedHashed = drifted.filter((d) => d.hashed).length;
    return `KB BIBLE DRIFT (all entries): ${driftedHashed} drifted of ${hashed} hashed, ${total - hashed} never hashed (${total} entr${total === 1 ? 'y' : 'ies'})`;
}

/** The --all list: every HEAD entry whose basis differs from HEAD, one per line. */
export function formatAllDrift(drifted) {
    return [
        ...drifted.map((d) => `  ${d.id}${d.title ? ` "${d.title}"` : ''}: ${d.files.map((f) => `${f.path} (${f.reason})`).join(', ')}`),
        'Re-verify each claim at HEAD; re-stamp (kb_promote + kb_bible_commit) the ones that hold, withdraw the rest. See docs/kb-bible-correctness.md.',
    ].join('\n');
}

export function formatDrift(base, drifted, { trunk = undefined } = {}) {
    const fixable = drifted.filter((d) => d.files.every((f) => f.reason !== 'absent')).map((d) => d.id);
    const gone = drifted.filter((d) => d.files.some((f) => f.reason === 'absent')).map((d) => d.id);
    return [
        `KB BIBLE DRIFT: ${drifted.length} bible entr${drifted.length === 1 ? 'y' : 'ies'} this branch owns (vs ${base}) no longer match their cited files at HEAD:`,
        ...drifted.map((d) => `  ${d.id}${d.title ? ` "${d.title}"` : ''}: ${d.files.map((f) => `${f.path} (${f.reason})`).join(', ')}`),
        'Merge the base branch into this branch, re-verify each claim at HEAD, then re-stamp the entries whose claim still holds',
        '(kb_promote + kb_bible_commit on the KB that holds them, or the one-line command below) and commit the bible;',
        'withdraw an entry whose claim no longer holds. See docs/kb-bible-correctness.md.',
        ...(fixable.length > 0 ? [`Re-stamp (after re-verifying): node scripts/check-kb-bible-drift.mjs --base ${base}${trunk ? ` --trunk ${trunk}` : ''} --restamp ${fixable.join(',')}`] : []),
        ...(gone.length > 0 ? [`Cite a file absent at HEAD (withdraw, do not re-stamp): ${gone.join(',')}`] : []),
    ].join('\n');
}

function parseArgs(argv) {
    const opts = { base: DEFAULT_BASE, trunk: DEFAULT_TRUNK, trunkExplicit: false, biblePath: DEFAULT_BIBLE_PATH, restamp: null, all: false, warnOnly: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const value = () => {
            const v = argv[++i];
            if (v === undefined || v.startsWith('--')) throw new DriftCheckError(`${a} needs a value`);
            return v;
        };
        if (a === '--base') opts.base = value();
        else if (a === '--trunk') { opts.trunk = value(); opts.trunkExplicit = true; }
        else if (a === '--bible') opts.biblePath = value();
        else if (a === '--restamp') opts.restamp = value().split(',').map((s) => s.trim()).filter(Boolean);
        else if (a === '--all') opts.all = true;
        else if (a === '--warn-only') opts.warnOnly = true;
        else if (a === '--summary') opts.summary = value();
        else throw new DriftCheckError(`unknown argument ${JSON.stringify(a)} (usage: [--base <ref>] [--trunk <ref>] [--bible <path>] [--restamp <id>[,<id>...]] | --all [--warn-only] [--summary <file>])`);
    }
    if (opts.summary && !opts.all) throw new DriftCheckError('--summary applies only to --all');
    if (opts.all && opts.restamp) throw new DriftCheckError('--all and --restamp do not combine: --restamp re-stamps only entries this branch owns');
    if (opts.warnOnly && !opts.all) throw new DriftCheckError('--warn-only applies only to --all');
    return opts;
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
    try {
        const opts = parseArgs(argv);
        const root = repoRoot(cwd);
        if (opts.restamp) {
            const done = restampEntries(root, opts.restamp, opts);
            console.log(`Re-stamped ${done.length} entr${done.length === 1 ? 'y' : 'ies'} in ${opts.biblePath} at HEAD: ${done.join(', ')}. Review the diff and commit it.`);
            return 0;
        }
        const { bible, owned, hashed, drifted } = findOwnedDrift(root, opts);
        if (!bible) {
            console.log(`OK: no bible at HEAD:${opts.biblePath}, nothing to check.`);
            return 0;
        }
        if (opts.all) {
            if (drifted.length > 0) {
                const counts = allDriftCounts(drifted, owned, hashed);
                if (opts.summary) {
                    // The full list goes to the file (a CI step summary); the log gets the counts.
                    fs.appendFileSync(opts.summary, `## ${counts}\n\n\`\`\`\n${formatAllDrift(drifted)}\n\`\`\`\n`);
                    console.error(`${counts}. Full list: ${opts.summary}`);
                } else {
                    console.error(`${counts}:\n${formatAllDrift(drifted)}`);
                }
                return opts.warnOnly ? 0 : 1;
            }
            console.log(`OK: all ${owned} bible entr${owned === 1 ? 'y' : 'ies'} match their cited files at HEAD.`);
            return 0;
        }
        if (drifted.length > 0) {
            console.error(formatDrift(opts.base, drifted, { trunk: opts.trunkExplicit && opts.trunk !== opts.base ? opts.trunk : undefined }));
            return 1;
        }
        console.log(`OK: all ${owned} bible entr${owned === 1 ? 'y' : 'ies'} this branch owns (vs ${opts.base}) match their cited files at HEAD.`);
        return 0;
    } catch (err) {
        console.error(`KB BIBLE DRIFT CHECK ERROR: ${err instanceof Error ? err.message : String(err)}`);
        return 2;
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = main();
}
