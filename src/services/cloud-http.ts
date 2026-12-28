/** Shared by the cloud device sync and upload: size-capped JSON reads and log-safe text. */

/** Why a capped read gave no JSON. */
export type CappedReadFailure = 'too_large' | 'unreadable';

/**
 * The reply body as JSON, read up to `max` bytes, or why not: larger (by
 * Content-Length or while streaming) is too_large; unreadable or not JSON is
 * unreadable. The rest of the body is dropped either way.
 */
export async function readJsonCappedResult(res: Response, max: number): Promise<{ ok: true; value: unknown } | { ok: false; why: CappedReadFailure }> {
  const declared = Number(res.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => {}); return { ok: false, why: 'too_large' }; }
  if (!res.body) {
    try { return { ok: true, value: await res.json() }; } catch { return { ok: false, why: 'unreadable' }; }
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { await reader.cancel().catch(() => {}); return { ok: false, why: 'too_large' }; }
      chunks.push(value);
    }
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf-8')) };
  } catch {
    return { ok: false, why: 'unreadable' };
  }
}

/**
 * The reply body as JSON, read up to `max` bytes. Larger (by Content-Length
 * or while streaming), unreadable or not JSON: null, and the rest is dropped.
 */
export async function readJsonCapped(res: Response, max: number): Promise<unknown> {
  const r = await readJsonCappedResult(res, max);
  return r.ok ? r.value : null;
}

/** Largest error reply read for its code. */
const MAX_ERROR_BYTES = 16 * 1024;

/**
 * Whether a cloud reply refuses the device credential itself: a 401, or a
 * 403 with the cloud's own error.code "forbidden". Any other 403 is not about
 * the credential (for example one from the gateway in front of the cloud).
 * Not for the activity and usage routes: they also answer "forbidden" for a
 * member of another device.
 */
export function isCredentialRefusal(status: number, code: string | null): boolean {
  return status === 401 || (status === 403 && code === 'forbidden');
}

/**
 * Reads an error reply: its error.code (null when the body is absent, not
 * JSON, too large or has none) and whether it refuses the credential. The
 * read is size-capped and ends with the request's own timeout signal; the
 * body is never logged. A 401 is decided by its status: its body is dropped
 * unread, so a stalled one delays nothing.
 */
export async function readRefusal(res: Response): Promise<{ code: string | null; credentialRefused: boolean }> {
  if (res.status === 401) {
    void res.body?.cancel().catch(() => {});
    return { code: null, credentialRefused: true };
  }
  const body = await readJsonCapped(res, MAX_ERROR_BYTES) as { error?: { code?: unknown } | null } | null;
  const raw = body?.error?.code;
  const code = typeof raw === 'string' ? raw : null;
  return { code, credentialRefused: isCredentialRefusal(res.status, code) };
}

/** Longest cloud-supplied text put in one log line. */
const MAX_LOG_TEXT = 128;

/**
 * A cloud-supplied name or id made safe for a log line: CR, LF and every
 * other control character become '?', so a crafted name cannot forge a log
 * line; longer than MAX_LOG_TEXT is cut and marked.
 */
export function logSafe(v: unknown): string {
  return logLine(v, MAX_LOG_TEXT);
}

/** The same with another limit. */
export function logLine(v: unknown, max: number): string {
  const s = typeof v === 'string' ? v : String(v);
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?');
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}
