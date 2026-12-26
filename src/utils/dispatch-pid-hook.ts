/**
 * Tells one listener the process id of each prompt that runs for a sprint.
 * Only the sprint orders of the cloud set it (cloud-order-work.ts); without a
 * listener a call does nothing. It cannot disturb the prompt.
 */
export interface DispatchPid { memberId: string; sprintId: string; pid: number }

let listener: ((d: DispatchPid) => void) | null = null;

export function setDispatchPidListener(fn: ((d: DispatchPid) => void) | null): void {
  listener = fn;
}

export function noteDispatchPid(memberId: string, sprintId: string | null | undefined, pid: number): void {
  if (!listener || !sprintId) return;
  try { listener({ memberId, sprintId, pid }); } catch { /* the prompt goes on */ }
}
