/**
 * The supervisor starts its sprints, and a bd that is an npm script, with its
 * own process.execPath. Started from the single-executable binary that must be
 * a real Node, not the binary. Here process.execPath of this process IS a
 * program that is not node (the OS shell), and the real chain runs for real:
 * the definition text or runSupervisor -> node -> serve.mjs -> the real spawner
 * and the real execBdSync. Only serve.mjs's HTTP side is left out.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { runSupervisor } from '../src/cli/supervisor.js';
import { resolveSupervisorToolchain, type SupervisorToolchain } from '../src/services/service-manager/supervisor-toolchain.js';
import { buildSupervisorWrapperBat, posixDefinitionArgv } from '../src/services/service-manager/supervisor-service.js';

const WIN = process.platform === 'win32';
const REAL_NODE = process.execPath;
const NOT_NODE = WIN ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : '/bin/sh';
// What a service manager gives: no node and no bd on it.
const SYSTEM_PATH = WIN ? path.dirname(NOT_NODE) : '/usr/bin:/bin';
const se = (rel: string) => pathToFileURL(path.resolve('packages/apra-fleet-se', rel)).href;

let dir: string, project: string, serveScript: string, out: string, userPath: string, tools: SupervisorToolchain;

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sup real & spawn-')));
  project = path.join(dir, 'my project');
  out = path.join(dir, 'out');
  const bdDir = path.join(dir, 'bd bin');
  for (const d of [project, out, bdDir]) fs.mkdirSync(d);
  const report = "console.log(JSON.stringify({ bdRanOn: process.execPath }));\n";
  if (WIN) {
    fs.writeFileSync(path.join(bdDir, 'bd.cmd'), '@echo off\r\n"%_prog%"  "%dp0%\\bd.js" %*\r\n');
    fs.writeFileSync(path.join(bdDir, 'bd.js'), report);
  } else {
    fs.writeFileSync(path.join(bdDir, 'bd'), `#!/usr/bin/env node\n${report}`, { mode: 0o755 });
  }
  const sprint = path.join(dir, 'sprint.mjs');
  fs.writeFileSync(sprint, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(path.join(out, 'sprint.tmp'))}, process.execPath);\nfs.renameSync(${JSON.stringify(path.join(out, 'sprint.tmp'))}, ${JSON.stringify(path.join(out, 'sprint'))});\n`);
  serveScript = path.join(dir, 'serve.mjs');
  fs.writeFileSync(serveScript, `import fs from 'node:fs';
import { createSpawner } from ${JSON.stringify(se('src/supervisor/spawner.mjs'))};
import { execBdSync } from ${JSON.stringify(se('src/supervisor/lib/exec-bd.mjs'))};
const bd = JSON.parse(execBdSync(['--version'], { encoding: 'utf8' }));
await createSpawner({ cliPath: ${JSON.stringify(sprint)}, dataDir: ${JSON.stringify(out)} }).spawnSprint({ issue: ['x'], members: ['m'], branch: 'b', base: 'main' });
while (!fs.existsSync(${JSON.stringify(path.join(out, 'sprint'))})) await new Promise(r => setTimeout(r, 50));
fs.writeFileSync(${JSON.stringify(path.join(out, 'serve.json'))}, JSON.stringify({ ...bd, serveRanOn: process.execPath, args: process.argv.slice(2), cwd: process.cwd(), schemas: process.env.APRA_FLEET_SE_SCHEMAS_DIR }));
process.exit(7);
`);
  userPath = [bdDir, path.dirname(REAL_NODE), SYSTEM_PATH].join(path.delimiter);
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
beforeEach(() => {
  process.execPath = NOT_NODE;
  for (const f of ['sprint', 'serve.json', 'service.log']) fs.rmSync(path.join(out, f), { force: true });
  tools = resolveSupervisorToolchain({ envPath: userPath, binDir: dir });
});
afterEach(() => { process.execPath = REAL_NODE; });

/** Run a definition the way its service manager does. */
function runDefinition(t: SupervisorToolchain): { status: number | null; log: string } {
  const env = { ...process.env, PATH: SYSTEM_PATH };
  delete (env as Record<string, unknown>).Path;
  const log = path.join(out, 'service.log');
  if (WIN) {
    const bat = path.join(dir, 'service.bat');
    fs.writeFileSync(bat, buildSupervisorWrapperBat({ tools: t, serveScript, projectDir: project, port: 8790, logPath: log }));
    const r = spawnSync(NOT_NODE, ['/d', '/s', '/c', `""${bat}""`], { env, windowsVerbatimArguments: true, timeout: 25_000, encoding: 'utf8' });
    return { status: r.status, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : `${r.stdout}${r.stderr}` };
  }
  const argv = posixDefinitionArgv(t, serveScript, project, 8790);
  env.PATH = [path.dirname(t.bdPath), path.dirname(t.nodePath), SYSTEM_PATH].join(':');
  const r = spawnSync(argv[0], argv.slice(1), { env, cwd: project, timeout: 25_000, encoding: 'utf8' });
  return { status: r.status, log: `${r.stdout}${r.stderr}` };
}

