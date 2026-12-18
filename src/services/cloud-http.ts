/** Shared by the cloud device sync and upload: size-capped JSON reads. */

/**
 * The reply body as JSON, read up to `max` bytes. Larger (by Content-Length
 * or while streaming), unreadable or not JSON: null, and the rest is dropped.
 */
export async function readJsonCapped(res: Response, max: number): Promise<unknown> {
  const declared = Number(res.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => {}); return null; }
  if (!res.body) {
    try { return await res.json(); } catch { return null; }
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    return null;
  }
}
