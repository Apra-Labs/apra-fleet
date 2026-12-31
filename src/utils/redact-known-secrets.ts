/**
 * Redact known credential values from free text before it is returned to a
 * caller or logged.
 *
 * Replaces every occurrence of each secret value in its raw form, URL-encoded
 * form, base64 of `user:secret` (for every username supplied), and every
 * shell-escaped form the OS command builders (src/os/*) write it in, with
 * ****. Those escaped forms are built with the SAME escapers the builders use
 * (src/utils/shell-escape.ts), never re-implemented here, so a form actually
 * sent to a member is always a form this module masks. Also redacts any `Authorization` header value (Bearer/Basic) and
 * GitHub-shaped token literals (ghp_/ghs_/... and github_pat_...), which covers
 * a token minted inside a provider's deploy that this module never sees.
 *
 * Out of scope: fragment-aware redaction of wrapped/truncated console output.
 */

import {
  escapeBatchMetachars,
  escapeDoubleQuoted,
  escapeForDoubleQuotes,
  escapePowerShellArgInner,
  escapePrintfBArgInner,
  escapeShellArgInner,
  escapeWindowsArg,
} from './shell-escape.js';

const MASK = '****';
/** Secrets shorter than this are not redacted by value (would mangle text). */
const MIN_SECRET_LENGTH = 4;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function forms(secret: string, usernames: string[]): string[] {
  const out = new Set<string>();
  const add = (v: string | undefined) => { if (v && v.length >= MIN_SECRET_LENGTH) out.add(v); };
  add(secret);
  add(encodeURIComponent(secret));
  // POSIX single quotes (escapeShellArg: httpGetStatusWithBearer, git-bash helper).
  add(escapeShellArgInner(secret));
  // The same twice: a line of the helper script (linux/macos gitCredentialHelperWrite).
  add(escapeShellArgInner(escapeShellArgInner(secret)));
  // POSIX double quotes (ghAuthLogin).
  add(escapeDoubleQuoted(secret));
  add(escapeForDoubleQuotes(secret, false));
  // PowerShell single quotes (windows httpGetStatusWithBearer) and double quotes.
  add(escapePowerShellArgInner(secret));
  add(escapeForDoubleQuotes(secret, true));
  // .bat helper content (windows / git-bash gitCredentialHelperWrite) and its
  // PowerShell / POSIX single-quoted carriers.
  add(escapeBatchMetachars(secret));
  add(escapePowerShellArgInner(escapeBatchMetachars(secret)));
  add(escapePrintfBArgInner(escapeBatchMetachars(secret)));
  // cmd.exe double quotes (windows ghAuthLogin) inside PowerShell single quotes.
  add(escapeWindowsArg(secret));
  add(escapePowerShellArgInner(escapeWindowsArg(secret)));
  for (const u of usernames) {
    add(Buffer.from(`${u}:${secret}`).toString('base64'));
    add(Buffer.from(`:${secret}`).toString('base64'));
  }
  add(Buffer.from(`:${secret}`).toString('base64'));
  add(Buffer.from(secret).toString('base64'));
  return [...out];
}

export function redactKnownSecrets(
  text: string,
  secrets: Array<string | undefined | null>,
  usernames: string[] = [],
): string {
  let out = text;
  const all = new Set<string>();
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= MIN_SECRET_LENGTH) for (const f of forms(s, usernames)) all.add(f);
  }
  // Longest first so a raw value never leaves a partial of a longer form.
  for (const f of [...all].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRegExp(f), 'g'), MASK);
  }
  out = out.replace(/(\bAuthorization\s*[:=]\s*['"]?\s*)(Bearer|Basic|token)(\s+)[^\s'"]+/gi, `$1$2$3${MASK}`);
  out = out.replace(/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/g, `$1$2${MASK}`);
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, MASK);
  return out;
}

/**
 * Every text form of the given secret values that redactKnownSecrets masks
 * (raw, URL-encoded, base64 and each shell-escaped form), longest first. The
 * raw value is included at any non-zero length. Used where the forms must be
 * matched somewhere this module cannot run (a member-side task wrapper).
 */
export function knownSecretForms(secrets: Array<string | undefined | null>): string[] {
  const all = new Set<string>();
  for (const s of secrets) {
    if (typeof s !== 'string' || s.length === 0) continue;
    all.add(s);
    if (s.length >= MIN_SECRET_LENGTH) for (const f of forms(s, [])) all.add(f);
  }
  return [...all].sort((a, b) => b.length - a.length);
}

/**
 * Replace every known form of the given secret values (knownSecretForms) with
 * `mask`. Values only: no header or token-shape rules.
 */
export function redactSecretValues(text: string, secrets: Array<string | undefined | null>, mask = MASK): string {
  let out = text;
  for (const f of knownSecretForms(secrets)) out = out.split(f).join(mask);
  return out;
}

/** Text shapes of well-known token formats; deliberately specific, so ordinary script text does not match. */
const KNOWN_TOKEN_FORMATS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { label: 'GitLab token', re: /\bglpat-[A-Za-z0-9_-]{16,}/ },
  { label: 'API key (sk-)', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { label: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'Slack token', re: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/ },
  { label: 'Atlassian token', re: /\bATATT[A-Za-z0-9_=-]{20,}/ },
  { label: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/ },
  { label: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/ },
];

/**
 * Replaces every match of the known token formats with `mask`, plus a
 * password in a URL and live/test API keys; a PEM private key loses its
 * whole block, not just the header. Best effort: a value of no known shape
 * is caught only by value. Shapes only: no value is
 * needed. Used where text leaves the device (the cloud beads snapshot).
 */
export function redactTokenShapes(text: string, mask = MASK): string {
  let out = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, mask);
  for (const { label, re } of KNOWN_TOKEN_FORMATS) {
    // A JWT start without the rest is taken whole: trying again from each `eyJ` in it takes the square of its length.
    if (label === 'JWT') out = out.replace(/\beyJ(?:[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)?|[A-Za-z0-9_-]{0,7})/g, (m, rest) => (rest ? mask : m));
    else out = out.replace(new RegExp(re.source, 'g'), mask);
  }
  // A password in a URL (scheme://user:password@host) and live/test API keys.
  // Only the last letter of the scheme: a longer look back takes the square of a run of letters.
  out = out.replace(/([a-z0-9+.-]:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${mask}@`);
  out = out.replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, mask);
  return out;
}

/**
 * The label of the first known token format found in `text`, or null. Best
 * effort only: a value of no recognisable shape is not caught. Returns the
 * label, never the match, so a caller can report it without echoing the value.
 */
export function knownTokenFormat(text: string): string | null {
  return KNOWN_TOKEN_FORMATS.find(({ re }) => re.test(text))?.label ?? null;
}