const real = (p: string) => { const r = fs.realpathSync(p); return WIN ? r.toLowerCase() : r; };
function expectRealNodeEverywhere(): Record<string, unknown> {
  const got = JSON.parse(fs.readFileSync(path.join(out, 'serve.json'), 'utf8'));
  expect(real(got.serveRanOn)).toBe(real(REAL_NODE));
  expect(real(got.bdRanOn)).toBe(real(REAL_NODE));
  expect(real(fs.readFileSync(path.join(out, 'sprint'), 'utf8'))).toBe(real(REAL_NODE));
  return got;
}

describe('a supervisor started from a program that is not node', () => {
  it('the registered definition runs serve.mjs, its sprint and its bd on the recorded node', () => {
    const r = runDefinition(tools);
    expect(r.status, r.log).toBe(7);
    const got = expectRealNodeEverywhere();
    expect(got.args).toEqual(['--foreground', '--beads-dir', project, '--port', '8790']);
    expect(real(String(got.cwd))).toBe(real(project));
  });

  it('apra-fleet supervisor does the same and passes its args, env default and exit code through', async () => {
    const env: Record<string, string | undefined> = { ...process.env, PATH: userPath, APRA_FLEET_SE_SCHEMAS_DIR: undefined };
    delete env.Path;
    const errors: string[] = [];
    const code = await runSupervisor(['--port', '9312'], { env, serveScript, schemasDir: '/schemas', error: m => errors.push(m) });
    expect(errors).toEqual([]);
    expect(code).toBe(7);
    const got = expectRealNodeEverywhere();
    expect(got.args).toEqual(['--foreground', '--port', '9312']);
    expect(got.schemas).toBe('/schemas');
  });

  it.each(['nodePath', 'bdPath'] as const)('a recorded %s that has gone: does not start, and says what to do', (key) => {
    const gone = path.join(dir, 'gone (v22) & co', 'tool.exe');
    const r = runDefinition({ ...tools, [key]: gone });
    expect(r.status).toBe(78);
    expect(r.log).toContain('E-SUPERVISOR-AUTOSTART');
    expect(r.log).toContain(gone);
    expect(r.log).toContain('install --supervisor-autostart --beads-dir');
    expect(r.log).toContain(project);
    expect(r.log).toContain('8790');
    expect(fs.existsSync(path.join(out, 'serve.json'))).toBe(false);
  });

  it('the command it logs runs as printed in the shells of this OS, with apra-fleet not on PATH', () => {
    const bin = path.join(dir, "it's (my) bin & co");
    fs.mkdirSync(bin, { recursive: true });
    const args = path.join(dir, 'args.js');
    fs.writeFileSync(args, "require('fs').writeFileSync(process.env.ARGS_OUT, JSON.stringify(process.argv.slice(2)));\n");
    const exe = path.join(bin, WIN ? 'apra-fleet.cmd' : 'apra-fleet');
    fs.writeFileSync(exe, WIN ? `@"${REAL_NODE}" "${args}" %*\r\n` : `#!/bin/sh\nexec "${REAL_NODE}" "${args}" "$@"\n`, { mode: 0o755 });
    process.execPath = exe;
    const { log } = runDefinition({ ...tools, bdPath: path.join(dir, 'gone') });
    const printed = log.trim().split('then run: ')[1];
    const forms = WIN ? printed.split('   or   ') : [printed];
    expect(forms).toHaveLength(WIN ? 2 : 1);
    for (const form of forms) {
      const ARGS_OUT = path.join(out, 'args.json');
      fs.rmSync(ARGS_OUT, { force: true });
      const opts = { env: { ...process.env, ARGS_OUT }, encoding: 'utf8' as const, timeout: 25_000 };
      const r = !WIN ? spawnSync('/bin/sh', ['-c', form], opts)
        : form.startsWith('PowerShell:') ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(form.replace('PowerShell: ', ''), 'utf16le').toString('base64')], opts)
          : spawnSync(NOT_NODE, ['/d', '/s', '/c', `"${form.replace(/^cmd:\s+/, '')}"`], { ...opts, windowsVerbatimArguments: true });
      expect(fs.existsSync(ARGS_OUT), `${form}\n${r.stderr}`).toBe(true);
      expect(JSON.parse(fs.readFileSync(ARGS_OUT, 'utf8'))).toEqual(['install', '--supervisor-autostart', '--beads-dir', project, '--supervisor-port', '8790']);
    }
  }, 60_000);
});
