/**
 * Finds known secret values in a text, however the text writes them. One rule
 * instead of a list of spellings: the text is decoded step by step (backslash
 * escapes as in JSON and program text, percent escapes, HTML entities, line
 * breaks put in), each value is looked for in every decoded view, and a hit is
 * taken back to its place in the original. A value is looked for as it is, as a
 * shell or a URL quotes it, and in base64 and hex, also inside a longer
 * encoded text. The work for one text is bounded; one that would take more gives
 * null, and the caller leaves it out.
 */
import { knownSecretForms } from '../utils/redact-known-secrets.js';
import { lineEndVariants } from './cloud-sprint-view.js';

/** The characters looked at first; every value looked for has at least so many. */
const WINDOW = 8;
/** A text that ends with this many first characters of a value was cut inside it. */
const MIN_START = 6;
/** The most characters looked at for one text, over all its decoded views, and what a decoded piece counts for. */
const workLimit = (length: number): number => Math.min(100_000_000, 1_000_000 + 100 * length);
const PIECE_WORK = 10;

/** A decoded text and the way back: where in the text before it a piece of it began or ended. */
interface View { text: string; pieces: number; start(at: number): number; end(at: number): number }
interface Step { re: RegExp; decode(m: RegExpExecArray): string | null }

const NAMED: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', 0: '\0' };
const codePoint = (hex: string, base = 16): string | null => { const n = parseInt(hex, base); return n <= 0x10ffff ? String.fromCodePoint(n) : null; };
const BACKSLASH: Step = {
  re: /\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|([bfnrt0])|([^A-Za-z0-9\s])|\r?\n)/g,
  decode: (m) => { const hex = m[1] ?? m[2] ?? m[3] ?? m[4]; return hex ? codePoint(hex) : m[5] ? NAMED[m[5]] : m[6] ?? ''; },
};
const PERCENT: Step = {
  re: /%[0-7][0-9a-fA-F]|%[cdCD][0-9a-fA-F]%[89abAB][0-9a-fA-F]|%[eE][0-9a-fA-F](?:%[89abAB][0-9a-fA-F]){2}|%[fF][0-7](?:%[89abAB][0-9a-fA-F]){3}/g,
  decode: (m) => { try { return decodeURIComponent(m[0]); } catch { return null; } },
};
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const ENTITY: Step = {
  re: /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|(lt|gt|amp|quot|apos));/g,
  decode: (m) => (m[1] ? codePoint(m[1], 10) : m[2] ? codePoint(m[2]) : ENTITIES[m[3]]),
};
// The look-behind: a run of blanks is tried once, from its start, not again from each blank.
const UNWRAP: Step = { re: /(?<![ \t])[ \t]*(?:\r?\n[ \t]*)+/g, decode: () => '' };

/** null: nothing of this kind is in the text. */
function decoded(from: View, step: Step): View | null {
  const { text } = from;
  // Not `from` itself, which would keep its whole text in memory.
  const { start: startBefore, end: endBefore } = from;
  // Of each replaced piece: its place in the new text, its length there, and its place in the old one.
  const at: number[] = [];
  const len: number[] = [];
  const oldStart: number[] = [];
  const oldEnd: number[] = [];
  const parts: string[] = [];
  let last = 0;
  let out = 0;
  step.re.lastIndex = 0;
  for (let m = step.re.exec(text); m; m = step.re.exec(text)) {
    const s = step.decode(m);
    if (s === null) continue;
    parts.push(text.slice(last, m.index), s);
    out += m.index - last;
    at.push(out); len.push(s.length); oldStart.push(m.index); oldEnd.push(m.index + m[0].length);
    out += s.length;
    last = m.index + m[0].length;
  }
  if (at.length === 0) return null;
  parts.push(text.slice(last));
  /** The last piece at or before a place. */
  const piece = (i: number): number => { let lo = 0; let hi = at.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (at[mid] <= i) lo = mid + 1; else hi = mid; } return lo - 1; };
  return {
    text: parts.join(''),
    pieces: at.length,
    start: (i) => { const k = piece(i); return startBefore(k < 0 ? i : i < at[k] + len[k] ? oldStart[k] : oldEnd[k] + i - at[k] - len[k]); },
    // `i`: after the last character, so that character decides.
    end: (i) => { const k = piece(i - 1); return endBefore(k < 0 ? i : i - 1 < at[k] + len[k] ? oldEnd[k] : oldEnd[k] + i - at[k] - len[k]); },
  };
}

/** Steps in all, of every kind together. */
const MAX_STEPS = 6;

