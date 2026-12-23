import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
// @ts-expect-error -- plain .mjs helper
import { validateApplied, readApplied, scanText, sanitizeText, pathProblem, workflowProposal, MAX_FILES, MAX_CHANGED_LINES, MAX_TEXT_LINES } from '../scripts/ci/main-guard-validate.mjs';

// The autofix agent never pushes. Its patch is applied with `git am` to a
// fresh checkout of the failing sha, and pushed only if what git APPLIED
// passes the gate; agent text is posted only after the secret scan and
// sanitizeText(). The gate must hold against patches that say one thing in
// their headers and make git do another (security review findings p1-p9).

const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
let dir: string;
let base: string;

const git = (...args: string[]) => execFileSync('git', [...GIT_ID, ...args], { cwd: dir, encoding: 'utf8' });
const write = (rel: string, body: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
};
const commitAll = (msg = 'fix(ci): change') => { git('add', '-A'); git('commit', '-q', '-m', msg); };
const gate = () => validateApplied(readApplied(base, dir));
/**
 * Commits one index entry with an explicit mode (100755, 120000, ...) via git
 * plumbing, so the test does not depend on the filesystem honouring chmod or
 * symlinks (Windows checkouts have core.fileMode and core.symlinks off).
 */
const commitEntry = (mode: string, rel: string, content: string, msg = 'fix(ci): change') => {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: content, encoding: 'utf8' }).trim();
  git('update-index', '--add', '--cacheinfo', `${mode},${blob},${rel}`);
  git('commit', '-q', '-m', msg);
};

