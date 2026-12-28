import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { FLEET_DIR } from '../src/paths.js';
import { runCloud } from '../src/cli/cloud.js';
import { checkMainFolder, gitAccountKey, isWithin, memberOrdersFact, readCloudMemberSettings, writeCloudMemberSettings } from '../src/services/cloud-member-settings.js';
import { _resetCache } from '../src/services/user-config.js';

const CONFIG = path.join(FLEET_DIR, 'config.json');
const write = (v: unknown) => { fs.mkdirSync(FLEET_DIR, { recursive: true }); fs.writeFileSync(CONFIG, typeof v === 'string' ? v : JSON.stringify(v)); _resetCache(); };
const read = () => JSON.parse(fs.readFileSync(CONFIG, 'utf-8'));
let dir: string;
beforeEach(() => {
  fs.rmSync(CONFIG, { force: true });
  _resetCache();
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'main-folder-')));
});
async function cli(...args: string[]): Promise<{ code: number; out: string; err: string; told: number }> {
  const r = { code: 0, out: '', err: '', told: 0 };
  r.code = await runCloud(args, { out: (l) => { r.out += `${l}\n`; }, err: (l) => { r.err += `${l}\n`; }, tellCloud: async () => { r.told++; } });
  return r;
}

describe('the fact for the heartbeat', () => {
  it('sync off, no main folder, and a main folder', () => {
    write({ cloud: { mainFolder: dir } });
    expect(memberOrdersFact()).toEqual({ orders: [] });
    write({ cloud: { deviceSync: true } });
    expect(memberOrdersFact()).toEqual({ orders: ['addMember', 'removeMember'] });
    // The server notices a change that the command made beside it.
    writeCloudMemberSettings({ mainFolder: dir });
    expect(memberOrdersFact()).toEqual({ orders: ['addMember', 'removeMember'], mainFolder: dir });
  });
  it('a relative or damaged setting is none', () => {
    write({ cloud: { deviceSync: true, mainFolder: 'members' } });
    expect(readCloudMemberSettings()).toEqual({ allowedGit: [] });
    write('{');
    expect(readCloudMemberSettings()).toEqual({ allowedGit: [] });
  });
});

describe('apra-fleet cloud main-folder', () => {
  it('sets, shows and clears it, keeps the other settings, and tells the cloud at once', async () => {
    write({ cloud: { deviceSync: true }, logging: { previewChars: 5 } });
    expect(await cli('main-folder', dir)).toMatchObject({ code: 0, told: 1, out: `Main folder: ${dir}\n` });
    expect(read()).toEqual({ cloud: { deviceSync: true, mainFolder: dir }, logging: { previewChars: 5 } });
    expect((await cli('main-folder')).out.trim()).toBe(dir);
    expect(await cli('main-folder', '--clear')).toMatchObject({ code: 0, told: 1 });
    expect(read()).toEqual({ cloud: { deviceSync: true }, logging: { previewChars: 5 } });
  });
  it('a damaged settings file is not overwritten', async () => {
    write('{ "cloud": ');
    expect(await cli('main-folder', dir)).toMatchObject({ code: 1, told: 0 });
    expect(fs.readFileSync(CONFIG, 'utf-8')).toBe('{ "cloud": ');
  });
  it('stores the folder that a link leads to', async () => {
    const link = path.join(dir, 'link');
    const to = path.join(dir, 'to');
    fs.mkdirSync(to);
    fs.symlinkSync(to, link, 'junction');
    await cli('main-folder', link);
    expect(read().cloud.mainFolder).toBe(to);
  });
  it('refuses what it must not be', async () => {
    const file = path.join(dir, 'file');
    fs.writeFileSync(file, '');
    for (const [p, why] of [
      [path.join(dir, 'none'), 'does not exist'], [file, 'not a folder'], [path.parse(dir).root, 'root of a drive'],
      [FLEET_DIR, 'data of apra-fleet'], [path.dirname(FLEET_DIR), /home folder|data of apra-fleet/],
    ] as const) {
      fs.mkdirSync(FLEET_DIR, { recursive: true });
      const r = await cli('main-folder', p);
      expect([p, r.code], r.err).toEqual([p, 1]);
      expect(r.err).toMatch(why);
    }
    expect(fs.existsSync(CONFIG)).toBe(false);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    expect(checkMainFolder(home, home)).toEqual({ ok: false, why: 'it is the home folder' });
    expect(checkMainFolder(dir, home)).toEqual({ ok: false, why: 'the home folder is in it' });
    fs.mkdirSync(path.join(home, 'members'));
    expect(checkMainFolder(path.join(home, 'members'), home)).toEqual({ ok: true, folder: path.join(home, 'members') });
    expect(fs.readdirSync(path.join(home, 'members'))).toEqual([]);
  });
});

