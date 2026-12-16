/**
 * Member-host DS (supervisor through the detach launch path) and TS (supervisor
 * from a schtasks task) passes: command builders and outcome parsers. Pure; no
 * VM. The live harness only runs with CI=true on a disposable host.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildReport } from './integration/member-host/lib/report.mjs';
import { planPasses, supervisorTaskOutcome, TASK_SKIPPED } from './integration/member-host/lib/scenarios.mjs';
import {
  detachSupervisorStartCommand, detachSupervisorCommandLine, detachOutcome, parseDetachEvidence, DETACH_LAUNCH_OUT,
  supervisorTaskCreateRunCommand, SUPERVISOR_TASK_NAME, supervisorStartCommand, detachedLaunchCommand, launchedPid, SUPERVISOR_START_MAX_CHARS,
} from './integration/member-host/lib/commands.mjs';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

describe('member-host detach pass (DS)', () => {
  const node = 'C:\\node\\node.exe';
  const home = 'C:\\Users\\mh';
  const startOut = 'LAUNCHED rc=0 pid=111 breakaway=yes\r\n';
  const evidence = (o: { child?: number | null; log?: boolean; health?: number | null }) => [
    'LAUNCHER-OUTPUT-BEGIN',
    o.child ? `supervisor started: pid ${o.child}, port 8787, log x` : '',
    'LAUNCHER-OUTPUT-END',
    `DETACH-LOG ${o.log === false ? 'missing' : 'exists'}`,
    `HEALTH-PID ${o.health ?? ''}`,
  ].join('\n');

  it('plans the detach and schtasks passes with their expected outcomes', () => {
    const plan = planPasses() as Array<{ id: string; expected: string; steps: string[] }>;
    const ds = plan.find(p => p.id === 'DS')!;
    const ts = plan.find(p => p.id === 'TS')!;
    expect(ds.expected).toMatch(/--detach/);
    expect(ds.expected).toMatch(/supervisor started: pid N/);
    expect(ts.expected).toMatch(/SKIPPED/);
    expect(ds.steps).toContain('ds-detach-started');
    expect(ts.steps).toContain('ts-task-started');
  });

  it('the launch command line carries an explicit --detach and the port; the RFS/RBS line does not', () => {
    const line = detachSupervisorCommandLine({ node, serve: 'S', home });
    expect(line).toContain(`"C:\\Users\\mh\\${DETACH_LAUNCH_OUT}" "S" --detach --port 8787"`);
    expect(line).not.toContain('>'); // a cmd redirect stays empty under DETACHED_PROCESS; the wrapper writes the file
    const cmd = detachSupervisorStartCommand({ node, home });
    // The command line travels inside the encoded PowerShell launcher.
    const decode = (c: string) => Buffer.from(c.split('-EncodedCommand ')[1], 'base64').toString('utf16le');
    expect(decode(cmd)).toContain('--detach --port 8787');
    expect(decode(cmd)).toContain('serve.mjs');
    expect(decode(supervisorStartCommand({ node, home }))).not.toContain('--detach');
    expect(cmd.length).toBeLessThan(SUPERVISOR_START_MAX_CHARS);
  });

  // The real launcher (detached cmd.exe, node on a fresh console) against a stub
  // serve.mjs that prints the started line: the evidence file must receive it.
  it.runIf(process.platform === 'win32')('the DS launch writes the launcher output to the evidence file (real launch, stub serve.mjs)', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mh-ds-')));
    let launched: number | null = null;
    try {
      const serve = path.join(dir, 'serve.mjs');
      fs.writeFileSync(serve, "console.log('supervisor started: pid 4242, port ' + process.argv.slice(2).join(' '));\n");
      const launch = detachedLaunchCommand(detachSupervisorCommandLine({ node: process.execPath, serve, home: dir }), dir);
      const r = spawnSync(launch, { shell: true, encoding: 'utf8' });
      launched = launchedPid(r.stdout);
      expect(launched).not.toBeNull();
      const file = path.join(dir, DETACH_LAUNCH_OUT);
      let text = '';
      for (let i = 0; i < 100 && !/supervisor started/.test(text); i += 1) {
        await new Promise(res => setTimeout(res, 200));
        try { text = fs.readFileSync(file, 'utf8'); } catch { /* not yet */ }
      }
      expect(text).toMatch(/supervisor started: pid 4242/);
      expect(text).toContain('--detach --port 8787');
      expect(parseDetachEvidence(`LAUNCHER-OUTPUT-BEGIN\n${text}\nLAUNCHER-OUTPUT-END`).childPid).toBe(4242);
    } finally {
      // The detached launcher (cwd = dir) can still be running after the file
      // has its text, most often on a loaded host: wait for it to exit, or
      // Windows refuses to remove its cwd (EBUSY).
      for (let i = 0; launched && i < 150 && alive(launched); i += 1) await new Promise(res => setTimeout(res, 200));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('passes only with the launcher line, supervisor-launch.log and a health pid equal to the child pid', () => {
    expect(detachOutcome(startOut, evidence({ child: 222, health: 222 }))).toMatchObject({ exit: 0, keyline: 'DETACH-OK' });
  });

  it('fails when the launcher printed no "supervisor started: pid" line (the foreground path)', () => {
    const r = detachOutcome(startOut, evidence({ child: null, health: 222 }));
    expect(r).toMatchObject({ exit: 1, keyline: 'DETACH-FAIL' });
    expect(r.observed).toMatch(/no "supervisor started: pid" line/);
  });

  it('fails when /api/health answers with a pid other than the printed child pid', () => {
    const other = detachOutcome(startOut, evidence({ child: 222, health: 111 }));
    expect(other.exit).toBe(1);
    expect(other.observed).toMatch(/not the child pid 222/);
    expect(detachOutcome(startOut, evidence({ child: 222, health: 333 })).exit).toBe(1);
    expect(detachOutcome(startOut, evidence({ child: null, health: 111 })).exit).toBe(1);
  });

  it('fails without supervisor-launch.log, without a health pid, or when the launch printed no pid', () => {
    expect(detachOutcome(startOut, evidence({ child: 222, health: 222, log: false })).observed).toMatch(/supervisor-launch\.log/);
    expect(detachOutcome(startOut, evidence({ child: 222, health: null })).exit).toBe(1);
    expect(detachOutcome('LAUNCHED rc=5 pid=0', '').exit).toBe(1);
    expect(parseDetachEvidence(evidence({ child: 7, health: 7 }))).toEqual({ childPid: 7, launchLogExists: true, healthPid: 7 });
  });
});