/** Applies a mail-format patch with plain `git am` (as the publish job does). */
function am(body: string): boolean {
  const patch = `From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001\nFrom: t <t@example.invalid>\nDate: Thu, 1 Jan 2026 00:00:00 +0000\nSubject: [PATCH] fix(ci): x\n\n---\n${body}-- \n2.43.0\n\n`;
  const r = spawnSync('git', [...GIT_ID, 'am'], { cwd: dir, input: patch, encoding: 'utf8' });
  if (r.status !== 0) spawnSync('git', ['am', '--abort'], { cwd: dir });
  return r.status === 0;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-guard-gate-'));
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  write('src/ok.ts', 'hello\n');
  write('src/a b.ts', 'x\n');
  write('.github/workflows/ci.yml', 'name: ci\n');
  write('.github/workflows/a b.yml', 'y\n');
  commitAll('base');
  base = git('rev-parse', 'HEAD').trim();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('main-guard gate on the applied result', () => {
  it('accepts a small source fix', () => {
    expect(am('diff --git a/src/ok.ts b/src/ok.ts\n--- a/src/ok.ts\n+++ b/src/ok.ts\n@@ -1 +1 @@\n-hello\n+hello2\n')).toBe(true);
    expect(gate()).toMatchObject({ ok: true, files: ['src/ok.ts'], changedLines: 2 });
  });

  it('refuses when there is no commit, or a merge commit', () => {
    expect(gate().reasons.join(' ')).toMatch(/no commit/);
    git('checkout', '-q', '-b', 'side'); write('src/side.ts', 's\n'); commitAll();
    git('checkout', '-q', 'main'); write('src/ok.ts', 'hello2\n'); commitAll();
    git('merge', '-q', '--no-edit', 'side');
    expect(gate().reasons.join(' ')).toMatch(/merge commits/);
  });

  // Each crafted patch either fails to apply or is refused after applying.
  const bypasses: Record<string, string> = {
    'p1 rename to .github': 'diff --git a/src/ok.ts b/src/ok.ts\nsimilarity index 100%\nrename from src/ok.ts\nrename to .github/workflows/evil.yml\n',
    'p2 rename header hiding an edit': 'diff --git a/src/tmp.yml b/src/tmp.yml\nsimilarity index 50%\nrename from .github/workflows/ci.yml\nrename to .github/workflows/ci.yml\nindex 0000000..1111111 100644\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -1 +1 @@\n-name: ci\n+name: pwned\n',
    'p3 ---/+++ paths differ from the header': 'diff --git a/src/ok.ts b/src/ok.ts\nindex 0000000..1111111 100644\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -1 +1 @@\n-name: ci\n+name: p3\n',
    'p4 headerless second hunk': 'diff --git a/src/ok.ts b/src/ok.ts\n--- a/src/ok.ts\n+++ b/src/ok.ts\n@@ -1 +1 @@\n-hello\n+hello2\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -1 +1 @@\n-name: ci\n+name: p4\n',
    'p5 path with a space': 'diff --git a/src/ok.ts b/src/ok.ts\n--- a/src/ok.ts\n+++ b/src/ok.ts\n@@ -1 +1 @@\n-hello\n+hello2\ndiff --git a/.github/workflows/a b.yml b/.github/workflows/a b.yml\n--- a/.github/workflows/a b.yml\n+++ b/.github/workflows/a b.yml\n@@ -1 +1 @@\n-y\n+p5\n',
    'p7 quoted non-ASCII path': 'diff --git "a/.github/workflows/\\303\\251.yml" "b/.github/workflows/\\303\\251.yml"\nnew file mode 100644\n--- /dev/null\n+++ "b/.github/workflows/\\303\\251.yml"\n@@ -0,0 +1 @@\n+p7\n',
    'p8 CRLF forbidden section': 'diff --git a/src/ok.ts b/src/ok.ts\n--- a/src/ok.ts\n+++ b/src/ok.ts\n@@ -1 +1 @@\n-hello\n+hello2\ndiff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\r\n--- a/.github/workflows/ci.yml\r\n+++ b/.github/workflows/ci.yml\r\n@@ -1 +1 @@\r\n-name: ci\r\n+name: p8\r\n',
    'p9 mode change to executable': 'diff --git a/src/ok.ts b/src/ok.ts\nold mode 100644\nnew mode 100755\n',
  };
  for (const [name, body] of Object.entries(bypasses)) {
    it(`never publishes ${name}`, () => {
      const applied = am(body);
      if (applied) expect(gate().ok).toBe(false);
      // Whatever happened, no forbidden file differs from the base unless refused.
      const changed = git('diff', '--name-only', '--no-renames', base, 'HEAD').split('\n').filter(Boolean);
      if (changed.some((f) => pathProblem(f) !== null)) expect(gate().ok).toBe(false);
    });
  }

  it('refuses binary files, new executables, symlinks and forbidden metadata files', () => {
    write('src/blob.bin', Buffer.from([0, 1, 2, 3, 0, 255])); commitAll();
    expect(gate().reasons.join(' ')).toMatch(/binary file/);
    git('reset', '-q', '--hard', base);
    commitEntry('100755', 'src/run.sh', '#!/bin/sh\n');
    expect(gate().reasons.join(' ')).toMatch(/new file with mode 100755/);
    git('reset', '-q', '--hard', base);
    commitEntry('120000', 'src/link.ts', 'ok.ts');
    expect(gate().reasons.join(' ')).toMatch(/new file with mode 120000/);
    git('reset', '-q', '--hard', base);
    for (const f of ['CHANGELOG.md', '.gitmodules', 'docs/CODEOWNERS', '.github/autofix/prompt.md']) write(f, 'x\n');
    commitAll();
    expect(gate().reasons.filter((r: string) => r.startsWith('forbidden path')).length).toBe(4);
  });

  it('scans added lines that themselves start with "++" (review p10)', () => {
    write('src/ok.ts', `++ sk-ant-${'A'.repeat(35)}\n`); commitAll();
    expect(gate().reasons.join(' ')).toMatch(/possible secret in the change/);
    git('reset', '-q', '--hard', base);
    write('src/ok.ts', '++ caf\u00e9\n'); commitAll();
    expect(gate().reasons.join(' ')).toMatch(/non-ASCII/);
  });

  it('refuses the gate itself, agent instruction files and checkout-time config', () => {
    const paths = ['scripts/ci/main-guard-validate.mjs', 'CLAUDE.md', 'AGENTS.md', '.claude/settings.json', '.mcp.json',
      '.gitattributes', '.husky/pre-commit', '.npmrc', 'packages/x/.npmrc', '.vscode/tasks.json', '.devcontainer/devcontainer.json',
      'src/.gitattributes', '.lfsconfig', 'scripts/test-lanes.mjs', 'scripts/run-all-tests.mjs'];
    for (const f of paths) write(f, 'x\n');
    commitAll();
    const forbidden = gate().reasons.filter((r: string) => r.startsWith('forbidden path')).length;
    expect(forbidden).toBe(paths.length);
  });

  it('refuses retargeting an existing symlink and non-ASCII or control characters in paths', () => {
    commitEntry('120000', 'src/link.ts', 'ok.ts', 'add link');
    base = git('rev-parse', 'HEAD').trim();
    commitEntry('120000', 'src/link.ts', 'a b.ts');
    expect(gate().reasons.join(' ')).toMatch(/modifies a link or submodule/);
    git('reset', '-q', '--hard', base);
    write('src/caf\u00e9.ts', 'x\n'); commitAll();
    expect(gate().reasons.join(' ')).toMatch(/non-ASCII or control character in path/);
  });

  it('allows but flags dependency and npm script changes', () => {
    write('package.json', '{"name":"x"}\n'); commitAll();
    const r = gate();
    expect(r.ok).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/package\.json/);
    write('scripts/build-sea.mjs', 'x\n'); write('vitest.config.ts', 'x\n'); commitAll();
    const r2 = gate();
    expect(r2.ok).toBe(true);
    expect(r2.warnings.join(' ')).toMatch(/scripts\/build-sea\.mjs.*vitest\.config\.ts/);
  });

  it('refuses secrets in the change or in a commit message, and non-ASCII added lines', () => {
    write('src/ok.ts', `const t = 'sk-ant-oat01-${'A'.repeat(40)}';\n`); commitAll();
    expect(gate().reasons.join(' ')).toMatch(/possible secret in the change/);
    git('reset', '-q', '--hard', base);
    write('src/ok.ts', 'hello2\n'); commitAll(`fix(ci): x\n\nghp_${'b'.repeat(36)}`);
    expect(gate().reasons.join(' ')).toMatch(/possible secret in a commit message/);
    git('reset', '-q', '--hard', base);
    write('src/ok.ts', 'caf\u00e9\n'); commitAll();
    expect(gate().reasons.join(' ')).toMatch(/non-ASCII/);
  });

  it('refuses a change over the file or line caps', () => {
    for (let i = 0; i <= MAX_FILES; i++) write(`src/f${i}.ts`, 'x\n');
    commitAll();
    expect(gate().reasons.join(' ')).toMatch(/too many files/);
    git('reset', '-q', '--hard', base);
    write('src/big.ts', 'x\n'.repeat(MAX_CHANGED_LINES + 1)); commitAll();
    expect(gate().reasons.join(' ')).toMatch(/too many changed lines/);
  });
});

