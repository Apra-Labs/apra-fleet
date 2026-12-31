// Finds bash for the deploy kit tests: Git for Windows' bash on Windows (never the WSL launcher in
// System32), the bash on PATH elsewhere. null when there is none (the tests then skip with the reason).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function findBash() {
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
      if (!base) continue;
      const p = path.join(base, 'Git', 'bin', 'bash.exe');
      if (fs.existsSync(p)) return p;
    }
    return null;
  }
  const r = spawnSync('bash', ['--version'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? 'bash' : null;
}
