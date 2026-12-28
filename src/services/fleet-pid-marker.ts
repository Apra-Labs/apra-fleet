/**
 * Takes the wrapper's `FLEET_PID:<pid>` line out of a command's stdout (see
 * OsCommands.wrapPidCapture). Used by both execCommand paths that capture a
 * pid, ssh.ts and strategy.ts.
 *
 * On POSIX shells and Git Bash the command starts before the wrapper prints the
 * marker, so output without a trailing newline can come first and put the
 * marker in the middle of a line. A chunk can also end inside the marker. Both
 * are handled only for a command that carries the wrapper; for any other
 * command a marker counts only when it is a whole line of one chunk.
 */

/** How much output may precede a marker that is not at the start of a line.
 *  The wrapper prints it right after launching the command; later text that
 *  looks like one is the command's own output, and its number no pid to kill. */
const MID_LINE_WINDOW = 4096;

const LABEL = 'FLEET_PID:';

/** Length of the tail of `text` that may be the start of a marker. */
function partialMarkerLength(text: string): number {
  const whole = /FLEET_PID:\d*\r?$/.exec(text);
  if (whole) return whole[0].length;
  for (let n = LABEL.length - 1; n > 0; n--) if (text.endsWith(LABEL.slice(0, n))) return n;
  return 0;
}

export interface PidMarkerFilter {
  /** The chunk without the marker. Text that may be the start of one is kept back. */
  push(chunk: string): string;
  /** End of output: whatever was kept back. */
  flush(): string;
}

export function createPidMarkerFilter(command: string, onPid: (pid: number) => void): PidMarkerFilter {
  const wrapped = command.includes(LABEL);
  let done = false;
  let held = '';
  let seen = 0;

  const take = (text: string, m: RegExpExecArray): string => {
    done = true;
    onPid(parseInt(m[1], 10));
    return text.slice(0, m.index) + text.slice(m.index + m[0].length);
  };

  return {
    push(chunk) {
      if (done) return chunk;
      if (!wrapped) {
        const m = /^FLEET_PID:(\d+)\r?(?:\n|$)/m.exec(chunk);
        return m ? take(chunk, m) : chunk;
      }
      const text = held + chunk;
      held = '';
      let m = /^FLEET_PID:(\d+)\r?\n/m.exec(text);
      if (!m) {
        m = /FLEET_PID:(\d+)\r?\n/.exec(text);
        if (m && seen + m.index > MID_LINE_WINDOW) m = null;
      }
      if (m) return take(text, m);
      const keep = partialMarkerLength(text);
      held = keep ? text.slice(-keep) : '';
      const out = keep ? text.slice(0, -keep) : text;
      seen += out.length;
      return out;
    },
    flush() {
      const text = held;
      held = '';
      const m = done ? null : /^FLEET_PID:(\d+)\r?$/.exec(text);
      return m ? take(text, m) : text;
    },
  };
}