describe('main-guard text gate', () => {
  it('finds credential shapes in report text', () => {
    expect(scanText('root cause: test timeout')).toEqual([]);
    expect(scanText(`leaked ghs_${'c'.repeat(36)}`)).toEqual(['GitHub token']);
    expect(scanText(`AKIA${'A'.repeat(16)}`)).toEqual(['AWS access key id']);
  });

  it('defuses mentions and closing keywords, and caps the size', () => {
    expect(sanitizeText('cc @someone and @Apra-Labs/team')).toBe('cc @ someone and @ Apra-Labs/team');
    expect(sanitizeText('Fixes #12, closes: #3, resolved #9')).toBe('Fixes # 12, closes: # 3, resolved # 9');
    expect(sanitizeText('Fixes https://github.com/o/r/issues/7')).toBe('Fixes <https://github.com/o/r/issues/7>');
    expect(sanitizeText('Fixes Apra-Labs/apra-fleet#12')).toBe('Fixes Apra-Labs/apra-fleet# 12');
    expect(sanitizeText('Closes GH-12')).toBe('Closes GH- 12');
    expect(sanitizeText('cc &#64;octocat, Fixes &#35;12')).toBe('cc &amp;#64;octocat, Fixes &amp;#35;12');
    expect(sanitizeText('Fixes #<!-- -->12')).toBe('Fixes #&lt;!-- -->12');
    expect(sanitizeText('a & b <b>c</b>')).toBe('a & b <b>c</b>');
    expect(sanitizeText('a\r\nb')).toBe('a\nb');
    expect(sanitizeText('x'.repeat(50000)).length).toBe(20000);
    expect(sanitizeText('l\n'.repeat(1000)).split('\n').length).toBe(400);
  });
});

