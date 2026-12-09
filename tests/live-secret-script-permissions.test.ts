/**
 * A script-file live secret runs with its bound secrets in its environment, so
 * a script another user can change is a way to read them. Linux/macOS refuse
 * such a script (script-unsafe) at registration and before every run; Windows
 * warns, best-effort, from the script's ACL.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  helperScriptAclWarning,
  helperScriptFiles,
  helperScriptWritableByOthers,
  type ScriptPermDeps,
} from '../src/services/live-secret-runner.js';
import { mintLiveSecret } from '../src/services/live-secret-cache.js';
import { LiveSecretError } from '../src/services/live-secret-runner.js';
import type { LiveSecretRecord } from '../src/services/credential-store.js';

const ME = 1000;
const MYGROUP = 1000;

function deps(files: Record<string, { mode: number; uid?: number; gid?: number }>): ScriptPermDeps {
  return {
    stat: (p) => {
      const f = files[p];
      if (!f) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { mode: f.mode, uid: f.uid ?? ME, gid: f.gid ?? MYGROUP };
    },
    uid: ME,
    gid: MYGROUP,
  };
}

describe('helperScriptWritableByOthers (POSIX rules)', () => {
  const dir = '/home/u/bin';
  const file = `${dir}/mint.sh`;
  const okDir = { mode: 0o040755 };

  it('a script only its owner can write runs', () => {
    expect(helperScriptWritableByOthers(file, deps({ [file]: { mode: 0o100755 }, [dir]: okDir }))).toBeNull();
  });

  it('group-writable by the user-private group (umask 002) runs', () => {
    expect(helperScriptWritableByOthers(file, deps({ [file]: { mode: 0o100775 }, [dir]: okDir }))).toBeNull();
  });

  it('a root-owned script runs', () => {
    expect(helperScriptWritableByOthers(file, deps({ [file]: { mode: 0o100755, uid: 0 }, [dir]: okDir }))).toBeNull();
  });

  it('writable by other users is refused, naming the path and the fix', () => {
    const r = helperScriptWritableByOthers(file, deps({ [file]: { mode: 0o100777 }, [dir]: okDir }));
    expect(r).toContain(file);
    expect(r).toContain('0777');
    expect(r).toContain('chmod go-w');
  });

  it('writable by another group is refused', () => {
    expect(helperScriptWritableByOthers(file, deps({ [file]: { mode: 0o100775, gid: 50 }, [dir]: okDir }))).toMatch(/writable by group 50/);
  });

  it('owned by another user is refused', () => {
    expect(helperScriptWritableByOthers(file, deps({ [file]: { mode: 0o100755, uid: 1001 }, [dir]: okDir }))).toMatch(/owned by another user \(uid 1001\)/);
  });

  it('in a folder others can write without the sticky bit is refused; with the sticky bit it runs', () => {
    expect(helperScriptWritableByOthers(file, deps({ [file]: { mode: 0o100755 }, [dir]: { mode: 0o040777 } }))).toMatch(/without the sticky bit/);
    expect(helperScriptWritableByOthers(file, deps({ [file]: { mode: 0o100755 }, [dir]: { mode: 0o041777 } }))).toBeNull();
  });

  it('a missing script is left to the launch to report', () => {
    expect(helperScriptWritableByOthers(file, deps({}))).toBeNull();
  });
});

describe('helperScriptFiles', () => {
  it('the program plus absolute args that are existing files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-files-'));
    try {
      const script = path.join(tmp, 'mint.js');
      fs.writeFileSync(script, '');
      expect(helperScriptFiles('/usr/bin/node', [script, '--flag', 'relative.js', path.join(tmp, 'missing.js')])).toEqual(['/usr/bin/node', script]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('helperScriptAclWarning (Windows, best-effort)', () => {
  const file = 'C:\\kb\\mint.ps1';

  it('warns when Users can modify the script', () => {
    const out = `${file} BUILTIN\\Administrators:(I)(F)\n             NT AUTHORITY\\SYSTEM:(I)(F)\n             BUILTIN\\Users:(I)(M)\n             HOST\\me:(I)(F)\n\nSuccessfully processed 1 files; Failed processing 0 files\n`;
    const w = helperScriptAclWarning(file, out);
    expect(w).toMatch(/^WARNING: helper script C:\\kb\\mint\.ps1 is writable by BUILTIN\\Users/);
  });

  it('warns for Everyone and Authenticated Users with write rights', () => {
    const out = `${file} Everyone:(W)\n             NT AUTHORITY\\Authenticated Users:(I)(F)\n`;
    expect(helperScriptAclWarning(file, out)).toMatch(/Everyone, NT AUTHORITY\\Authenticated Users/);
  });

  it('read-only access for Users is fine', () => {
    const out = `${file} BUILTIN\\Administrators:(I)(F)\n             BUILTIN\\Users:(I)(RX)\n             HOST\\me:(I)(F)\n`;
    expect(helperScriptAclWarning(file, out)).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('mintLiveSecret refuses an unsafe script before running it (POSIX)', () => {
  it('script-unsafe, and the script never ran', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-unsafe-'));
    try {
      const marker = path.join(tmp, 'ran');
      const script = path.join(tmp, 'mint.sh');
      fs.writeFileSync(script, `#!/bin/sh\ntouch ${marker}\necho '{"token":"t","expires_at":"2099-01-01T00:00:00Z"}'\n`);
      fs.chmodSync(script, 0o777);
      const record: LiveSecretRecord = { kind: 'live', name: 'UNSAFE_LIVE', program: script, args: [], bindings: [], network_policy: 'allow', allowedMembers: '*', created_at: new Date().toISOString() };
      let caught: unknown;
      try { await mintLiveSecret(record); } catch (err) { caught = err; }
      expect(caught).toBeInstanceOf(LiveSecretError);
      expect((caught as LiveSecretError).reasonCode).toBe('script-unsafe');
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
