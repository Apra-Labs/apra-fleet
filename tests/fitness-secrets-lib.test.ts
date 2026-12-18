import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SPECIAL_VALUES, sha256Hex, hashCommand, echoCommand, parseHash, actionable, scanForLeaks, Recorder, shellKind,
  // @ts-expect-error -- plain .mjs helper, no type declarations
} from './fitness/secrets/lib/checks.mjs';
// @ts-expect-error -- plain .mjs helper, no type declarations
import { parseMcpBody, toolResult, execOutcome } from './fitness/secrets/lib/mcp-http.mjs';
// @ts-expect-error -- plain .mjs helper, no type declarations
import { sandboxEnv, sandboxHomeDirs } from '../scripts/sandbox-deploy.mjs';

// Pure parts of the secrets fitness suite (tests/fitness/secrets) and the
// sandbox env it runs under. The suite itself needs a built SEA binary and
// runs by hand or on a member; see tests/fitness/secrets/README.md.

describe('fitness values and probes', () => {
  it('values are ASCII, trimmed and unique', () => {
    for (const v of SPECIAL_VALUES) {
      expect(v).toMatch(/^[\x20-\x7e]+$/);
      expect(v).toBe(v.trim());
    }
    expect(new Set(SPECIAL_VALUES).size).toBe(SPECIAL_VALUES.length);
  });

  it('probe commands carry the token and the hash is parsed back', () => {
    for (const kind of ['powershell', 'posix']) {
      expect(hashCommand(kind, '{{secret.X}}')).toContain('{{secret.X}}');
      expect(echoCommand(kind, '{{secret.X}}')).toContain('{{secret.X}}');
    }
    const h = sha256Hex('abc');
    expect(h).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(parseHash(`noise\nH=${h}\n`)).toBe(h);
    expect(parseHash('H=short')).toBeNull();
    expect(shellKind('gitbash')).toBe('posix');
    expect(shellKind('powershell5')).toBe('powershell');
  });

  it('an actionable error names the secret and a fix', () => {
    expect(actionable("Credential 'A' (persistent) has expired. Re-set it ... apra-fleet secret --set A", 'A')).toEqual({ namesSecret: true, namesFix: true });
    expect(actionable('[FAIL] Blocked: credential "A" has network_policy=deny', 'A')).toEqual({ namesSecret: true, namesFix: false });
    expect(actionable('something failed', 'A')).toEqual({ namesSecret: false, namesFix: false });
  });

  it('recorder: any FAIL fails the run; SKIP and INFO do not', () => {
    const r = new Recorder();
    r.add('J1', 'J1.1', 't', 'e', true);
    r.add('J1', 'J1.2', 't', 'e', 'SKIP');
    r.add('J2', 'J2.1', 't', 'e', 'INFO');
    expect(r.summary().verdict).toBe('PASS');
    r.add('J2', 'J2.2', 't', 'e', false);
    expect(r.summary()).toMatchObject({ verdict: 'FAIL', failed: ['J2.2'], counts: { PASS: 1, FAIL: 1, SKIP: 1, INFO: 1 } });
  });

  it('leak scan finds a value in UTF-8 and UTF-16LE files and skips executables', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fit-scan-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.log'), 'x secret-1 y');
      fs.mkdirSync(path.join(dir, 'sub'));
      fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), Buffer.from('z secret-2', 'utf16le'));
      fs.writeFileSync(path.join(dir, 'c.exe'), 'secret-1');
      fs.writeFileSync(path.join(dir, 'clean.json'), '{}');
      const hits = scanForLeaks(dir, ['secret-1', 'secret-2']);
      expect(hits.map((h: { file: string; value: number; encoding: string }) => [path.basename(h.file), h.value, h.encoding]).sort())
        .toEqual([['a.log', 0, 'utf8'], ['b.txt', 1, 'utf16le']]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fitness MCP HTTP parsing', () => {
  it('reads plain JSON and SSE bodies', () => {
    expect(parseMcpBody('application/json', '{"id":1,"result":{}}')).toEqual([{ id: 1, result: {} }]);
    expect(parseMcpBody('text/event-stream', 'event: message\ndata: {"id":2,"result":{"a":1}}\n\n: ping\n\n')).toEqual([{ id: 2, result: { a: 1 } }]);
    expect(parseMcpBody('application/json', '')).toEqual([]);
  });

  it('drops display items and takes the exit code from structuredContent', () => {
    const raw = { content: [{ type: 'text', text: '<apra-fleet-display>hi</apra-fleet-display>' }, { type: 'text', text: 'Exit code: 3' }], structuredContent: { exitCode: 3, stdout: 'o', stderr: 'e' } };
    const r = toolResult(raw);
    expect(r.text).toBe('Exit code: 3');
    expect(execOutcome(r)).toEqual({ exitCode: 3, stdout: 'o', stderr: 'e', failure: null });
    expect(execOutcome(toolResult({ content: [{ type: 'text', text: 'refused' }] }))).toMatchObject({ exitCode: -1, failure: 'no-structured' });
  });
});

describe('sandboxEnv (scripts/sandbox-deploy.mjs --isolate-home)', () => {
  const values = {
    SANDBOX_ROOT: path.join('r', 'fleet-sandbox-x-1'), SANDBOX_ID: 'x-1',
    APRA_FLEET_DATA_DIR: 'd', APRA_FLEET_PORT: '1234', FLEET_SE_DATA_DIR: 's', FLEET_SE_SWEEP_OWNER_DATA_DIR: 'o',
  };
  const base = { HOME: 'realhome', USERPROFILE: 'realprofile', APPDATA: 'ra', LOCALAPPDATA: 'rla', TEMP: 'rt', USERNAME: 'alice', SESSIONNAME: 'Console', PATH: 'p' };

  it('without ISOLATE_HOME only the data dirs and port move', () => {
    const env = sandboxEnv(values, base, 'win32');
    expect(env).toMatchObject({ HOME: 'realhome', USERPROFILE: 'realprofile', USERNAME: 'alice', SESSIONNAME: 'Console', APRA_FLEET_DATA_DIR: 'd', APRA_FLEET_PORT: '1234' });
  });

  it('with ISOLATE_HOME every profile dir is inside the sandbox, the temp dir is the caller own, the pipe name is the sandbox own, and it is headless', () => {
    const env = sandboxEnv({ ...values, ISOLATE_HOME: '1' }, base, 'win32');
    const d = sandboxHomeDirs(values.SANDBOX_ROOT);
    expect(env).toMatchObject({ HOME: d.home, USERPROFILE: d.home, APPDATA: d.appData, LOCALAPPDATA: d.localAppData, TEMP: 'rt', GIT_CONFIG_GLOBAL: d.gitConfig, USERNAME: 'alice-x-1', PATH: 'p' });
    expect(env.SESSIONNAME).toBeUndefined();
    for (const k of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) expect(env[k].startsWith(values.SANDBOX_ROOT)).toBe(true);
    expect(sandboxEnv({ ...values, ISOLATE_HOME: '1', SIMULATE_DESKTOP: '1' }, base, 'win32').SESSIONNAME).toBe('Console');
  });

  it('off Windows the pipe name and session are untouched', () => {
    const env = sandboxEnv({ ...values, ISOLATE_HOME: '1' }, base, 'linux');
    expect(env.USERNAME).toBe('alice');
    expect(env.XDG_CONFIG_HOME.startsWith(values.SANDBOX_ROOT)).toBe(true);
  });
});
