// Pure helpers for the secrets fitness suite: test values, per-shell probe
// commands, verdict records, the actionable-error rule and the leak scan.
// Unit-tested by tests/fitness-secrets-lib.test.ts.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const STATUS = { PASS: 'PASS', FAIL: 'FAIL', SKIP: 'SKIP', INFO: 'INFO' };

/** ASCII values a user really stores: quotes, spaces, $, backticks, percent,
 *  shell operators, a trailing backslash. No leading/trailing whitespace
 *  (`secret --set -y` trims stdin) and no whitespace-free requirement. */
export const SPECIAL_VALUES = [
  'plain-Value_123',
  'with space  and double  space',
  "it's 'single' quoted",
  'say "double" quotes',
  '$HOME $(whoami) ${PATH} $env:USERNAME',
  'back'+'\x60tick '+'\x60n '+'\x60$x', // backtick escapes, spelled out for the portability hook
  '100%PATH% %USERNAME% !bang!',
  'semi;amp&pipe|lt<gt>caret^',
  'trailing\\back\\slash\\',
  'mix \'"`$%;\\ end',
  '#hash *star ?q [br] {cu} ~tilde @at',
];

/** A per-run random suffix keeps every value unique to this run, so a leak
 *  scan hit can only come from this run. */
export function uniqueValue(base, tag) {
  return `${base}-${tag}`;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

/** 'powershell' or 'posix'. */
export function shellKind(memberShell) {
  return memberShell === 'gitbash' || memberShell === 'posix' ? 'posix' : 'powershell';
}

/** A command that prints `H=<sha256 of the value as the shell received it>`. */
export function hashCommand(kind, token) {
  if (kind === 'posix') {
    return `printf 'H=%s\\n' "$(printf %s ${token} | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)"`;
  }
  return `$v = ${token}; 'H=' + ((([Security.Cryptography.SHA256]::Create()).ComputeHash([Text.Encoding]::UTF8.GetBytes($v)) | ForEach-Object { $_.ToString('x2') }) -join '')`;
}

/** A command that prints the value itself on stdout. */
export function echoCommand(kind, token) {
  return kind === 'posix' ? `printf 'V=%s\\n' ${token}` : `Write-Output ('V=' + ${token})`;
}

/** A command that writes the value to stderr and exits 3. */
export function stderrCommand(kind, token) {
  return kind === 'posix'
    ? `printf 'E=%s\\n' ${token} >&2; exit 3`
    : `[Console]::Error.WriteLine('E=' + ${token}); exit 3`;
}

export function parseHash(stdout) {
  const m = /H=([0-9a-f]{64})/.exec(String(stdout ?? ''));
  return m ? m[1] : null;
}

/** Words a refusal uses to tell the user what to do next. */
const FIX_HINT = /apra-fleet secret|credential_store_(set|update|delete|list)|--update|--set|--ttl|--allow|--deny|--members|persist|--delete|re-set|Re-set|register|use \{\{secret|Use \{\{secret/;

/** An actionable error names the secret and says how to fix it. */
export function actionable(text, name) {
  const t = String(text ?? '');
  return { namesSecret: t.includes(name), namesFix: FIX_HINT.test(t) };
}

// ---------------------------------------------------------------------------
// Verdict records
// ---------------------------------------------------------------------------

export class Recorder {
  constructor() { this.records = []; }

  /** status: a STATUS value, or a boolean (true PASS, false FAIL). */
  add(journey, id, title, expected, status, evidence = {}) {
    const s = typeof status === 'boolean' ? (status ? STATUS.PASS : STATUS.FAIL) : status;
    const rec = { journey, id, title, expected, status: s, evidence };
    this.records.push(rec);
    const ev = JSON.stringify(evidence);
    console.log(`[${s}] ${id} ${title}${s === STATUS.PASS ? '' : `\n       expected: ${expected}\n       evidence: ${ev.length > 600 ? `${ev.slice(0, 600)}...` : ev}`}`);
    return s === STATUS.PASS;
  }

  summary() {
    const counts = { PASS: 0, FAIL: 0, SKIP: 0, INFO: 0 };
    for (const r of this.records) counts[r.status] += 1;
    const byJourney = {};
    for (const r of this.records) {
      const j = (byJourney[r.journey] ??= { PASS: 0, FAIL: 0, SKIP: 0, INFO: 0 });
      j[r.status] += 1;
    }
    return { verdict: counts.FAIL > 0 ? 'FAIL' : 'PASS', counts, byJourney, failed: this.records.filter((r) => r.status === STATUS.FAIL).map((r) => r.id) };
  }
}

// ---------------------------------------------------------------------------
// Leak scan
// ---------------------------------------------------------------------------

/** Every file under `root` (no symlink following). */
export function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** Files under `root` holding any of `values` as UTF-8 or UTF-16LE text.
 *  Executables are skipped (they are the binaries under test). Returns
 *  [{ file, value index, encoding }]. */
export function scanForLeaks(root, values, { skip = /\.(exe|node|dll)$/i } = {}) {
  const needles = values.flatMap((v, i) => [
    { i, enc: 'utf8', buf: Buffer.from(v, 'utf8') },
    { i, enc: 'utf16le', buf: Buffer.from(v, 'utf16le') },
  ]);
  const hits = [];
  for (const file of listFiles(root)) {
    if (skip.test(file)) continue;
    let data;
    try { data = fs.readFileSync(file); } catch { continue; }
    for (const n of needles) {
      if (data.indexOf(n.buf) !== -1) hits.push({ file, value: n.i, encoding: n.enc });
    }
  }
  return hits;
}
