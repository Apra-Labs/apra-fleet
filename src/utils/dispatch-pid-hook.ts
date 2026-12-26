/**
 * Tells one listener what runs for a sprint on a member: the process id of each
 * prompt, and each prompt that went to an interactive session, which has no
 * process of its own. Only the sprint orders of the cloud set it
 * (cloud-order-work.ts); without a listener a call does nothing. It cannot
 * disturb the prompt.
 */
export interface DispatchPid {
  memberId: string;
  sprintId: string;
  /** Of a prompt in an interactive session: the process of the session, null when it is not known. */
  pid: number | null;
  /** The id of the message, for a prompt in an interactive session. Its reply names it. */
  message?: string;
}

let listener: ((d: DispatchPid) => void) | null = null;
let onReply: ((message: string) => void) | null = null;

export function setDispatchPidListener(fn: ((d: DispatchPid) => void) | null, reply: ((message: string) => void) | null = null): void {
  listener = fn;
  onReply = reply;
}

export function noteDispatchPid(memberId: string, sprintId: string | null | undefined, pid: number | null, message?: string): void {
  if (!listener || !sprintId) return;
  try { listener({ memberId, sprintId, pid, ...(message !== undefined ? { message } : {}) }); } catch { /* the prompt goes on */ }
}

/** An interactive session answered this message, in time or not: its prompt is over. */
export function noteDispatchReply(message: string): void {
  if (!onReply) return;
  try { onReply(message); } catch { /* the reply goes on */ }
}
