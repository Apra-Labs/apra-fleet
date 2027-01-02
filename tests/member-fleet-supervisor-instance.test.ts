/**
 * Member replace-full and per-project supervisor registrations
 * (service-manager/supervisor-names.ts): the step-0 stop finds the task /
 * unit that serves the supervisor's port by the port marker every
 * per-project definition carries, reports its name, and the restart brings
 * back that instance, not the legacy fixed name. A name read back from member
 * output is used only when it is a known supervisor name.
 *
 * The POSIX stop is run for real in sh with stub systemctl / curl on PATH and
 * a temp unit dir (skipped on Windows).
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildSupervisorStop, buildReplaceFullInstallPlan, parseSupervisorVia, SUPERVISOR_VIA_SENTINEL,
} from '../src/services/member-fleet-install.js';
import { buildSupervisorUnit } from '../src/services/service-manager/supervisor-service.js';

const ID = '0123456789ab';
const PORT = '8790';

describe('parseSupervisorVia', () => {
  it('keeps a per-project task or unit name', () => {
    expect(parseSupervisorVia(`x\n${SUPERVISOR_VIA_SENTINEL} task ApraFleetSupervisor-${ID}\n`)).toEqual({ via: 'task', name: `ApraFleetSupervisor-${ID}` });
    expect(parseSupervisorVia(`${SUPERVISOR_VIA_SENTINEL} unit apra-fleet-supervisor-${ID}`)).toEqual({ via: 'unit', name: `apra-fleet-supervisor-${ID}` });
  });

  it('the legacy names and an empty name give no name (the restart uses the legacy name)', () => {
    expect(parseSupervisorVia(`${SUPERVISOR_VIA_SENTINEL} task`)).toEqual({ via: 'task' });
    expect(parseSupervisorVia(`${SUPERVISOR_VIA_SENTINEL} unit `)).toEqual({ via: 'unit' });
    expect(parseSupervisorVia(`${SUPERVISOR_VIA_SENTINEL} task ApraFleetSupervisor`)).toEqual({ via: 'task' });
    expect(parseSupervisorVia(`${SUPERVISOR_VIA_SENTINEL} manual apra-fleet-supervisor-${ID}`)).toEqual({ via: 'manual' });
  });

  it('drops a name that is not a known supervisor name, so member output never reaches a command', () => {
    for (const bad of [`ApraFleetSupervisor-${ID};rm`, "x'y", 'ApraFleet', `apra-fleet-supervisor-${ID}.service`, 'ApraFleetSupervisor-ZZZZZZZZZZZZ']) {
      expect(parseSupervisorVia(`${SUPERVISOR_VIA_SENTINEL} task ${bad}`), bad).toEqual({ via: 'task' });
    }
    expect(parseSupervisorVia('nothing here')).toEqual({ via: 'manual' });
  });
});

describe('restart uses the per-project name', () => {
  it('windows: runs the per-project task', () => {
    const plan = buildReplaceFullInstallPlan({
      home: 'C:\\Users\\u', targetOs: 'windows', shell: 'powershell5' as never, provider: 'claude', installerPath: 'unused',
      stamp: '20270101T000000Z', supervisor: { port: PORT, via: 'task', name: `ApraFleetSupervisor-${ID}` },
    });
    expect(plan.supervisorRestart!.manual).toContain(`schtasks.exe /Run /TN 'ApraFleetSupervisor-${ID}'`);
    expect(plan.supervisorRestart!.manual).toContain(`-TaskName 'ApraFleetSupervisor-${ID}'`);
  });

  it('linux: starts the per-project unit when its file is still there, else reports it gone', () => {
    const plan = buildReplaceFullInstallPlan({
      home: '/home/u', targetOs: 'linux', shell: 'bash' as never, provider: 'claude', installerPath: 'unused',
      stamp: '20270101T000000Z', supervisor: { port: PORT, via: 'unit', name: `apra-fleet-supervisor-${ID}` },
    });
    const restart = plan.supervisorRestart!.manual;
    expect(restart).toContain(`if [ -f '/home/u/.config/systemd/user/apra-fleet-supervisor-${ID}.service' ]`);
    expect(restart).toContain(`systemctl --user start apra-fleet-supervisor-${ID}`);
    expect(restart).toContain('__APRA_FLEET_SUPERVISOR_GONE__');
    expect(restart).not.toContain('fleet-supervisor.service');
  });

  it('an unknown name falls back to the legacy restart', () => {
    const plan = buildReplaceFullInstallPlan({
      home: 'C:\\Users\\u', targetOs: 'windows', shell: 'powershell5' as never, provider: 'claude', installerPath: 'unused',
      stamp: '20270101T000000Z', supervisor: { port: PORT, via: 'task', name: "evil'; Remove-Item" },
    });
    expect(plan.supervisorRestart!.manual).toContain("schtasks.exe /Run /TN 'ApraFleetSupervisor'");
    expect(plan.supervisorRestart!.manual).not.toContain('evil');
  });
});

describe('windows stop: per-project task lookup', () => {
  it('looks up ApraFleetSupervisor-* by the port marker only when the legacy task is absent, and ends the task it found', () => {
    const ps = buildSupervisorStop('windows', 'powershell5' as never, PORT).manual;
    const legacy = ps.indexOf("-TaskName 'ApraFleetSupervisor' ");
    const inst = ps.indexOf("-TaskName 'ApraFleetSupervisor-*'");
    expect(legacy).toBeGreaterThan(-1);
    expect(inst).toBeGreaterThan(legacy);
    expect(ps).toContain('if (-not $exists) {');
    expect(ps).toContain(`apra-fleet-supervisor-port=${PORT}`);
    expect(ps).toContain("$n -match '^ApraFleetSupervisor-[0-9a-f]{12}$'");
    expect(ps).toContain('schtasks.exe /End /TN $name');
  });

  it('a non-integer port never reaches the marker lookup', () => {
    const ps = buildSupervisorStop('windows', 'powershell5' as never, "1'; x").manual;
    expect(ps).not.toContain('ApraFleetSupervisor-*');
  });
});

describe.skipIf(process.platform === 'win32')('linux stop: the real emitted script finds the per-project unit by its port marker', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-sup-inst-'));
  afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

  function run(name: string, units: Record<string, number>, active: string[]): { stdout: string; log: string[] } {
    const dir = path.join(tmp, name);
    const unitDir = path.join(dir, 'units dir');
    const bin = path.join(dir, 'bin');
    const log = path.join(dir, 'calls.log');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    for (const [file, port] of Object.entries(units)) {
      fs.writeFileSync(path.join(unitDir, file), buildSupervisorUnit({ argv: ['/x/apra-fleet', 'supervisor'], workingDir: '/p', servicePath: '/usr/bin', port }));
    }
    // systemctl stub: logs its args; is-active succeeds only for the listed units.
    fs.writeFileSync(path.join(bin, 'systemctl'), [
      '#!/bin/sh',
      `echo "systemctl $*" >> '${log}'`,
      'if [ "$2" = is-active ]; then',
      `  for u in ${active.join(' ')}; do [ "$4" = "$u" ] && exit 0; done; exit 3`,
      'fi',
      'exit 0',
    ].join('\n'), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\necho "curl $*" >> '${log}'\nexit 7\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const cmd = buildSupervisorStop('linux', 'bash' as never, PORT, unitDir).manual;
    const r = spawnSync('/bin/sh', ['-c', cmd], {
      encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
    });
    if (r.error || r.status !== 0) throw new Error(`stop script failed: ${r.error?.message ?? r.status}\n${r.stderr}`);
    return { stdout: r.stdout, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [] };
  }

  it('the active unit whose marker names the port -> via unit with its name, and only it is stopped', () => {
    const mine = `apra-fleet-supervisor-${ID}`;
    const other = 'apra-fleet-supervisor-fedcba987654';
    const r = run('a', { [`${mine}.service`]: Number(PORT), [`${other}.service`]: 8787 }, [mine, other]);
    expect(r.stdout).toContain(`${SUPERVISOR_VIA_SENTINEL} unit ${mine}`);
    expect(r.log).toContain(`systemctl --user stop ${mine}`);
    expect(r.log.some(l => l.includes(`stop ${other}`))).toBe(false);
  });

  it('no unit for the port -> manual, nothing stopped', () => {
    const r = run('b', { 'apra-fleet-supervisor-fedcba987654.service': 8787 }, ['apra-fleet-supervisor-fedcba987654']);
    expect(r.stdout).toContain(`${SUPERVISOR_VIA_SENTINEL} manual`);
    expect(r.log.some(l => l.includes(' stop '))).toBe(false);
  });

  it('the legacy fleet-supervisor unit still wins when it is active', () => {
    const mine = `apra-fleet-supervisor-${ID}`;
    const r = run('c', { [`${mine}.service`]: Number(PORT) }, ['fleet-supervisor', mine]);
    expect(r.stdout.trim().split('\n')[0].trim()).toBe(`${SUPERVISOR_VIA_SENTINEL} unit`);
    expect(r.log).toContain('systemctl --user stop fleet-supervisor');
    expect(r.log.some(l => l.includes(`stop ${mine}`))).toBe(false);
  });
});
