/**
 * Static lint: a tests/knowledge/*.test.ts file that spawns git must give
 * every top-level describe an explicit timeout >= 30_000 ms, and every
 * beforeAll/beforeEach/afterAll/afterEach hook an explicit timeout argument
 * (a describe-level timeout does NOT cover hooks). git is slow on Windows CI,
 * so these suites state their floor whatever vitest.config.ts sets.
 *
 * Detection rule (documented here, shared with the fix that added the
 * timeouts): a file "spawns git" when its text contains
 *   - execFileSync / spawnSync / execSync / spawn / execFile / exec called
 *     with 'git' (or a string starting with git) as the command, or
 *   - commitWorkTree (tests/helpers/commit-work-tree.ts runs git).
 * A mere mention of "git" (e.g. content_hash_type: 'git') does not count, so
 * HTTP-only tests are not flagged.
 *
 * Accepted timeout forms: a numeric literal >= 30000 (underscores allowed)
 * or the shared GIT_HEAVY_TIMEOUT_MS constant (tests/helpers/git-timeout.ts).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { GIT_HEAVY_TIMEOUT_MS } from './helpers/git-timeout.js';

const KNOWLEDGE_DIR = path.join(__dirname, 'knowledge');
const MIN_TIMEOUT_MS = 30_000;
const BS = String.fromCharCode(92);

export function spawnsGit(src: string): boolean {
  return /\b(execFileSync|spawnSync|execSync|spawn|execFile|exec)\(\s*[`'"]git[ '"`]/.test(src) || /\bcommitWorkTree\b/.test(src);
}

interface Call { commas: number[]; close: number }

function skipTemplate(s: string, i: number): number {
  i++;
  while (s[i] !== '`') {
    if (s[i] === BS) { i += 2; continue; }
    if (s[i] === '$' && s[i + 1] === '{') { i = scanCall(s, i + 2).close + 1; continue; }
    i++;
  }
  return i;
}

// Scan from just after an opening paren to its matching close, recording the
// depth-1 commas. Aware of strings, template literals, comments and regexes.
function scanCall(s: string, i: number): Call {
  let depth = 1;
  const commas: number[] = [];
  for (; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1];
    if (c === '/' && n === '/') { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e; continue; }
    if (c === '/' && n === '*') { i = s.indexOf('*/', i) + 1; continue; }
    if (c === "'" || c === '"') { i++; while (s[i] !== c) { if (s[i] === BS) i++; i++; } continue; }
    if (c === '`') { i = skipTemplate(s, i); continue; }
    if (c === '/') {
      let k = i - 1;
      while (k >= 0 && /\s/.test(s[k])) k--;
      if (k < 0 || '(,=:[!&|?{};'.includes(s[k])) {
        i++;
        let inClass = false;
        while (!(s[i] === '/' && !inClass)) {
          if (s[i] === BS) i++;
          else if (s[i] === '[') inClass = true;
          else if (s[i] === ']') inClass = false;
          i++;
        }
        continue;
      }
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return { commas, close: i }; }
    else if (c === ',' && depth === 1) commas.push(i);
  }
  throw new Error('unbalanced call');
}

function argsOf(s: string, start: number, call: Call): string[] {
  const out: string[] = [];
  let prev = start;
  for (const c of call.commas) { out.push(s.slice(prev, c)); prev = c + 1; }
  out.push(s.slice(prev, call.close));
  return out.map((a) => a.trim());
}

function timeoutOk(text: string): boolean {
  if (/\bGIT_HEAVY_TIMEOUT_MS\b/.test(text)) return true;
  const m = /timeout\s*:\s*([0-9_]+)/.exec(text) ?? /^([0-9_]+)$/.exec(text);
  return !!m && Number(m[1].replace(/_/g, '')) >= MIN_TIMEOUT_MS;
}

/** Returns one message per violation in a git-spawning source text. */
export function findTimeoutViolations(src: string): string[] {
  const text = src.replace(/\r\n/g, '\n');
  const out: string[] = [];
  const lineOf = (idx: number): number => text.slice(0, idx).split('\n').length;

  const reD = /^describe((?:\.skipIf\([^\n]*?\)|\.each\(\[[^\n]*?\] as const\))?)\(/gm;
  let m: RegExpExecArray | null;
  while ((m = reD.exec(text))) {
    const start = m.index + m[0].length;
    const args = argsOf(text, start, scanCall(text, start));
    // describe(name, options, fn): the options object is the second argument.
    if (args.length < 3 || !timeoutOk(args[1])) {
      out.push(`line ${lineOf(m.index)}: top-level describe has no timeout >= ${MIN_TIMEOUT_MS}`);
    }
  }

  const reH = /\b(beforeAll|beforeEach|afterAll|afterEach)\(/g;
  while ((m = reH.exec(text))) {
    const start = m.index + m[0].length;
    const args = argsOf(text, start, scanCall(text, start));
    if (args.length < 2 || !timeoutOk(args[args.length - 1])) {
      out.push(`line ${lineOf(m.index)}: ${m[1]} hook has no timeout argument >= ${MIN_TIMEOUT_MS}`);
    }
  }
  return out;
}

describe('knowledge tests that spawn git carry an explicit timeout', () => {
  it('the shared constant is at least the minimum', () => {
    expect(GIT_HEAVY_TIMEOUT_MS).toBeGreaterThanOrEqual(MIN_TIMEOUT_MS);
  });

  it('every git-spawning tests/knowledge file has timeouts on its top-level describes and hooks', () => {
    const files = fs.readdirSync(KNOWLEDGE_DIR).filter((f) => f.endsWith('.test.ts')).sort();
    const failures: string[] = [];
    let gitFiles = 0;
    for (const f of files) {
      const src = fs.readFileSync(path.join(KNOWLEDGE_DIR, f), 'utf8');
      if (!spawnsGit(src)) continue;
      gitFiles++;
      for (const v of findTimeoutViolations(src)) failures.push(`tests/knowledge/${f}: ${v}`);
    }
    expect(gitFiles).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  });

  it('detector: a git-spawning describe without a timeout is flagged, with one is not', () => {
    const bare = `import { execFileSync } from 'node:child_process';\ndescribe('x', () => {\n  it('y', () => { execFileSync('git', ['init']); });\n});\n`;
    expect(spawnsGit(bare)).toBe(true);
    expect(findTimeoutViolations(bare)).toHaveLength(1);
    const ok = bare.replace(`'x', () =>`, `'x', { timeout: 30_000 }, () =>`);
    expect(findTimeoutViolations(ok)).toEqual([]);
    const short = bare.replace(`'x', () =>`, `'x', { timeout: 5_000 }, () =>`);
    expect(findTimeoutViolations(short)).toHaveLength(1);
    const hook = `describe('x', { timeout: 30_000 }, () => {\n  beforeEach(() => {\n    commitWorkTree(d);\n  });\n});\n`;
    expect(findTimeoutViolations(hook)).toHaveLength(1);
    expect(findTimeoutViolations(hook.replace('  });\n});', '  }, GIT_HEAVY_TIMEOUT_MS);\n});'))).toEqual([]);
  });

  it('detector: an HTTP-only file that never spawns git is not flagged', () => {
    const http = `describe('http', () => {\n  it('z', async () => { const meta = { content_hash_type: 'git' }; await fetch(url); });\n});\n`;
    expect(spawnsGit(http)).toBe(false);
  });
});
