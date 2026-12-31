/**
 * Safe, bounded, actionable summary of an error's `cause` chain.
 *
 * Node's fetch throws a bare "fetch failed" whose real reason (ECONNRESET,
 * ENOTFOUND, a certificate error, a timeout) lives only in `err.cause`. This
 * walks that chain and renders name/code/syscall/hostname/message, every string
 * passed through redaction, never headers, bodies or request objects.
 */
import { redactKnownSecrets } from './redact-known-secrets.js';

const MASK = '****';
const MAX_DEPTH = 3;
const MAX_FIELD = 160;
const MAX_TOTAL = 400;

const REMEDIES: Array<[RegExp, string]> = [
  [/^(ENOTFOUND|EAI_AGAIN)$/, 'DNS lookup failed: check the host DNS and network connectivity'],
  [/^(ECONNREFUSED|ECONNRESET|EPIPE)$/, 'connection refused or reset: check proxy/firewall settings and network connectivity'],
  [/^(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ECONNABORTED)$/, 'timed out: check network connectivity and any proxy'],
  [/^(CERT_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|ERR_TLS_CERT|ERR_SSL|SSL_)/, 'TLS certificate problem: check for a TLS-intercepting proxy and the system CA store (NODE_EXTRA_CA_CERTS)'],
];

/** Redact free text: known secrets by value plus token-shaped literals. */
export function redactFreeText(text: string, secrets: Array<string | undefined | null> = []): string {
  let out = redactKnownSecrets(text, secrets);
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, MASK);
  out = out.replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g, MASK);
  out = out.replace(/(\bhttps?:\/\/)[^\s/@'"]*@/gi, `$1${MASK}@`);
  out = out.replace(/(\bhttps?:\/\/[^\s?#'"]*)[?#][^\s'"]*/gi, '$1?' + MASK);
  return out;
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '...' : s;
}

function safeStr(v: unknown, secrets: Array<string | undefined | null>): string | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  return clip(redactFreeText(v, secrets).replace(/\s+/g, ' ').trim(), MAX_FIELD);
}

/**
 * Returns e.g. " [cause: Error code=ECONNRESET syscall=read: read ECONNRESET; hint: ...]"
 * (leading space included) or '' when err has no cause. Never throws.
 */
export function describeErrorCause(err: unknown, secrets: Array<string | undefined | null> = []): string {
  try {
    const parts: string[] = [];
    let hint: string | undefined;
    let cur: any = (err as any)?.cause;
    for (let depth = 0; cur != null && depth < MAX_DEPTH; depth++, cur = cur?.cause) {
      const fields: string[] = [];
      const name = safeStr(typeof cur === 'object' ? cur.name : undefined, secrets);
      const code = safeStr(typeof cur === 'object' ? String(cur.code ?? '') : undefined, secrets);
      const syscall = safeStr(typeof cur === 'object' ? cur.syscall : undefined, secrets);
      const host = safeStr(typeof cur === 'object' ? (cur.hostname ?? cur.host) : undefined, secrets);
      const msg = safeStr(typeof cur === 'string' ? cur : cur?.message, secrets);
      if (name) fields.push(name);
      if (code) fields.push(`code=${code}`);
      if (syscall) fields.push(`syscall=${syscall}`);
      if (host) fields.push(`host=${host}`);
      if (msg) fields.push(`msg=${msg}`);
      if (fields.length) parts.push(fields.join(' '));
      if (!hint && code) hint = REMEDIES.find(([re]) => re.test(code))?.[1];
      if (typeof cur !== 'object') break;
    }
    if (!parts.length) return '';
    const summary = clip(parts.join(' <- '), MAX_TOTAL);
    return ` [cause: ${summary}${hint ? `; hint: ${hint}` : ''}]`;
  } catch {
    return '';
  }
}