/** The text and what it says decoded: each kind of escape as often as it can be nested, in any order. */
function* views(text: string): Generator<View> {
  const kinds: [Step, number][] = [[BACKSLASH, 5], [PERCENT, 3], [ENTITY, 3]];
  let level: { v: View; left: number[] }[] = [{ v: { text, pieces: 0, start: (i) => i, end: (i) => i }, left: kinds.map(([, n]) => n) }];
  for (let step = 0; level.length; step++) {
    const next: typeof level = [];
    // Another order of the same steps gives the same text, at the same step.
    const seen = new Set<string>();
    for (const { v, left } of level) {
      yield v;
      const u = decoded(v, UNWRAP);
      if (u) yield u;
      for (let k = 0; k < kinds.length; k++) {
        if (step === MAX_STEPS || left[k] === 0) continue;
        const d = decoded(v, kinds[k][0]);
        if (d && !seen.has(d.text)) { seen.add(d.text); next.push({ v: d, left: left.map((n, i) => (i === k ? n - 1 : n)) }); }
      }
    }
    level = next;
  }
}

/** What of a base64 text is the same whatever stands before and after the value. */
function base64Cores(bytes: Buffer): string[] {
  const out: string[] = [];
  for (let before = 0; before < 3; before++) {
    const all = Buffer.concat([Buffer.alloc(before), bytes]).toString('base64');
    const whole = Math.floor(((before + bytes.length) * 8) / 6);
    const core = all.slice(Math.ceil((before * 8) / 6), whole);
    out.push(core, core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return out;
}

function formsOf(values: readonly string[]): string[] {
  const variants = [...new Set(values.flatMap(lineEndVariants))];
  const all = new Set(knownSecretForms(variants));
  for (const v of variants) {
    const utf8 = Buffer.from(v, 'utf-8');
    for (const s of [...base64Cores(utf8), ...base64Cores(Buffer.from(v, 'utf16le')), utf8.toString('hex'), utf8.toString('hex').toUpperCase()]) all.add(s);
    // As the decoded views have it: without its line breaks (indented, wrapped), and with + for a space.
    all.add(v.replace(UNWRAP.re, ''));
    all.add(v.replace(/ /g, '+'));
  }
  return [...all].filter((f) => f.length >= WINDOW);
}

/**
 * Replaces each value (of 8 characters or more), in every form and view, with
 * `mask`. A generator, so that the caller can let others work between two
 * steps; it returns null for a text over the work limit.
 */
export function secretCleaner(values: readonly string[], mask: string): (text: string) => Generator<void, string | null> {
  const forms = formsOf(values);
  const TOP = 31 ** (WINDOW - 1) | 0;
  const hashAt = (s: string): number => { let h = 0; for (let i = 0; i < WINDOW; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0; return h; };
  const slot = (h: number): number => (h ^ (h >>> 16)) & 0xffff;
  const maybe = new Uint8Array(0x10000);
  const byHash = new Map<number, string[]>();
  for (const f of forms) { const h = hashAt(f); maybe[slot(h)] = 1; byHash.set(h, [...(byHash.get(h) ?? []), f]); }

  const search = (v: View, hits: [number, number][]): void => {
    const { text } = v;
    let h = 0;
    for (let i = 0; i < text.length; i++) {
      if (i >= WINDOW) h = (h - Math.imul(text.charCodeAt(i - WINDOW), TOP)) | 0;
      h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
      if (i < WINDOW - 1 || maybe[slot(h)] === 0) continue;
      const from = i - WINDOW + 1;
      for (const f of byHash.get(h) ?? []) if (text.startsWith(f, from)) hits.push([v.start(from), v.end(from + f.length)]);
    }
    // Only the beginning of a value is there because the text ends.
    const end = text.endsWith('...') ? text.length - 3 : text.length;
    if (end < MIN_START) return;
    const tail = text.slice(end - MIN_START, end);
    for (const f of forms) {
      for (let i = f.lastIndexOf(tail); i >= 0; i = i === 0 ? -1 : f.lastIndexOf(tail, i - 1)) {
        const n = i + MIN_START;
        if (n < f.length && n <= end && text.startsWith(f.slice(0, n), end - n)) { hits.push([v.start(end - n), v.end(end)]); break; }
      }
    }
  };

  return function* (text) {
    if (forms.length === 0) return text;
    const hits: [number, number][] = [];
    const limit = workLimit(text.length);
    let work = 0;
    for (const v of views(text)) {
      work += v.text.length + PIECE_WORK * v.pieces;
      if (work > limit) return null;
      search(v, hits);
      yield;
    }
    if (hits.length === 0) return text;
    // By place, so that a short value inside a longer one never leaves the rest of the longer.
    hits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let out = '';
    let to = 0;
    for (const [a, b] of hits) {
      if (a >= to) { out += text.slice(to, a) + mask; to = b; } else to = Math.max(to, b);
    }
    return out + text.slice(to);
  };
}
