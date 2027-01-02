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
 * Pieces of a longer secret are masked too (redactSecretPieces): a PowerShell
 * error repeats the command cut with "..." or wrapped.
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
  // A JSON string: a line break or a quote in the value is escaped there.
  add(JSON.stringify(secret).slice(1, -1));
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

/** A shorter secret loses no pieces from inside it (too close to ordinary words): only
 *  the whole value, also when it is wrapped, and its start or end right next to a cut. */
const PIECES_MIN_SECRET = 16;
/** The shortest piece masked, and the same for a plain word or number. */
const PIECE = 8;
const WORD_PIECE = 12;
/** The same right next to a cut, where the start or the end of a secret shows. */
const CUT_PIECE = 4;
const CUT_WORD_PIECE = 8;
/** The most characters a cut mark takes up. */
const CUT_MARK_MAX = 3;
/** The shortest secret, or password inside a longer one (a URL, a connection string),
 *  whose start or end is masked next to a cut. */
const PASSWORD_MIN = 8;

const ANSI = String.raw`(?:\x1b|_x001B_)\[[0-9;?]*[A-Za-z]`;
// The lookbehind starts a run of spaces once: without it, a long run without a
// line end takes the square of its length.
const LINE_END = String.raw`(?<![ \t])[ \t]*(?:\r?\n|(?:_x000D_)?_x000A_(?:</S>\s*<S S="\w+">)?)`;
/** What a wrap or a colour puts in the middle of a value. */
const WRAP = String.raw`${LINE_END}[ \t]*|${ANSI}`;
/** The same, with the "+ " or "     | " that starts a line of an error. */
const WRAP_GUTTER = String.raw`${LINE_END}(?:${ANSI}|[ \t])*(?:\d{1,9}[ \t]*)?[+|](?:${ANSI})*[ \t]|${WRAP}`;

/**
 * What a PowerShell error prints: its record lines (5.1), its "Line |" block
 * and red (7), CategoryView, and the CLIXML that -EncodedCommand writes.
 */
const POWERSHELL_ERROR = /CategoryInfo|FullyQualifiedErrorId|#< CLIXML|<S S="Error">|(?:^|[\nm])Line \||At line:\d+ char:\d+|\n\+ +~|\], \w{0,80}Exception\b|is not\s{1,4}recognized as|(?:\x1b|_x001B_)\[31;1m/;

/**
 * What a shell prints when it cannot run a command. After a quoting mistake the
 * "command" is a piece of the value: X=''abc;def'' makes bash look for "def".
 * bash, sh and dash, zsh, fish, cmd.exe.
 */
