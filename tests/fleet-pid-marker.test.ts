import { describe, it, expect } from 'vitest';
import { createPidMarkerFilter } from '../src/services/fleet-pid-marker.js';

const WRAPPED = `{ cmd; } & _fleet_pid=$!; printf 'FLEET_PID:%s\\n' "$_fleet_pid"; wait`;

function run(chunks: string[], command = WRAPPED) {
  const pids: number[] = [];
  const f = createPidMarkerFilter(command, (pid) => pids.push(pid));
  const pushed = chunks.map((c) => f.push(c));
  return { pids, pushed, out: pushed.join('') + f.flush() };
}

describe('createPidMarkerFilter', () => {
  it('takes a marker line of its own, with LF or CRLF', () => {
    expect(run(['FLEET_PID:12\nout\n'])).toMatchObject({ pids: [12], out: 'out\n' });
    expect(run(['FLEET_PID:12\r\nout\r\n'])).toMatchObject({ pids: [12], out: 'out\r\n' });
  });

  it('takes a marker printed after output without a newline, and joins what is around it', () => {
    expect(run(['xFLEET_PID:12\nrest\n'])).toMatchObject({ pids: [12], out: 'xrest\n' });
  });

  it('reads the whole pid at every possible split', () => {
    const text = 'aFLEET_PID:1234\r\nrest F\n';
    for (let i = 1; i < text.length; i++) {
      expect(run([text.slice(0, i), text.slice(i)]), `split at ${i}`).toMatchObject({ pids: [1234], out: 'arest F\n' });
    }
    expect(run([...text])).toMatchObject({ pids: [1234], out: 'arest F\n' });
  });

  it('loses no output when what looked like the start of a marker is none', () => {
    expect(run(['a F', 'LEET is', ' a FLEET_PID:', 'x'])).toMatchObject({ pids: [], out: 'a FLEET is a FLEET_PID:x' });
    expect(run(['ends in FLEET'])).toMatchObject({ pids: [], out: 'ends in FLEET' });
  });

  it('keeps nothing back once the marker is found, and takes only the first', () => {
    expect(run(['FLEET_PID:12\n', 'F', 'FLEET_PID:34\n'])).toEqual({ pids: [12], pushed: ['', 'F', 'FLEET_PID:34\n'], out: 'FFLEET_PID:34\n' });
  });

  it('a marker with no newline at the end of the output still counts', () => {
    expect(run(['FLEET_PID:12'])).toMatchObject({ pids: [12], out: '' });
  });

  it('text in the middle of a later line is output, not a pid', () => {
    const long = 'y'.repeat(5000);
    expect(run([long, ' see FLEET_PID:12\n'])).toMatchObject({ pids: [], out: `${long} see FLEET_PID:12\n` });
    expect(run([long, '\nFLEET_PID:12\n'])).toMatchObject({ pids: [12], out: `${long}\n` });
  });

  it('a command without the wrapper: only a whole line counts, and nothing is kept back', () => {
    expect(run(['see FLEET_PID:12\n', 'F'], 'cat log')).toEqual({ pids: [], pushed: ['see FLEET_PID:12\n', 'F'], out: 'see FLEET_PID:12\nF' });
    expect(run(['FLEET_PID:12\nx'], 'cat log')).toMatchObject({ pids: [12], out: 'x' });
  });
});
