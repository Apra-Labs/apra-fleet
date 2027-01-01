import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../src/cli/fleet-se-guard.js', () => ({ detectRunningFleetSe: vi.fn(), realFleetSeProbes: { real: true }, installFleetSeTarget: vi.fn(() => ({ roots: ['/t/w', '/t/b'] })) }));
import { detectRunningFleetSe } from '../src/cli/fleet-se-guard.js';
import { runFleetSeCheck } from '../src/cli/fleet-se-check.js';

function capture(): string[] {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  return out;
}
afterEach(() => vi.restoreAllMocks());

describe('fleet-se-check (read-only, the guard detection, tagged output)', () => {
  it('prints the supervisor, sprints and warnings', async () => {
    vi.mocked(detectRunningFleetSe).mockResolvedValue({ supervisor: { pid: 5, port: 8788 }, sprints: [{ pid: 9, sprintId: 's1' }, { pid: 10 }], warnings: ['w'] });
    const out = capture();
    await runFleetSeCheck();
    expect(out).toEqual(['FLEET_SE_CHECK ok', 'FLEET_SE supervisor pid=5 port=8788', 'FLEET_SE sprint pid=9 id=s1', 'FLEET_SE sprint pid=10', 'FLEET_SE warning w']);
  });
  it('runs the detection scoped to the install target, the same as the install guard', async () => {
    vi.mocked(detectRunningFleetSe).mockResolvedValueOnce({ supervisor: null, sprints: [] });
    capture();
    await runFleetSeCheck();
    expect(vi.mocked(detectRunningFleetSe)).toHaveBeenLastCalledWith({ real: true }, { roots: ['/t/w', '/t/b'] });
  });
  it('tags an unverified sprint (unreadable command line) so replace-full refuses on it', async () => {
    vi.mocked(detectRunningFleetSe).mockResolvedValueOnce({ supervisor: null, sprints: [{ pid: 7680, lockFile: 'C:\\Users\\a b\\x.lock', unverified: true }] });
    const out = capture();
    await runFleetSeCheck();
    expect(out).toEqual(['FLEET_SE_CHECK ok', 'FLEET_SE sprint pid=7680 unverified lock=C:\\Users\\a b\\x.lock']);
  });
  it('prints one line per running supervisor', async () => {
    vi.mocked(detectRunningFleetSe).mockResolvedValueOnce({ supervisor: { pid: 5, port: 8787 }, moreSupervisors: [{ pid: 6, port: 8790, registeredFor: '/p' }], sprints: [], warnings: [] });
    const out = capture();
    await runFleetSeCheck();
    expect(out).toEqual(['FLEET_SE_CHECK ok', 'FLEET_SE supervisor pid=5 port=8787', 'FLEET_SE supervisor pid=6 port=8790']);
  });

  it('tags an unattributed sprint (read, names no install path) and an unverified supervisor', async () => {
    vi.mocked(detectRunningFleetSe).mockResolvedValueOnce({
      supervisor: { pid: 5, port: 8787, unverified: true },
      sprints: [{ pid: 3588, lockFile: 'C:\\t\\s.lock', unverified: true, unattributed: true }],
    });
    const out = capture();
    await runFleetSeCheck();
    expect(out).toEqual(['FLEET_SE_CHECK ok', 'FLEET_SE supervisor pid=5 port=8787 unverified', 'FLEET_SE sprint pid=3588 unverified unattributed lock=C:\\t\\s.lock']);
  });
  it('prints only the ok tag when nothing runs, and an error tag when detection throws', async () => {
    vi.mocked(detectRunningFleetSe).mockResolvedValueOnce({ supervisor: null, sprints: [] });
    let out = capture();
    await runFleetSeCheck();
    expect(out).toEqual(['FLEET_SE_CHECK ok']);
    vi.restoreAllMocks();
    vi.mocked(detectRunningFleetSe).mockRejectedValueOnce(new Error('boom'));
    out = capture();
    await runFleetSeCheck();
    expect(out).toEqual(['FLEET_SE_CHECK error boom']);
  });
});