const SHELL_ERROR = /\bline \d+: |\bnot found\b|No such file or directory|syntax error|parse error|unexpected (?:EOF|end of file|token)|unterminated quoted|unmatched ["'`]|bad substitution|event not found|no matches found|Unknown command|Permission denied|is a directory|cannot find the path|is not recognized as an internal or external command|was unexpected at this time/i;

/**
 * True when a command's output may repeat the command in pieces: PowerShell
 * errors do. 5.1 cuts the excerpt with "..." and shortens the target in the
 * middle, 7 cuts with a lone ".", and both wrap at the console width. Any
 * failure and any stderr counts, because an error's look depends on settings
 * and language; the output of a success only with a mark of such an error
 * or of a shell's (`cmd 2>&1 | tail` succeeds whatever cmd did).
 */
export function mayRepeatCommand(result: { code: number; stdout?: string; stderr?: string }): boolean {
  return result.code !== 0 || !!result.stderr || POWERSHELL_ERROR.test(result.stdout ?? '') || SHELL_ERROR.test(result.stdout ?? '');
}

/** One secret prepared for the search: made once, then kept in memory. */
interface PreparedSecret {
  /** Spellings under PIECES_MIN_SECRET characters, found as a whole across wraps. */
  short: string[];
  /** Its starts and ends that may show next to a cut, longest first. */
  starts: string[];
  ends: string[];
  /** Every piece of PIECE and WORD_PIECE characters worth masking. */
  pieces: Set<string>;
  /** 1 for the first two characters of a piece (pairKey), so most positions need no lookup. */
  heads: Uint8Array;
  /** The CUT_PIECE characters next to the cut, of every start and end. */
  beforeCut: Set<string>;
  afterCut: Set<string>;
}

const PREPARED_MAX = 32;
const PREPARED_IDLE_MS = 10 * 60_000;
const prepared = new Map<string, { secret: PreparedSecret | null; usedAt: number }>();
let preparedTimer: ReturnType<typeof setInterval> | undefined;

const pairKey = (a: number, b: number) => ((a & 255) << 8) | (b & 255);
/** A word or a number, with at most one separator on each side. */
const plain = (s: string) => /^[-_. ]?(?:[A-Z]?[a-z]+|[A-Z]+|\d+)[-_. ]?$/.test(s);
/** What every token of a kind starts with; it is no secret. */
const PUBLIC_START = /^(?:github_pat_|gh[pousr]_|glpat-|sk-ant-[a-z]{3}\d\d-|sk-proj-|xox[a-z]-)(?=[\s\S]{8})/;
const worthMasking = (s: string) => new Set(s).size > 2; // not a ruler line or zeros

/** Names in a connection string or JSON whose value is no secret. */
const HARMLESS_NAME = /^(?:server|data source|addr(?:ess)?|host(?:name)?|port|region|location|database|db(?:name)?|initial catalog|user|user[ _]?(?:id|name)|uid|e?mail|client[_-]?(?:id|email)|project[_-]?id|tenant[_-]?id|account[_-]?name|name|type|driver|provider|encrypt|\w*(?:endpoint|domain|timeout)|endpointsuffix|defaultendpointsprotocol)$/i;

/** The same for a value that is a URL; under any other name a URL may hold a password or a key. */
const HARMLESS_URL_NAME = /^(?:auth_uri|token_uri|\w+_cert_url)$/i;
const SWITCH_VALUE = /^(?:yes|no|true|false|on|off|sspi|\d{1,3})$/i;
const isHarmless = (name: string, value: string) => (value.includes('://') ? HARMLESS_URL_NAME : HARMLESS_NAME).test(name);

/**
 * The parts of a secret worth masking in pieces. Left out, so that ordinary
 * output stays readable: the scheme and host of a URL, the header lines of a
 * PEM key, and what a harmless name holds in JSON and in a list of name=value.
 */
function sensitiveParts(secret: string): string[] {
  const s = secret.trim();
  const longEnough = (v: string) => v.length >= PASSWORD_MIN;
  if (/^[{[]/.test(s)) {
    try {
      const values: string[] = [];
      const walk = (v: unknown, name: string): void => {
        if (typeof v === 'string') { if (longEnough(v) && !isHarmless(name, v)) values.push(...sensitiveParts(v)); }
        else if (Array.isArray(v)) v.forEach((x) => walk(x, name));
        else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => walk(x, k));
      };
      walk(JSON.parse(s), '');
      if (values.length > 0) return values;
    } catch { /* not JSON */ }
  }
  const url = /^[a-z][a-z0-9+.-]*:\/\/([\s\S]*)$/i.exec(s);
  if (url) {
    // A user part starts before the first "/": "user@" or "user:pass" (not
    // "host:port"). It ends at the last "@", because a password may hold a raw
    // "@", "/" or "?"; the first "@" is where the rest may start already.
    const after = url[1].replace(/^\[[^\]]*\]/, ''); // an IPv6 host
    const first = /^[^/?#]*/.exec(after)![0];
    const query = after.search(/[?#]/);
    let at = -1;
    const token = !/[@:.]/.test(first); // no host: "TOK/EN@host", or a local name
    if (token || first.includes('@') || /:(?!\d*$)/.test(first)) {
      at = (query < 0 ? after : after.slice(0, query)).lastIndexOf('@');
      if (at < 0) at = after.lastIndexOf('@');
    }
    const user = after.slice(0, Math.max(at, 0));
    const rest = after.slice(at < 0 ? 0 : after.indexOf('@') + 1).replace(/^[^/?#]*/, '');
    const parts = [user, user.slice(user.indexOf(':') + 1), rest, ...(token ? [after.slice(first.length)] : [])];
    return parts.filter((v, i) => v.length >= (i === 2 && user ? PIECES_MIN_SECRET : PASSWORD_MIN));
  }
  const pairs = s.split(';').filter((v) => v.trim() !== '');
  if (pairs.length > 1 && pairs.every((v) => v.indexOf('=') > 0)) {
    const values = pairs
      .map((v) => [v.slice(0, v.indexOf('=')).trim(), v.slice(v.indexOf('=') + 1).trim()])
      .filter(([name, v]) => v !== '' && !SWITCH_VALUE.test(v) && !isHarmless(name, v))
      // A short value is found together with its name.
      .flatMap(([name, v]) => (v.includes('://') ? sensitiveParts(v) : [longEnough(v) ? v : `${name}=${v}`]))
      .filter(longEnough);
    if (values.length > 0) return values;
  }
  return [s.replace(/-----(?:BEGIN|END) [A-Z0-9 ]+-----/g, '')];
}

/** Every spelling of a secret that is looked for in pieces, without line breaks;
 *  none for a secret under PASSWORD_MIN characters. */
export function secretPieceSpellings(secret: string): string[] {
  const spellings = new Set<string>();
  if (secret.length < PASSWORD_MIN) return [];
  for (const part of secret.length < PIECES_MIN_SECRET ? [secret] : sensitiveParts(secret)) {
    const xml = part.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    for (const f of [...forms(part, []), Buffer.from(secret).toString('base64'), JSON.stringify(part).slice(1, -1), xml]) {
      const flat = f.replace(/[ \t]*\r?\n[ \t]*/g, '').replace(PUBLIC_START, '');
      if (flat.length >= PASSWORD_MIN) spellings.add(flat);
    }
  }
  return [...spellings];
}

/**
 * What a cut can leave of these spellings right before it (starts) and right
 * after it (ends), longest first. A start or end that holds a masked piece is
 * left out. A plain word or number counts from CUT_WORD_PIECE characters.
 */
export function cutSecretEnds(spellings: string[]): { starts: string[]; ends: string[] } {
  const starts = new Set<string>();
  const ends = new Set<string>();
  const show = (s: string) => worthMasking(s) && (!plain(s) || s.length >= CUT_WORD_PIECE);
  for (const f of spellings) {
    const longest = f.length < PIECES_MIN_SECRET ? f.length - 1 : WORD_PIECE - 1;
    for (let n = longest; n >= CUT_PIECE; n--) {
      if (show(f.slice(0, n))) starts.add(f.slice(0, n));
      if (show(f.slice(-n))) ends.add(f.slice(-n));
    }
  }
  const longestFirst = (a: string, b: string) => b.length - a.length;
  return { starts: [...starts].sort(longestFirst), ends: [...ends].sort(longestFirst) };
}

function prepareSecret(secret: string): PreparedSecret | null {
  const spellings = secretPieceSpellings(secret);
  if (spellings.length === 0) return null;
  const { starts, ends } = cutSecretEnds(spellings);
  const pieces = new Set<string>();
  const heads = new Uint8Array(65536);
  for (const f of spellings) {
    if (f.length < PIECES_MIN_SECRET) continue;
    for (let i = 0; i + PIECE <= f.length; i++) {
      let piece = f.slice(i, i + PIECE);
      if (plain(piece) || !worthMasking(piece)) {
        // Only here is the longer piece ever looked up.
        piece = f.slice(i, i + WORD_PIECE);
        if (piece.length < WORD_PIECE || !worthMasking(piece)) continue;
      }
      pieces.add(piece);
      heads[pairKey(piece.charCodeAt(0), piece.charCodeAt(1))] = 1;
    }
  }
  return {
    short: spellings.filter((f) => f.length < PIECES_MIN_SECRET), starts, ends, pieces, heads,
    beforeCut: new Set(starts.map((v) => v.slice(-CUT_PIECE))), afterCut: new Set(ends.map((v) => v.slice(0, CUT_PIECE))),
  };
}

/** The prepared secret, from memory when it was used in the last
 *  PREPARED_IDLE_MS; each is dropped a minute at most after that. */
function preparedSecret(value: string): PreparedSecret | null {
  const secret = prepared.has(value) ? prepared.get(value)!.secret : prepareSecret(value);
  prepared.delete(value);
  prepared.set(value, { secret, usedAt: Date.now() }); // last used, last out
  if (prepared.size > PREPARED_MAX) prepared.delete(prepared.keys().next().value!);
  if (preparedTimer === undefined) {
    preparedTimer = setInterval(() => {
      for (const [k, v] of prepared) if (Date.now() - v.usedAt > PREPARED_IDLE_MS) prepared.delete(k);
      if (prepared.size === 0) { clearInterval(preparedTimer); preparedTimer = undefined; }
    }, 60_000);
    preparedTimer.unref?.();
  }
  return secret;
}

/**
 * Masks the pieces of the given secrets that are left when an error repeats a
 * command cut or wrapped (mayRepeatCommand), which a whole-value match misses.
 * Pass only the secrets the command used. A secret under PASSWORD_MIN
 * characters is left alone, and see PIECES_MIN_SECRET.
 */
export function redactSecretPieces(text: string, secrets: Array<string | undefined | null>, mask = MASK): { text: string; count: number } {
  const search = [...new Set(secrets)]
    .filter((s): s is string => typeof s === 'string' && s.length >= PASSWORD_MIN)
    .map(preparedSecret)
    .filter((p): p is PreparedSecret => p !== null);
  if (search.length === 0 || text.length < CUT_PIECE) return { text, count: 0 };

  // One pass for all secrets together.
  const heads = search.length === 1 ? search[0].heads : new Uint8Array(65536);
  if (search.length > 1) for (const p of search) for (let i = 0; i < heads.length; i++) heads[i] |= p.heads[i];
  // Worth its cost for a long text only.
  const merged = search.length > 1 && text.length > 200_000 ? new Set(search.flatMap((p) => [...p.pieces])) : undefined;
  const isPiece = (v: string) => (merged ? merged.has(v) : search.some((p) => p.pieces.has(v)));

  const spans: Array<[number, number]> = [];
  const scan = (noise: string) => {
    // The text without wraps, and where each of its characters was.
    const at = new Uint32Array(text.length);
    const kept: string[] = [];
    let size = 0;
    let from = 0;
    const keep = (to: number) => {
      kept.push(text.slice(from, to));
      for (let i = from; i < to; i++) at[size++] = i;
    };
    for (const m of text.matchAll(new RegExp(noise, 'g'))) { keep(m.index); from = m.index + m[0].length; }
    keep(text.length);
    const flat = kept.join('');
    const mark = (a: number, b: number) => spans.push([at[a], at[b - 1] + 1]);

    const runs: Array<[number, number]> = []; // what the pieces cover, without overlaps
    let run: [number, number] | undefined;
    let next = flat.charCodeAt(0);
    for (let i = 0; i + PIECE <= size; i++) {
      const here = next;
      next = flat.charCodeAt(i + 1);
      if (!heads[pairKey(here, next)]) continue;
      const n = isPiece(flat.slice(i, i + PIECE)) ? PIECE : isPiece(flat.slice(i, i + WORD_PIECE)) ? WORD_PIECE : 0;
      if (n === 0) continue;
      if (run && i <= run[1]) run[1] = Math.max(run[1], i + n);
      else runs.push(run = [i, i + n]);
    }
    for (const [a, b] of runs) mark(a, b);
    for (const f of search.flatMap((p) => p.short)) {
      for (let i = flat.indexOf(f); i >= 0; i = flat.indexOf(f, i + f.length)) mark(i, i + f.length);
    }
    // The few characters of a secret left right before or after a cut.
    const maskAround = (start: number, end: number) => {
      if (start < 0) return;
      const before = flat.slice(Math.max(0, start - CUT_PIECE), start);
      const after = flat.slice(end, end + CUT_PIECE);
      for (const p of search) {
        const a = p.beforeCut.has(before) && p.starts.find((v) => v.length <= start && flat.startsWith(v, start - v.length));
        if (a) mark(start - a.length, start);
        const b = p.afterCut.has(after) && p.ends.find((v) => flat.startsWith(v, end));
        if (b) mark(end, end + b.length);
      }
    };
    for (const cut of flat.matchAll(/ ?(?:\.{3,}|\u2026) ?|(?<=\| ?| )\. /g)) maskAround(cut.index, cut.index + cut[0].length);
    // A value shortened in the middle, whatever the mark looks like: the
    // console's code page can turn it into other characters.
    for (const [a, b] of runs) {
      for (let gap = 1; gap <= CUT_MARK_MAX; gap++) { maskAround(a - gap, a); maskAround(b, b + gap); }
    }
  };
  scan(WRAP);
  // A second time without the line starts; not only so, because a wrapped
  // value may itself go on with a "+".
  scan(WRAP_GUTTER);
  if (spans.length === 0) return { text, count: 0 };

  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let last = 0;
  let count = 0;
  for (let i = 0; i < spans.length;) {
    const start = spans[i][0];
    let end = spans[i][1];
    while (++i < spans.length && spans[i][0] <= end) end = Math.max(end, spans[i][1]);
    out += text.slice(last, start) + mask;
    last = end;
    count += 1;
  }
  return { text: out + text.slice(last), count };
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
  out = redactSecretPieces(out, secrets).text;
  out = out.replace(/(\bAuthorization\s*[:=]\s*['"]?\s*)(Bearer|Basic|token)(\s+)[^\s'"]+/gi, `$1$2$3${MASK}`);
  out = out.replace(/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/g, `$1$2${MASK}`);
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, MASK);
  return out;
}

/** The usernames fleet writes next to a git token: `user:token` in base64 is masked for each. */
const GIT_TOKEN_USERNAMES = ['x-bitbucket-api-token-auth', 'x-access-token', 'git', 'oauth2'];

/** redactKnownSecrets for the output of a member command that writes or checks a git sign-in. */
export function redactGitSignInOutput(text: string, secrets: Array<string | undefined | null>, email?: string): string {
  return redactKnownSecrets(text, secrets, email ? [...GIT_TOKEN_USERNAMES, email] : GIT_TOKEN_USERNAMES);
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
 * Replace every known form of the given secret values (knownSecretForms), and
 * pieces of the longer ones (redactSecretPieces), with `mask`. Values only: no
 * header or token-shape rules. `pieces` false skips the pieces, for output that
 * cannot repeat the command (mayRepeatCommand).
 */
export function redactSecretValues(text: string, secrets: Array<string | undefined | null>, mask = MASK, pieces = true): string {
  let out = text;
  for (const f of knownSecretForms(secrets)) out = out.split(f).join(mask);
  return pieces ? redactSecretPieces(out, secrets, mask).text : out;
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
