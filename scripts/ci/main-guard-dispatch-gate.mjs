#!/usr/bin/env node
// Decides whether main-guard.yml may dispatch a failed nightly on its
// fix/main-ci-<run id> branch to verify an autofix PR. That run executes the
// fix branch's code: agent-written, gate-passed, but not yet reviewed. The
// gate FAILS CLOSED: it allows a dispatch only for a workflow file named in
// DISPATCH_ALLOWLIST whose DEFAULT-BRANCH copy parses (with a real YAML
// parser) into a shape it fully recognises as harmless:
//
// - a workflow_dispatch trigger;
// - a top-level `permissions` mapping whose every value is read or none, and
//   no job permissions that are anything else;
// - every job's runs-on a label from the exact HOSTED_LABELS list, a list of
//   them, or exactly `${{ matrix.<key> }}` where every
//   value of that key (including `include:` entries) is such a literal; no
//   other expression, runner group or custom (self-hosted) label;
// - no reusable workflow (a job-level `uses`, or any `uses` ending in
//   .yml/.yaml);
// - no `environment` key anywhere (id-token: see the text checks below);
// - outside full-line comments, no `secrets` or `vars` context at all (only
//   the literal `secrets.GITHUB_TOKEN` is tolerated) and no `id-token`: a
//   ${{ }} expression is just a string to the YAML parser, so this is checked
//   on the raw text AND on every decoded key and scalar of the parsed
//   document (YAML escapes such as \u0073ecrets or an escaped line break can
//   hide a word from the raw text, never from its decoded value). A
//   full-line comment still counts when it holds a ${{ }} expression,
//   because GitHub expands those even inside a shell comment.
//
// Anything unparseable or unrecognised refuses; a human then runs the
// workflow after reviewing the PR. Pure functions, tested in
// tests/main-guard-dispatch-gate.test.ts.
//
// Usage:
//   node scripts/ci/main-guard-dispatch-gate.mjs <workflow file>
// Prints [OK] or [REFUSED] <reasons>; exit 0 only when the dispatch may go ahead.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

/** The only workflow files main-guard may ever dispatch on a fix branch. */
export const DISPATCH_ALLOWLIST = Object.freeze(['regression.yml', 'regression-nightly.yml', 'macos-arm-nightly.yml']);

/**
 * The exact GitHub-hosted runner labels accepted. A pattern such as
 * `ubuntu-*` is not enough: a self-hosted runner can carry any custom label,
 * including `ubuntu-gpu` or `macos-fleet`. Add a label here when a nightly
 * needs a new hosted image.
 */
