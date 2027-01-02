/** Real processes: the mark of a full uninstall is taken back when the process ends before the first removal. */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const win = process.platform === 'win32';
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'services', 'stopped-marker.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uninstall-mark-'));
const script = path.join(dir, 'child.mjs');
let seq = 0;

/**
 * Windows: runs node on a console of its own and, once it is ready, sends the console
 * event that the keyboard sends (0 is Ctrl-C, 1 is Ctrl-Break). Resolves its exit code.
 * Ctrl-C is switched on first: a parent that ignores it hands that down.
 */
function runWithConsoleEvent(args: string[], ready: string, event: 0 | 1): Promise<number> {
  const ps = `Add-Type -TypeDefinition @'
using System; using System.Diagnostics; using System.IO; using System.Runtime.InteropServices; using System.Threading;
public static class K {
  delegate bool H(int e);
  static H stay = e => true;
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(H h, bool add);
  [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(int e, int group);
  public static int Run(string exe, string args, string ready, int e) {
    SetConsoleCtrlHandler(null, false); SetConsoleCtrlHandler(stay, true);
    var p = Process.Start(new ProcessStartInfo(exe, args) { UseShellExecute = false });
    for (int i = 0; i < 300 && !File.Exists(ready) && !p.HasExited; i++) Thread.Sleep(50);
    if (!GenerateConsoleCtrlEvent(e, 0)) { p.Kill(); return -2; }
    if (!p.WaitForExit(15000)) { p.Kill(); return -3; }
    return p.ExitCode;
  }
}
'@
[Console]::Out.Write('code=' + [K]::Run('${process.execPath}', '${args.map(a => `"${a}"`).join(' ')}', '${ready}', ${event}))`;
  return new Promise((res, rej) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { windowsHide: true },
      (err, out) => { const m = /code=(-?\d+)/.exec(out); if (m) res(Number(m[1])); else rej(err ?? new Error(out)); });
  });
}

describe('the stopped mark of a full uninstall', () => {
  beforeAll(async () => {
    await build({
      stdin: {
        contents: `import fs from 'node:fs';
import { holdUninstallMarker } from ${JSON.stringify(SRC)};
const [file, mode] = process.argv.slice(2);
const mark = holdUninstallMarker('/full/path/apra-fleet status', file);
const say = console.error; console.error = (t) => { fs.writeFileSync(file + '.said', t); say(t); };
if (mode === 'throw') throw new Error('failed early');
if (mode === 'keep') await mark.keep();
if (mode === 'done') { await mark.keep(); process.exit(0); }
fs.writeFileSync(file + '.ready', fs.readFileSync(file));
setInterval(() => {}, 1000);`,
        resolveDir: dir, loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'esm', outfile: script, logLevel: 'silent',
      banner: { js: "import { createRequire as cr } from 'node:module'; const require = cr(import.meta.url);" },
    });
  });

  type Interruption = 0 | 1 | 'SIGINT' | 'SIGTERM';
  const readBy = (f: string): string | null => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).by : null);

  /** Runs the child and, when it is ready, interrupts it. `during` is the mark at that moment, `by` the one left at the end. */
  async function run(mode: string, how?: Interruption, before?: object): Promise<{ code: number | null; during: string | null; by: string | null; said: string }> {
    const file = path.join(dir, `mark-${++seq}.json`);
    const ready = `${file}.ready`;
    if (before) fs.writeFileSync(file, JSON.stringify({ stoppedAt: 'x', ...before }));
    let code: number | null;
    if (typeof how === 'number') code = await runWithConsoleEvent([script, file, mode], ready, how);
    else {
      const child = spawn(process.execPath, [script, file, mode], { stdio: 'ignore', windowsHide: true });
      const ended = new Promise<number | null>(r => child.on('exit', r));
      if (how) {
        await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 15_000 });
        child.kill(how);
      }
      code = await ended;
    }
    const said = fs.existsSync(`${file}.said`) ? fs.readFileSync(`${file}.said`, 'utf8') : '';
    return { code, during: readBy(ready), by: readBy(file), said };
  }

  const interruptions: [string, number, Interruption][] = win ? [['Ctrl-C', 130, 0], ['Ctrl-Break', 149, 1]] : [['SIGINT', 130, 'SIGINT'], ['SIGTERM', 143, 'SIGTERM']];

  it.each(interruptions)('%s before the first removal: taken back', async (_n, code, end) => {
    expect(await run('wait', end)).toMatchObject({ code, by: null, during: 'apra-fleet uninstall', said: expect.stringContaining('run: /full/path/apra-fleet status') });
  }, 60_000);

  it.each(interruptions)('%s after the first removal: stays, and ends the process as usual', async (_n, _code, end) => {
    const r = await run('keep', end);
    expect(r.by).toBe('apra-fleet uninstall');
    expect([0, -2, -3]).not.toContain(r.code);
  }, 60_000);

  it('an error before the first removal: taken back; a finished uninstall keeps it', async () => {
    expect(await run('throw')).toMatchObject({ code: 1, by: null });
    expect(await run('done')).toMatchObject({ code: 0, by: 'apra-fleet uninstall' });
  }, 60_000);

  it("a mark of 'apra-fleet stop' stays, one of an earlier broken-off uninstall does not", async () => {
    const [, , end] = interruptions[0];
    expect((await run('wait', end, { by: 'apra-fleet stop' })).by).toBe('apra-fleet stop');
    expect((await run('wait', end, { by: 'apra-fleet uninstall' })).by).toBeNull();
  }, 60_000);
});
