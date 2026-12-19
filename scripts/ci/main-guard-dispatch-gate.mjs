#!/usr/bin/env node
// Decides whether main-guard.yml may dispatch a failed nightly on its
// fix/main-ci-<run id> branch to verify an autofix PR. That run executes the
// fix branch's code: agent-written, gate-passed, but not yet reviewed. So the
// dispatch is automatic only when the DEFAULT-BRANCH copy of the workflow
// gives that code nothing worth stealing or abusing: no secrets (other than
// GITHUB_TOKEN), no `secrets: inherit`, no environment, no OIDC token, no
// write permission and no self-hosted runner. Anything else is refused and a
// human gets the command to run after reviewing the PR.
//
// The check is textual and deliberately conservative: a match anywhere
// (including a quoted string) refuses. Full-line YAML comments are ignored
// unless they hold a ${{ }} expression, which GitHub expands even inside a
// shell comment. Pure function, tested in tests/main-guard-dispatch-gate.test.ts.
//
// Usage:
//   node scripts/ci/main-guard-dispatch-gate.mjs <workflow file>
// Prints [OK] or [REFUSED] <reasons>; exit 0 when the dispatch may go ahead.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Drops full-line comments that cannot expand to anything. */
function withoutComments(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .filter((l) => !(/^\s*#/.test(l) && !l.includes('${{')))
    .join('\n');
}

/**
 * @param {string} text the workflow file
 * @returns {{ok: boolean, reasons: string[]}}
 */
export function checkDispatchable(text) {
  const t = withoutComments(text);
  const reasons = [];
  if (!/^\s*workflow_dispatch\s*:/m.test(t)) reasons.push('it has no workflow_dispatch trigger');
  const named = [...t.matchAll(/\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]).filter((n) => n.toUpperCase() !== 'GITHUB_TOKEN');
  if (named.length > 0) reasons.push(`it uses secrets: ${[...new Set(named)].join(', ')}`);
  if (/\bsecrets\s*\[/.test(t)) reasons.push('it reads secrets by computed name');
  if (/\bsecrets\s*:\s*inherit\b/.test(t)) reasons.push('it passes secrets: inherit');
  if (/^\s*environment\s*:/m.test(t)) reasons.push('it uses a deployment environment');
  if (/\bid-token\s*:/.test(t)) reasons.push('it can request an OIDC id-token');
  if (/^\s*(permissions\s*:\s*)?[A-Za-z-]+\s*:\s*write\b/m.test(t) || /\bwrite-all\b/.test(t)) reasons.push('it grants a write permission');
  if (/self-hosted/i.test(t)) reasons.push('it can run on a self-hosted runner');
  return { ok: reasons.length === 0, reasons };
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error('usage: main-guard-dispatch-gate.mjs <workflow file>'); process.exit(2); }
  const r = checkDispatchable(readFileSync(file, 'utf8'));
  console.log(r.ok ? '[OK] safe to dispatch on an unreviewed branch' : `[REFUSED] ${r.reasons.join('; ')}`);
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
