import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SPILL_RE = /^\[OUTPUT TRUNCATED -- full (?:stdout|stderr) saved to (.+)\]$/m;
const SPILL_NAME_RE = /^fleet-(?:local-)?(?:stdout|stderr)-[0-9a-f-]{8,}\.txt$/;

/**
 * Deletes the files a truncated command output was spilled to (the member
 * exec writes the full output under the OS temp folder when it passes its
 * cap). It can be unredacted, such as a beads export or a session log, so it
 * never stays on disk. Only a file of the exec's own spill name in the temp folder is
 * touched. Never throws.
 */
export function removeSpillFiles(outputs: string[], tmpDir: string = os.tmpdir()): void {
  for (const out of outputs) {
    const m = SPILL_RE.exec(out.slice(0, 4096));
    if (!m) continue;
    const file = m[1].trim();
    if (!SPILL_NAME_RE.test(path.basename(file)) || path.resolve(path.dirname(file)) !== path.resolve(tmpDir)) continue;
    try { fs.rmSync(file, { force: true }); } catch { /* best effort; logged nowhere, the path names no secret */ }
    // The exec may still be flushing the spill stream: remove it again once it has closed.
    const again = setTimeout(() => { try { fs.rmSync(file, { force: true }); } catch { /* best effort */ } }, SPILL_RECHECK_MS);
    again.unref?.();
  }
}
/** Delay of the second delete of a spill file (the exec does not await its stream's close). */
export const SPILL_RECHECK_MS = 2000;
