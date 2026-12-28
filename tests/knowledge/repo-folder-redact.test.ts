import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { MAX_REPO_FOLDER_LENGTH, redactRepoFolder, redactUserInfo } from '../../src/services/knowledge/repo-folder-redact.js';
import { selectRepoFolder, RepoFolderError } from '../../src/services/knowledge/repo-folder-selection.js';
import { requestedRepoFolder } from '../../src/services/knowledge/kb-repo-folder-input.js';
import { formatKbCallLine } from '../../src/services/knowledge/kb-call-log.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// Credentials typed into repo_folder: redactUserInfo on every platform form
// (literal inputs, never built with path.resolve), and selectRepoFolder
// refusing a URL before it resolves anything. Real git repository, no mocks.

const USER = 'bob';
const SECRET = 'NOT_A_REAL_KEY';

describe('redactUserInfo forms', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it.each([
    ['posix form', `https://${USER}:${SECRET}@example.test/widgets.git`, 'https://example.test/widgets.git'],
    ['single-slash form', `https:/${USER}:${SECRET}@example.test/widgets.git`, 'https:/example.test/widgets.git'],
    ['Windows backslash form', `C:\\r\\https:\\${USER}:${SECRET}@example.test\\widgets.git`, 'C:\\r\\https:\\example.test\\widgets.git'],
  ])('%s drops the user name and password', (_name, input, expected) => {
    const out = redactUserInfo(input);
    expect(out).toBe(expected);
    expect(out).not.toContain(USER);
    expect(out).not.toContain(SECRET);
  });

  it.each([
    ['a slash', 'NOT/A_REAL_KEY'],
    ['a question mark', 'NOT?A_REAL_KEY'],
    ['a hash', 'NOT#A_REAL_KEY'],
    ['a quote', 'NOT"A_REAL_KEY'],
    ['an at-sign', 'NOT@A_REAL_KEY'],
  ])('a password holding %s leaves no fragment', (_name, password) => {
    const out = redactUserInfo(`https://${USER}:${password}@example.test/w.git`);
    expect(out).toBe('https://example.test/w.git');
    for (const fragment of ['NOT', 'A_REAL_KEY', USER]) expect(out).not.toContain(fragment);
  });

  it.each([
    ['a folder name holding an at-sign', 'team@x/widgets'],
    ['a Windows drive path', 'C:\\work\\widgets'],
    ['a plain relative folder', 'widgets/src'],
    ['a URL without user info', 'https://example.test/widgets.git'],
  ])('%s comes back unchanged', (_name, input) => {
    expect(redactUserInfo(input)).toBe(input);
  });
});

describe('a URL in repo_folder is refused before resolving', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let scratch = '';
  let parent = '';

  beforeAll(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-folder-redact-')));
    parent = path.join(scratch, 'parent');
    const widgets = path.join(parent, 'widgets');
    fs.mkdirSync(widgets, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: widgets, stdio: 'ignore' });
  }, GIT_HEAVY_TIMEOUT_MS);

  afterAll(() => {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  const url = `https://${USER}:NOT/A_REAL_KEY@example.test/w.git`;

  function refusal(repoFolder: string): RepoFolderError {
    try {
      selectRepoFolder([parent], repoFolder);
    } catch (e) {
      if (e instanceof RepoFolderError) return e;
      throw e;
    }
    throw new Error('expected a RepoFolderError');
  }

  it('throws E-REPO-FOLDER-INVALID saying a URL is not a folder, with no path and no password', () => {
    const err = refusal(url);
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toContain('a URL is not a folder');
    expect(err.message).toContain('https://example.test/w.git');
    expect(err.message).not.toContain(parent);
    expect(err.message).not.toContain(scratch);
    for (const fragment of [USER, 'NOT', 'A_REAL_KEY']) expect(err.message).not.toContain(fragment);
  });

  it.each([
    ['scp-like', `${USER}:${SECRET}@example.test:org/w.git`, 'example.test:org/w.git'],
    ['network-path', `//${USER}:${SECRET}@example.test/w.git`, '//example.test/w.git'],
    ['one-letter user', `b:${SECRET}@example.test:org/w.git`, 'example.test:org/w.git'],
  ])('a user name and password without a scheme (%s) is refused unquoted and logged redacted', (_name, value, logged) => {
    const err = refusal(value);
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toContain('user name and password');
    expect(err.message).not.toContain(SECRET);
    expect(err.message).not.toContain('example.test');
    const line = formatKbCallLine({
      toolName: 'kb_query', input: { query: 'q', repo_folder: value },
      caller: { session: 'full', origin: 'agent' }, error: err, elapsedMs: 1,
    });
    expect(line).toContain(`repo_folder="${logged}"`);
    expect(line).not.toContain(SECRET);
  });

  it.each(['widgets', 'user@home/widgets', 'C:\\work\\a@b', 'C:/work/a@b', '/home/bob/a:b@c', './a:b@c'])(
    'the folder path %s is not taken for a user name and password', (value) => {
      expect(redactRepoFolder(value)).toBe(value);
      expect(refusal(`${value}-missing`).message).not.toContain('user name and password');
    });

  it('a one-letter drive prefix is not a scheme, so it is not refused as a URL', () => {
    const err = refusal('C://nowhere-at-all');
    expect(err.message).not.toContain('a URL is not a folder');
  });

  it('the kb call log line holds only the redacted URL', () => {
    const line = formatKbCallLine({
      toolName: 'kb_query',
      input: { query: 'q', repo_folder: url },
      caller: { session: 'full', origin: 'agent' },
      error: refusal(url),
      elapsedMs: 1,
    });
    expect(line).toContain('repo_folder="https://example.test/w.git"');
    for (const fragment of [USER, 'NOT', 'A_REAL_KEY']) expect(line).not.toContain(fragment);
  });
});

describe('a repo_folder longer than the limit', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  const logLineOf = (repoFolder: string) => formatKbCallLine({
    toolName: 'kb_list', input: { repo_folder: repoFolder },
    caller: { session: 'full', origin: 'agent' }, error: new Error('E-X'), elapsedMs: 1,
  });

  it('is logged by its length only, without matching it', () => {
    const start = performance.now();
    const line = logLineOf('q'.repeat(200_000));
    expect(performance.now() - start).toBeLessThan(1000);
    expect(line).toContain('repo_folder="(200000 characters, not shown)"');
    expect(line).not.toContain('qqqq');
  });

  it('the limit itself is accepted; one character more is refused', () => {
    const longest = 'q'.repeat(MAX_REPO_FOLDER_LENGTH);
    expect(requestedRepoFolder('kb_query', { repo_folder: longest }, false)).toBe(longest);
    expect(redactRepoFolder(longest)).toBe(longest);
    expect(() => requestedRepoFolder('kb_query', { repo_folder: longest + 'q' }, false))
      .toThrow(/^E-REPO-FOLDER-INVALID: .* of 4097 characters; the longest accepted is 4096/);
  });
});
