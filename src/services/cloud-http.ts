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

/** Longest cloud-supplied text put in one log line. */
const MAX_LOG_TEXT = 128;

/**
 * A cloud-supplied name or id made safe for a log line: CR, LF and every
 * other control character become '?', so a crafted name cannot forge a log
 * line; longer than MAX_LOG_TEXT is cut and marked.
 */
export function logSafe(v: unknown): string {
  const s = typeof v === 'string' ? v : String(v);
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?');
  return clean.length > MAX_LOG_TEXT ? `${clean.slice(0, MAX_LOG_TEXT)}...` : clean;
}
