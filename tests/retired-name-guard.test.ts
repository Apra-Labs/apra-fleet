import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

// The name of a removed sprint workflow must not come back anywhere in the tree (built from parts so this file does not match).
const PARTS = ['auto', 'sprint'];
const SPELLINGS = [PARTS.join('-'), PARTS.join('_'), PARTS.join(' '), PARTS.join('')];
const PATTERN = SPELLINGS.join('|');
// git grep as fixed strings (-F, one -e per spelling): a case-insensitive -E
// alternation goes through the platform regex engine, which is slow on macOS.
const GREP_PATTERNS = SPELLINGS.flatMap(s => ['-e', s]);

// Paths the guard skips:
//   CHANGELOG.md            release history, never rewritten
//   .beads/                 the bd tracker's own export, written only by bd
//   tests/fixtures/kb-recall-eval/bible-bare-live.json
//                           frozen bible snapshot the recall floors are measured on
const EXEMPT = ['CHANGELOG.md', '.beads/', 'tests/fixtures/kb-recall-eval/bible-bare-live.json'];
const isExempt = (p: string) => EXEMPT.some(e => (e.endsWith('/') ? p.startsWith(e) : p === e));
// The same paths as pathspec excludes, so git grep never reads them.
const EXCLUDES = EXEMPT.map(e => ':(exclude)' + (e.endsWith('/') ? e.slice(0, -1) : e));
// The content scan reads every tracked file (tens of MB); vitest's 5s default
// is not a budget for that on a loaded runner (seen at 5.7s on macOS CI).
const SCAN_TIMEOUT_MS = 30_000;

const repoRoot = path.resolve(__dirname, '..');

function git(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    // git grep exits 1 when nothing matches
    if ((err as { status?: number }).status === 1) return '';
    throw err;
  }
}

describe('retired workflow name guard', () => {
  it('no tracked file content mentions the retired name', { timeout: SCAN_TIMEOUT_MS }, () => {
    const hits = git(['grep', '-I', '-n', '-i', '-F', ...GREP_PATTERNS, '--', '.', ...EXCLUDES])
      .split('\n')
      .filter(Boolean)
      .filter(line => !isExempt(line.slice(0, line.indexOf(':'))));
    expect(hits, 'the removed sprint workflow is gone: delete these mentions, do not maintain it').toEqual([]);
  });

  it('no tracked file path contains the retired name', () => {
    const re = new RegExp(PATTERN, 'i');
    const paths = git(['ls-files']).split('\n').filter(p => p && re.test(p) && !isExempt(p));
    expect(paths).toEqual([]);
  });
});