describe('main-guard workflow-change proposal (the App can never push .github/workflows/)', () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.resolve('scripts/ci/main-guard-validate.mjs'), ...args], { cwd: dir, encoding: 'utf8' });

  it('refuses a workflow-only change and hands its diff to a human', () => {
    write('.github/workflows/ci.yml', 'name: ci\non: push\n');
    commitAll();
    const r = gate();
    expect(r.ok).toBe(false);
    expect(r.reasons).toEqual(['forbidden path: .github/workflows/ci.yml']);
    expect(r.workflowFiles).toEqual(['.github/workflows/ci.yml']);
    const p = workflowProposal(readApplied(base, dir).diffText, r);
    expect(p).toContain('`.github/workflows/ci.yml`');
    expect(p).toContain('```diff\n');
    expect(p).toContain('+on: push');
    // The CLI the publish job runs prints the same and exits 0.
    const out = cli('proposal', base);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('+on: push');
  });

  it('proposes nothing when a workflow change is mixed with anything else (CLI exit 3)', () => {
    write('.github/workflows/ci.yml', 'name: ci\non: push\n');
    write('src/ok.ts', 'hello again\n');
    commitAll();
    const r = gate();
    expect(r.workflowFiles).toEqual(['.github/workflows/ci.yml']);
    expect(workflowProposal(readApplied(base, dir).diffText, r)).toBeNull();
    expect(cli('proposal', base).status).toBe(3);
    // Workflow-only files with another refusal reason, or a workflow change next
    // to the gate itself: no proposal either.
    expect(workflowProposal('x', { files: ['.github/workflows/ci.yml'], workflowFiles: ['.github/workflows/ci.yml'], reasons: ['forbidden path: .github/workflows/ci.yml', 'binary file: .github/workflows/ci.yml'] })).toBeNull();
    expect(workflowProposal('x', { files: ['.github/workflows/ci.yml', 'scripts/ci/main-guard-validate.mjs'], workflowFiles: ['.github/workflows/ci.yml'], reasons: ['forbidden path: .github/workflows/ci.yml', 'forbidden path: scripts/ci/main-guard-validate.mjs'] })).toBeNull();
  });

  it('proposes nothing when no workflow file changed (CLI exit 3)', () => {
    write('src/ok.ts', 'hello again\n');
    commitAll();
    expect(gate().workflowFiles).toEqual([]);
    expect(workflowProposal('x', { files: [], workflowFiles: [], reasons: [] })).toBeNull();
    expect(cli('proposal', base).status).toBe(3);
    // Other .github paths stay refused but are not workflow proposals.
    write('.github/CODEOWNERS', '* @x\n');
    commitAll();
    expect(gate().workflowFiles).toEqual([]);
    expect(cli('proposal', base).status).toBe(3);
  });

  it('keeps the diff inside its fence, withholds credentials and caps the size', () => {
    const files = { files: ['.github/workflows/ci.yml'], workflowFiles: ['.github/workflows/ci.yml'], reasons: ['forbidden path: .github/workflows/ci.yml'] };
    const sneaky = '+run: echo ```\n+````\n+@someone <!-- x -->';
    const p = workflowProposal(sneaky, files) as string;
    const fence = '`````';
    expect(p).toContain(`${fence}diff\n${sneaky}\n${fence}\n`);
    const ghp = 'ghp_' + 'a'.repeat(36);
    const withheld = workflowProposal(`+token: ${ghp}`, files) as string;
    expect(withheld).not.toContain(ghp);
    expect(withheld).toMatch(/withheld/);
    const big = workflowProposal('+x\n'.repeat(5000), files) as string;
    expect(big.split('\n').length).toBeLessThan(MAX_TEXT_LINES + 10);
    expect(big).toMatch(/truncated/);
  });
});