describe('member-host schtasks pass (TS)', () => {
  const created = 'TS-CREATE rc=0 SUCCESS: The scheduled task was created.\nTS-RUN rc=0 SUCCESS: Attempted to run the scheduled task.';
  const up = 'FLEET_SE supervisor pid=9 port=8787\nFLEET_SE_CHECK ok\n';
  const none = 'FLEET_SE_CHECK ok\n';

  it('the create command is a one-shot /SC ONCE task as the member user with no serve flag, then /Run', () => {
    const cmd = supervisorTaskCreateRunCommand({ node: 'C:\\n\\node.exe', home: 'C:\\Users\\mh' });
    const script = Buffer.from(cmd.split('-EncodedCommand ')[1], 'base64').toString('utf16le');
    expect(script).toContain('/SC ONCE');
    expect(script).toContain('/Run');
    expect(script).toContain(SUPERVISOR_TASK_NAME);
    expect(script).not.toContain('--detach');
    expect(script).not.toContain('/RU');
  });

  it('maps a supervisor that came up to PASS (TASK-UP)', () => {
    expect(supervisorTaskOutcome(created, 'TS-STATE Status: Running', up)).toMatchObject({ exit: 0, keyline: 'TASK-UP' });
  });

  it('maps a task that never ran to SKIPPED with a reason, not PASS and not FAIL', () => {
    const r = supervisorTaskOutcome(created, 'TS-STATE Status: Ready ; Last Result: 267011', none);
    expect(r.keyline).toBe(TASK_SKIPPED);
    expect(r.observed).toMatch(/never ran/);
    expect(r.observed).toMatch(/267011/);
  });

  it('maps a refused creation or a failed /Run to SKIPPED carrying the schtasks output', () => {
    const refused = supervisorTaskOutcome('TS-CREATE rc=1 ERROR: Access is denied.', '', '');
    expect(refused.keyline).toBe(TASK_SKIPPED);
    expect(refused.observed).toMatch(/Access is denied/);
    const runFail = supervisorTaskOutcome('TS-CREATE rc=0 ok\nTS-RUN rc=1 ERROR: The user account is unknown.', '', '');
    expect(runFail.keyline).toBe(TASK_SKIPPED);
    expect(runFail.observed).toMatch(/unknown/);
  });

  it('a task that ran but left no supervisor, or no TS-CREATE line at all, is FAIL', () => {
    expect(supervisorTaskOutcome(created, 'TS-STATE Last Result: 1', none)).toMatchObject({ exit: 1, keyline: 'TASK-FAIL' });
    expect(supervisorTaskOutcome('garbage', '', '')).toMatchObject({ exit: 1, keyline: 'TASK-FAIL' });
  });

  it('SKIPPED shows in the verdict as ENV-LIMITED (listed, non-blocking) while FAIL still blocks', () => {
    const base = ['ts-candidate-installed', 'ts-supervisor-stopped', 'ts-task-deleted']
      .map(id => ({ pass: 'TS', id, cmd: 'c', exit: 0, keyline: '', observed: '' }));
    const mk = (r: { exit: number; keyline: string; observed: string }) => buildReport({
      passIds: ['TS'], recordsByPass: { TS: [...base, { pass: 'TS', id: 'ts-task-started', cmd: 'c', ...r }] },
      candidate: {}, baselineTag: 'v0.4.6', startedAt: 'a', finishedAt: 'b',
    });
    const skipped = mk(supervisorTaskOutcome('TS-CREATE rc=1 ERROR: denied', '', ''));
    expect(skipped.final.exitCode).toBe(0);
    expect(skipped.knownGaps.join(' ')).toMatch(/SKIPPED/);
    expect(mk(supervisorTaskOutcome(created, 'TS-STATE Last Result: 1', none)).final.exitCode).toBe(1);
    expect(mk(supervisorTaskOutcome(created, '', up)).knownGaps).toEqual([]);
  });
});