export const HOSTED_LABELS = Object.freeze([
  'ubuntu-latest', 'ubuntu-24.04', 'ubuntu-22.04', 'ubuntu-24.04-arm', 'ubuntu-22.04-arm',
  'windows-latest', 'windows-2025', 'windows-2022', 'windows-11-arm',
  'macos-latest', 'macos-26', 'macos-15', 'macos-14', 'macos-15-intel',
  'macos-latest-large', 'macos-26-large', 'macos-15-large', 'macos-14-large',
  'macos-latest-xlarge', 'macos-26-xlarge', 'macos-15-xlarge', 'macos-14-xlarge',
]);
const HOSTED = { test: (v) => typeof v === 'string' && HOSTED_LABELS.includes(v) };
const MATRIX_REF = /^\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}$/;
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Raw text without full-line comments that cannot expand to anything. */
function codeText(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .filter((l) => !(/^\s*#/.test(l) && !l.includes('${{')))
    .join('\n');
}

/**
 * Why a piece of workflow text reaches the secrets or vars context, or [].
 * Raw YAML drops its comment lines first; a decoded scalar has no YAML
 * comments, so every line of it (a `#` line included) is content.
 */
function contextProblems(text, { raw = false } = {}) {
  const code = (raw ? codeText(text) : String(text)).replace(/\bsecrets\.GITHUB_TOKEN\b/g, '');
  const out = [];
  if (/\bsecrets\b/i.test(code)) out.push('it references the secrets context');
  if (/\bvars\b/i.test(code)) out.push('it references the vars context');
  if (/id-token/i.test(code)) out.push('it mentions id-token');
  return out;
}

/** Every decoded key and string scalar of a parsed value. */
function strings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (isMap(v)) for (const [k, x] of Object.entries(v)) { out.push(k); strings(x, out); }
  return out;
}

/** Every key path in a parsed value that is named `name`. */
function findKey(v, name, at = '', out = []) {
  if (Array.isArray(v)) v.forEach((x, i) => findKey(x, name, `${at}[${i}]`, out));
  else if (isMap(v)) {
    for (const [k, x] of Object.entries(v)) {
      const p = at ? `${at}.${k}` : k;
      if (k === name) out.push(p);
      findKey(x, name, p, out);
    }
  }
  return out;
}

/** Why a permissions value is not read-only, or null. */
function permissionsProblem(p, where) {
  if (!isMap(p)) return `${where} permissions are not a mapping of read/none scopes`;
  const bad = Object.entries(p).filter(([, v]) => v !== 'read' && v !== 'none');
  return bad.length ? `${where} permissions grant more than read: ${bad.map(([k, v]) => `${k}: ${String(v)}`).join(', ')}` : null;
}

/** Why a job's runs-on is not provably GitHub-hosted, or null. */
function runsOnProblem(name, job) {
  const r = job['runs-on'];
  if (typeof r === 'string') {
    if (HOSTED.test(r)) return null;
    const m = MATRIX_REF.exec(r);
    if (!m) return `job ${name} runs-on is not a GitHub-hosted label: ${r}`;
    const matrix = job.strategy?.matrix;
    if (!isMap(matrix)) return `job ${name} runs-on uses a matrix that is not a literal mapping`;
    const key = m[1];
    const values = [];
    if (key in matrix) {
      if (!Array.isArray(matrix[key])) return `job ${name} matrix.${key} is not a literal list`;
      values.push(...matrix[key]);
    }
    if (matrix.include !== undefined) {
      if (!Array.isArray(matrix.include) || !matrix.include.every(isMap)) return `job ${name} matrix include is not a literal list`;
      for (const inc of matrix.include) if (key in inc) values.push(inc[key]);
    }
    if (values.length === 0) return `job ${name} matrix.${key} has no values`;
    const bad = values.filter((v) => typeof v !== 'string' || !HOSTED.test(v));
    return bad.length ? `job ${name} matrix.${key} has a non-GitHub-hosted runner: ${bad.map(String).join(', ')}` : null;
  }
  if (Array.isArray(r) && r.length > 0) {
    const bad = r.filter((v) => typeof v !== 'string' || !HOSTED.test(v));
    return bad.length ? `job ${name} runs-on has a non-GitHub-hosted label: ${bad.map((v) => JSON.stringify(v)).join(', ')}` : null;
  }
  return `job ${name} runs-on is missing or not a GitHub-hosted label`;
}

/**
 * @param {string} text the default-branch workflow file
 * @param {string} file its file name (checked against DISPATCH_ALLOWLIST)
 * @returns {{ok: boolean, reasons: string[]}}
 */
export function checkDispatchable(text, file) {
  const reasons = [];
  const refuse = (r) => ({ ok: false, reasons: [...reasons, r] });
  if (!DISPATCH_ALLOWLIST.includes(basename(String(file ?? '')))) {
    return refuse(`${basename(String(file ?? ''))} is not on the dispatch allowlist (${DISPATCH_ALLOWLIST.join(', ')})`);
  }

  // Contexts that carry secrets or configuration: raw text, since expressions
  // are plain strings to a YAML parser.
  reasons.push(...contextProblems(text, { raw: true }));

  let wf;
  try {
    wf = parse(String(text ?? ''));
  } catch (e) {
    return refuse(`it does not parse as YAML: ${String(e?.message ?? e).split('\n')[0]}`);
  }
  // The same checks over what the parser decoded, escapes resolved.
  for (const str of strings(wf)) reasons.push(...contextProblems(str));
  if (!isMap(wf) || !isMap(wf.jobs) || Object.keys(wf.jobs).length === 0) return refuse('it has no recognisable jobs mapping');

  const on = wf.on;
  const dispatchable = on === 'workflow_dispatch' || (Array.isArray(on) && on.includes('workflow_dispatch')) || (isMap(on) && 'workflow_dispatch' in on);
  if (!dispatchable) reasons.push('it has no workflow_dispatch trigger');

  if (!('permissions' in wf)) reasons.push('it has no top-level permissions block (the run would get the repository default token permissions)');
  else {
    const p = permissionsProblem(wf.permissions, 'top-level');
    if (p) reasons.push(p);
  }

  if (findKey(wf, 'environment').length > 0) reasons.push(`it uses an environment (${findKey(wf, 'environment').join(', ')})`);

  for (const [name, job] of Object.entries(wf.jobs)) {
    if (!isMap(job)) { reasons.push(`job ${name} is not a mapping`); continue; }
    if ('uses' in job) { reasons.push(`job ${name} calls a reusable workflow`); continue; }
    if ('permissions' in job) {
      const p = permissionsProblem(job.permissions, `job ${name}`);
      if (p) reasons.push(p);
    }
    const r = runsOnProblem(name, job);
    if (r) reasons.push(r);
    if (job.steps !== undefined && !Array.isArray(job.steps)) reasons.push(`job ${name} steps are not a list`);
    for (const step of Array.isArray(job.steps) ? job.steps : []) {
      if (!isMap(step)) { reasons.push(`job ${name} has a step that is not a mapping`); continue; }
      if (typeof step.uses === 'string' && /\.ya?ml(@|$)/i.test(step.uses)) reasons.push(`job ${name} has a step that uses a workflow file: ${step.uses}`);
      else if (step.uses !== undefined && typeof step.uses !== 'string') reasons.push(`job ${name} has a step with a non-literal uses`);
    }
  }
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error('usage: main-guard-dispatch-gate.mjs <workflow file>'); process.exit(2); }
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { console.log('[REFUSED] the workflow file cannot be read'); process.exit(1); }
  const r = checkDispatchable(text, file);
  console.log(r.ok ? '[OK] safe to dispatch on an unreviewed branch' : `[REFUSED] ${r.reasons.join('; ')}`);
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
