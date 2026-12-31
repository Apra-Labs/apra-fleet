/**
 * credentials.json carries version 2.0 while it holds a live secret (a release
 * before live secrets cannot read that record) and 1.0 otherwise, so an older
 * release keeps reading a file with static secrets only. A file from a newer
 * major version is refused loudly instead of being half-read.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BASE_FILE_VERSION,
  LIVE_FILE_VERSION,
  credentialDelete,
  credentialList,
  credentialSet,
  credentialFileVersion,
} from '../src/services/credential-store.js';

let dataDir: string;
let credPath: string;
const originalDataDir = process.env.APRA_FLEET_DATA_DIR;

const live = (name: string) => ({ kind: 'live', name, program: process.execPath, args: ['x.js'], bindings: [], network_policy: 'allow', allowedMembers: '*', created_at: '2026-01-01T00:00:00.000Z' });
const version = () => JSON.parse(fs.readFileSync(credPath, 'utf-8')).version;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-version-'));
  process.env.APRA_FLEET_DATA_DIR = dataDir;
  credPath = path.join(dataDir, 'credentials.json');
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.APRA_FLEET_DATA_DIR;
  else process.env.APRA_FLEET_DATA_DIR = originalDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('credentials.json version', () => {
  it('static secrets only: 1.0, the version every release reads', () => {
    credentialSet('VER_STATIC', 'v', true, 'allow');
    expect(version()).toBe(BASE_FILE_VERSION);
    expect(BASE_FILE_VERSION).toBe('1.0');
  });

  it('2.0 while a live secret is stored, back to 1.0 once it is deleted', () => {
    fs.writeFileSync(credPath, JSON.stringify({ version: '1.0', credentials: { VER_LIVE: live('VER_LIVE') } }));
    credentialSet('VER_OTHER', 'v', true, 'allow'); // any save
    expect(version()).toBe(LIVE_FILE_VERSION);
    expect(LIVE_FILE_VERSION).toBe('2.0');
    expect(credentialDelete('VER_LIVE')).toBe(true);
    expect(version()).toBe(BASE_FILE_VERSION);
    expect(credentialList().map((c) => c.name)).toEqual(['VER_OTHER']);
  });

  it('credentialFileVersion decides from the records alone', () => {
    expect(credentialFileVersion({ credentials: {} })).toBe('1.0');
    expect(credentialFileVersion({ credentials: { a: { name: 'a', network_policy: 'allow' } } })).toBe('1.0');
    expect(credentialFileVersion({ credentials: { a: live('a') } })).toBe('2.0');
  });

  it('a file from a newer major version is refused with the fix, not half-read', () => {
    fs.writeFileSync(credPath, JSON.stringify({ version: '3.0', credentials: {} }));
    expect(() => credentialList()).toThrow(/version 3\.0, written by a newer apra-fleet .* Upgrade apra-fleet/);
  });

  it('a 2.x file is read', () => {
    fs.writeFileSync(credPath, JSON.stringify({ version: '2.1', credentials: {} }));
    expect(credentialList()).toEqual([]);
  });
});