describe('apra-fleet cloud sync', () => {
  it('on and off write the switch and keep the rest; status only reads', async () => {
    write({ logging: { previewChars: 5 } });
    expect((await cli('sync', 'status')).out).toMatch(/: off\n.*not joined/);
    expect(read()).toEqual({ logging: { previewChars: 5 } });
    expect(await cli('sync', 'on')).toMatchObject({ code: 0, told: 1 });
    expect(read()).toEqual({ logging: { previewChars: 5 }, cloud: { deviceSync: true } });
    expect((await cli('sync', 'status')).out).toMatch(/: on\n/);
    expect(await cli('sync', 'on')).toMatchObject({ code: 0, told: 0 });
    expect(await cli('sync', 'off')).toMatchObject({ code: 0, told: 0 });
    expect(read()).toEqual({ logging: { previewChars: 5 }, cloud: { deviceSync: false } });
  });
  it('joined: on says that no restart is needed, off names the restart and what it removes', async () => {
    fs.mkdirSync(FLEET_DIR, { recursive: true });
    const file = path.join(FLEET_DIR, 'hub-credentials.json');
    fs.writeFileSync(file, JSON.stringify({ server: 'https://cloud.invalid', workspaceId: 'w', deviceId: 'd', installId: 'i', credential: 'fake' }));
    try {
      expect((await cli('sync', 'on')).out).toMatch(/without a restart.*after failed tries within 30/);
      expect((await cli('sync', 'off')).out).toMatch(/uploads nothing more[\s\S]*sprint and member orders[\s\S]*apra-fleet restart[\s\S]*do not come back/);
    } finally { fs.rmSync(file); }
  });
  it('a damaged file is not overwritten; wrong words change nothing', async () => {
    write('{ "cloud": ');
    expect((await cli('sync', 'on')).code).toBe(1);
    expect((await cli('sync', 'status')).out).toContain('not readable');
    expect(fs.readFileSync(CONFIG, 'utf-8')).toBe('{ "cloud": ');
    fs.rmSync(CONFIG);
    for (const a of [['sync'], ['sync', 'maybe'], ['sync', 'on', 'now']]) expect((await cli(...a)).code).toBe(1);
    expect(fs.existsSync(CONFIG)).toBe(false);
  });
});

describe('apra-fleet cloud allow-git', () => {
  it('adds, lists and removes, without case', async () => {
    expect(await cli('allow-git', 'GitHub.com/Acme')).toMatchObject({ code: 0, told: 0 });
    await cli('allow-git', 'github.com/acme');
    await cli('allow-git', 'git.example.com/other');
    expect((await cli('allow-git')).out).toBe('github.com/acme\ngit.example.com/other\n');
    await cli('allow-git', 'github.com/ACME', '--remove');
    expect(readCloudMemberSettings().allowedGit).toEqual(['git.example.com/other']);
  });
  it.each(['github.com', 'acme/shop', 'https://github.com/acme', 'github.com/acme/shop', 'github.com/*', '*/*'])('%s is no account', async (a) => {
    expect(gitAccountKey(a)).toBeNull();
    expect((await cli('allow-git', a)).code).toBe(1);
  });
  it('an unknown command or a word too much changes nothing', async () => {
    for (const a of [['other'], ['main-folder', dir, '--clear'], ['allow-git', '--remove'], ['allow-git', 'github.com/a', '--force']]) expect((await cli(...a)).code).toBe(1);
    expect(fs.existsSync(CONFIG)).toBe(false);
  });
});

it('isWithin: names that only begin the same are no parents', () => {
  expect(isWithin(path.join(dir, 'ab'), path.join(dir, 'a'))).toBe(false);
  expect(isWithin(path.join(dir, 'a', 'b'), path.join(dir, 'a'))).toBe(true);
  expect(isWithin(path.join(dir, '..x'), dir)).toBe(true);
  expect(isWithin(dir, dir)).toBe(true);
  if (process.platform !== 'linux') expect(isWithin(path.join(dir, 'A', 'b').toUpperCase(), path.join(dir, 'a'))).toBe(true);
});
