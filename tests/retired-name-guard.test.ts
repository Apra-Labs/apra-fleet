import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

// The name of a removed sprint workflow must not come back anywhere in the tree (built from parts so this file does not match).
const PARTS = ['auto', 'sprint'];
const SPELLINGS = [PARTS.join('-'), PARTS.join('_'), PARTS.join(' '), PARTS.join('')];
const PATTERN = SPELLINGS.join('|');

// Paths the guard skips:
//   CHANGELOG.md            release history, never rewritten
//   .beads/                 the bd tracker's own export, written only by bd
//   tests/fixtures/kb-recall-eval/bible-bare-live.json
//                           frozen bible snapshot the recall floors are measured on
const EXEMPT = ['CHANGELOG.md', '.beads/', 'tests/fixtures/kb-recall-eval/bible-bare-live.json'];
const isExempt = (p: string) => EXEMPT.some(e => (e.endsWith('/') ? p.startsWith(e) : p === e));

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
  // Explicit timeout: 2.3 s serially and over 5 s in parallel on the 4-core macOS Intel CI runner (git grep of the whole tree).
  it('no tracked file content mentions the retired name', () => {
    const hits = git(['grep', '-I', '-n', '-i', '-E', PATTERN])
      .split('\n')
      .filter(Boolean)
      .filter(line => !isExempt(line.slice(0, line.indexOf(':'))));
    expect(hits, 'the removed sprint workflow is gone: delete these mentions, do not maintain it').toEqual([]);
  }, 20_000);

  it('no tracked file path contains the retired name', () => {
    const re = new RegExp(PATTERN, 'i');
    const paths = git(['ls-files']).split('\n').filter(p => p && re.test(p) && !isExempt(p));
    expect(paths).toEqual([]);
  });
});
