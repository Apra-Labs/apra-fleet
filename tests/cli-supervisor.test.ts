import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { runSupervisor, missingInstallMessage, defaultDeps, supervisorChildArgs } from '../src/cli/supervisor.js';
import { WORKFLOWS_DIR, SCHEMAS_DIR } from '../src/cli/config.js';

// src/cli/supervisor.ts, the `apra-fleet supervisor` launcher. That it really
// runs serve.mjs on node, with its args, env and exit code passed through, is
// shown with real processes in tests/supervisor-real-spawn.test.ts.

describe('supervisor launcher', () => {
  it('runs <FLEET_BASE>/workflows/fleet-sprint/bin/serve.mjs with the installed schemas', () => {
    expect(defaultDeps()).toMatchObject({ serveScript: path.join(WORKFLOWS_DIR, 'fleet-sprint', 'bin', 'serve.mjs'), schemasDir: SCHEMAS_DIR });
  });

  it('not installed: exits non-zero naming the path and the install command', async () => {
    const serveScript = path.resolve('/nowhere/serve.mjs');
    const errors: string[] = [];
    expect(await runSupervisor(['--port', '9999'], { serveScript, error: m => errors.push(m) })).toBe(1);
    expect(errors).toEqual([missingInstallMessage(serveScript)]);
    expect(errors[0]).toContain(serveScript);
    expect(errors[0]).toMatch(/with: .+ install\n.*retry: .+ supervisor$/);
  });

  it('stays in the foreground unless the args say otherwise; the args themselves are not changed', () => {
    expect(supervisorChildArgs(['--port=1', 'x', '--odd'])).toEqual(['--foreground', '--port=1', 'x', '--odd']);
    for (const a of [['--detach'], ['--foreground'], ['-h'], ['--port', '1', '--help']]) expect(supervisorChildArgs(a)).toEqual(a);
  });
});

describe('supervisor launcher: process ownership recognises the binary-plus-subcommand form', () => {
  it('fleet-se-guard attributes "<BIN_DIR>/apra-fleet supervisor ..." to the install target', async () => {
    const { commandLineOwner, installFleetSeTarget } = await import('../src/cli/fleet-se-guard.js');
    const { BIN_DIR } = await import('../src/cli/config.js');
    const cmd = `${path.join(BIN_DIR, 'apra-fleet')} supervisor --beads-dir /p/proj --port 8790`;
    expect(commandLineOwner(cmd, installFleetSeTarget())).toBe('target');
  });

  it('uninstall cleanup ownership accepts the installed binary plus the supervisor subcommand', async () => {
    const { targetIsInstalledTree } = await import('../src/services/supervisor-service-cleanup.js');
    const { BIN_DIR } = await import('../src/cli/config.js');
    const t = `${path.join(BIN_DIR, 'apra-fleet')} supervisor --beads-dir /p/proj --port 8790`;
    expect(targetIsInstalledTree(t, 'linux')).toBe(true);
    expect(targetIsInstalledTree('/usr/bin/other supervisor --port 1', 'linux')).toBe(false);
  });
});
