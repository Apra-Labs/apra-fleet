/**
 * The check that decides whether stored cloud secrets and the git sign-ins made
 * from them are deleted, on real files: only what is certain counts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLEET_DIR } from './test-helpers.js';
import { cloudSyncEnded, HUB_CREDENTIALS_PATH, INSTALL_ID_PATH } from '../src/services/cloud-joined.js';

const CONFIG = path.join(FLEET_DIR, 'config.json');
const clean = () => { for (const f of [CONFIG, HUB_CREDENTIALS_PATH, INSTALL_ID_PATH]) fs.rmSync(f, { recursive: true, force: true }); };
/** null: no such file. 'dir': there, but it cannot be read. */
const put = (file: string, content: string | null) => { if (content === 'dir') fs.mkdirSync(file); else if (content !== null) fs.writeFileSync(file, content); };
const ON = '{"cloud":{"deviceSync":true}}';

describe('cloudSyncEnded', () => {
  beforeEach(() => { fs.mkdirSync(FLEET_DIR, { recursive: true }); clean(); });
  afterEach(clean);

  it.each<[string, string | null, string | null, string | null, 'left' | 'off' | null]>([
    ['never joined', null, null, null, null],
    ['never joined, an old credential file', null, '{}', '{}', null],
    ['joined and on', 'id', '{}', ON, null],
    ['left: the credential file is gone', 'id', null, ON, 'left'],
    ['credential file damaged', 'id', '{"ser', ON, null],
    ['credential file empty', 'id', '', ON, null],
    ['credential file unreadable', 'id', 'dir', ON, null],
    ['switched off', 'id', '{}', '{"cloud":{"deviceSync":false}}', 'off'],
    ['no switch', 'id', '{}', '{"cloud":{}}', 'off'],
    ['no cloud part', 'id', '{}', '{"logging":{}}', 'off'],
    ['config missing', 'id', '{}', null, null],
    ['config empty', 'id', '{}', '', null],
    ['config damaged', 'id', '{}', '{"cloud":{"deviceSync":fal', null],
    ['config unreadable', 'id', '{}', 'dir', null],
    ['config is a list', 'id', '{}', '[]', null],
    ['config is null', 'id', '{}', 'null', null],
    ['cloud is no object', 'id', '{}', '{"cloud":"off"}', null],
    ['cloud is a list', 'id', '{}', '{"cloud":[]}', null],
    ['the switch is a text', 'id', '{}', '{"cloud":{"deviceSync":"false"}}', null],
    ['the switch is null', 'id', '{}', '{"cloud":{"deviceSync":null}}', null],
  ])('%s', (_n, installId, credentials, config, ended) => {
    put(INSTALL_ID_PATH, installId); put(HUB_CREDENTIALS_PATH, credentials); put(CONFIG, config);
    expect(cloudSyncEnded()).toBe(ended);
  });
});

describe('cloudSyncEnded, a file that cannot even be looked at', () => {
  it.each(['EACCES', 'EPERM', 'EBUSY', 'EIO'])('%s says nothing', (code) => {
    clean();
    put(INSTALL_ID_PATH, 'id'); put(CONFIG, ON);
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    try { expect(cloudSyncEnded(() => false)).toBeNull(); } finally { spy.mockRestore(); clean(); }
  });
});

describe('the example workflow and its guide', () => {
  // Both decide with the same lines whether to ask for a secret that is then stored locally.
  const LIST: [string, object[], 'use' | 'ask' | 'stop'][] = [
    ['no such secret', [{ name: 'other', scope: 'persistent' }], 'ask'],
    ['a local one', [{ name: 'k', scope: 'persistent' }], 'use'],
    ['a cloud one', [{ name: 'k', scope: 'cloud' }], 'use'],
    ['a cloud one that is not available now', [{ name: 'k', scope: 'cloud', unavailable: 'why' }], 'stop'],
    ['a cloud one that is not available now, and a local one', [{ name: 'k', scope: 'persistent', wins: 'local' }, { name: 'k', scope: 'cloud', unavailable: 'why' }], 'use'],
  ];
  it.each(['examples/workflows/email-notify/main.mjs', 'docs/email-workflow-guide.md'])('%s', (file) => {
    const text = fs.readFileSync(path.resolve(file), 'utf-8').replace(/\r/g, '');
    const lines = /const entries = [\s\S]*?(?=\n+if \(!hasCredential\))/.exec(text)?.[0];
    expect(lines).toBeDefined();
    const decide = new Function('credList', 'credentialName', 'process', 'console', `${lines}; return hasCredential ? 'use' : 'ask';`);
    for (const [what, list, expected] of LIST) {
      let got: string;
      try { got = decide(list, 'k', { exit: () => { throw new Error('exit'); } }, { error: () => {} }); } catch { got = 'stop'; }
      expect(got, what).toBe(expected);
    }
  });
});
