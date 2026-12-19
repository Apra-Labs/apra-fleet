import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The cloud secret sync module throws while it loads: server startup must
// survive it (src/services/cloud-startup.ts imports it lazily in try/catch).
vi.mock('../src/services/cloud-secret-sync.js', () => {
  throw new Error('simulated load failure of the cloud secret sync module');
});

import { startCloudServices, realCloudStartupDeps } from '../src/services/cloud-startup.js';
import { INSTALL_ID_PATH, deviceHasJoined } from '../src/services/cloud-joined.js';
import { tryRememberGitSecretNames, credentialDataDir } from '../src/services/credential-store.js';

afterEach(() => {
  fs.rmSync(INSTALL_ID_PATH, { force: true });
  fs.rmSync(path.join(credentialDataDir(), 'git-secret-names.json'), { recursive: true, force: true });
});

describe('server startup with a cloud module that fails to load', () => {
  it('starts, keeps the heartbeat, and logs nothing on a device that never joined', async () => {
    expect(deviceHasJoined()).toBe(false);
    const logs: string[] = [];
    const handle = await startCloudServices((m) => logs.push(m));
    expect(logs).toEqual([]);
    handle.stop();
  });

  it('logs one line on a joined device', async () => {
    fs.mkdirSync(path.dirname(INSTALL_ID_PATH), { recursive: true });
    fs.writeFileSync(INSTALL_ID_PATH, 'install-1');
    expect(deviceHasJoined()).toBe(true);
    const logs: string[] = [];
    const handle = await startCloudServices((m) => logs.push(m));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^cloud services did not start: secret sync \(.+\)\. The server runs without them\.$/);
    handle.stop();
  });

  it('survives both modules failing, and logs one line when cloud.deviceSync is configured', async () => {
    const logs: string[] = [];
    const boom = () => Promise.reject(new Error('boom'));
    const handle = await startCloudServices((m) => logs.push(m), {
      importDevice: boom, importSync: boom, usesCloud: () => true,
    });
    expect(logs).toEqual(['cloud services did not start: heartbeat (boom); secret sync (boom). The server runs without them.']);
    expect(() => handle.stop()).not.toThrow();

    const quiet: string[] = [];
    await startCloudServices((m) => quiet.push(m), { importDevice: boom, importSync: boom, usesCloud: () => false });
    expect(quiet).toEqual([]);
  });

  it('a throwing usesCloud check reads as not using the cloud', async () => {
    const logs: string[] = [];
    const boom = () => Promise.reject(new Error('boom'));
    await startCloudServices((m) => logs.push(m), {
      importDevice: boom, importSync: boom, usesCloud: () => { throw new Error('config'); },
    });
    expect(logs).toEqual([]);
  });

  it('the real deps decide "uses the cloud" from install-id, never creating it', () => {
    expect(realCloudStartupDeps.usesCloud()).toBe(false);
    expect(fs.existsSync(INSTALL_ID_PATH)).toBe(false);
  });
});

describe('tryRememberGitSecretNames', () => {
  const namesFile = () => path.join(credentialDataDir(), 'git-secret-names.json');

  it('records the names when the list is readable, whatever the cloud state', () => {
    const warn = vi.fn();
    tryRememberGitSecretNames(['A_KEY'], warn, () => false);
    expect(JSON.parse(fs.readFileSync(namesFile(), 'utf8')).names).toEqual(['A_KEY']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('an unreadable list: silent without cloud device sync, one cloud line with it; never throws', () => {
    fs.mkdirSync(path.dirname(namesFile()), { recursive: true });
    fs.writeFileSync(namesFile(), '{not json');
    const warn = vi.fn();
    expect(() => tryRememberGitSecretNames(['A_KEY'], warn, () => false)).not.toThrow();
    expect(() => tryRememberGitSecretNames(['A_KEY'], warn, () => { throw new Error('config'); })).not.toThrow();
    expect(warn).not.toHaveBeenCalled();

    tryRememberGitSecretNames(['A_KEY'], warn, () => true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/could not record the git-backing secret names .*cloud upload keeps all secrets local until it is readable/);
    // An unreadable list is never overwritten.
    expect(fs.readFileSync(namesFile(), 'utf8')).toBe('{not json');
  });

  it('with the real guard, a device that never joined stays silent', () => {
    fs.mkdirSync(path.dirname(namesFile()), { recursive: true });
    fs.mkdirSync(namesFile());
    const warn = vi.fn();
    tryRememberGitSecretNames(['A_KEY'], warn);
    expect(warn).not.toHaveBeenCalled();
  });
});
