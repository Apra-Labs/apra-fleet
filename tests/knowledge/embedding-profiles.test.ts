import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { logWarn } = vi.hoisted(() => ({ logWarn: vi.fn() }));
vi.mock('../../src/utils/log-helpers.js', async (orig) => ({
  ...(await orig<typeof import('../../src/utils/log-helpers.js')>()),
  logWarn,
}));

import {
  resolveEmbeddingModel,
  BUILTIN_EMBEDDING_PROFILES,
  DEFAULT_EMBEDDING_PROFILE,
} from '../../src/services/knowledge/embedding/profiles.js';
import {
  readEmbeddingModelSetting,
  readEmbeddingModelSettingChecked,
  readKbToolProfileFromDisk,
  KB_CONFIG_PATH,
} from '../../src/services/knowledge/kb-config.js';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-embed-profiles-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });


describe('resolveEmbeddingModel', () => {
  it('absent key -> default profile, no warning', () => {
    const warn = vi.fn();
    const c = resolveEmbeddingModel(undefined, warn);
    expect(c.kind).toBe('enabled');
    expect(c.kind === 'enabled' && c.profile.name).toBe('snowflake-arctic-embed-xs');
    expect(c.kind === 'enabled' && c.profile.dims).toBe(384);
    expect(c.kind === 'enabled' && c.profile.pooling).toBe('cls');
    expect(c.kind === 'enabled' && c.profile.queryPrefix).toBe('Represent this sentence for searching relevant passages: ');
    expect(warn).not.toHaveBeenCalled();
  });

  it('the former default bge-small-en-v1.5 is still selectable by name, with no query prefix', () => {
    const warn = vi.fn();
    const c = resolveEmbeddingModel('bge-small-en-v1.5', warn);
    expect(c.kind === 'enabled' && c.profile).toBe(BUILTIN_EMBEDDING_PROFILES['bge-small-en-v1.5']);
    expect(c.kind === 'enabled' && c.profile.modelId).toBe('Xenova/bge-small-en-v1.5');
    expect(c.kind === 'enabled' && c.profile.queryPrefix).toBe('');
    expect(warn).not.toHaveBeenCalled();
  });

  it("'none' -> disabled", () => {
    expect(resolveEmbeddingModel('none', vi.fn())).toEqual({ kind: 'disabled' });
  });

  it('built-in arctic profiles carry their query instruction prefix and pinned hashes', () => {
    for (const name of ['snowflake-arctic-embed-s', 'snowflake-arctic-embed-xs']) {
      const c = resolveEmbeddingModel(name, vi.fn());
      expect(c.kind === 'enabled' && c.profile.queryPrefix).toBe('Represent this sentence for searching relevant passages: ');
      const src = c.kind === 'enabled' ? c.profile.source : undefined;
      expect(src?.kind).toBe('hub');
      if (src?.kind === 'hub') {
        expect(src.revision).toMatch(/^[0-9a-f]{40}$/);
        for (const f of src.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it('custom object -> its pooling, normalize and prefixes', () => {
    const c = resolveEmbeddingModel(
      { id: 'someone/my-model', revision: '0123456789abcdef0123456789abcdef01234567', pooling: 'mean', normalize: false, query_prefix: 'query: ', doc_prefix: 'passage: ' },
      vi.fn(),
    );
    expect(c.kind).toBe('enabled');
    if (c.kind !== 'enabled') return;
    expect(c.profile.builtin).toBe(false);
    expect(c.profile.pooling).toBe('mean');
    expect(c.profile.normalize).toBe(false);
    expect(c.profile.queryPrefix).toBe('query: ');
    expect(c.profile.docPrefix).toBe('passage: ');
    expect(c.profile.source).toMatchObject({ kind: 'hub', repo: 'someone/my-model', revision: '0123456789abcdef0123456789abcdef01234567' });
  });

  it('a custom hub model without a commit sha is refused by name, and says what to set', () => {
    for (const raw of [{ id: 'a/b' }, { id: 'a/b', revision: 'main' }]) {
      const warn = vi.fn();
      resolveEmbeddingModel(raw, warn);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"revision" must be the model's full 40-character lowercase commit sha/));
    }
  });

  it('two revisions of a custom model are two vector keys', () => {
    const other = 'fedcba9876543210fedcba9876543210fedcba98';
    const one = resolveEmbeddingModel({ id: 'a/b', revision: '0123456789abcdef0123456789abcdef01234567' }, vi.fn());
    const two = resolveEmbeddingModel({ id: 'a/b', revision: other }, vi.fn());
    expect(one.kind === 'enabled' && one.profile.revision).toBe('0123456789abcdef0123456789abcdef01234567');
    expect(two.kind === 'enabled' && two.profile.revision).toBe(other);
  });

  it('every built-in profile is pinned to a commit sha with a sha256 per file', () => {
    for (const p of Object.values(BUILTIN_EMBEDDING_PROFILES)) {
      expect(p.revision).toMatch(/^[0-9a-f]{40}$/);
      if (p.source.kind !== 'hub') throw new Error('built-in profile is not a hub model');
      for (const f of p.source.files) expect(f.sha256, f.path).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('custom local folder path -> local source', () => {
    const c = resolveEmbeddingModel({ path: tmp, pooling: 'cls' }, vi.fn());
    expect(c.kind === 'enabled' && c.profile.source).toEqual({ kind: 'local', path: tmp });
  });

  it.each([
    ['unknown profile name', 'no-such-model'],
    ['number', 42],
    ['array', ['x']],
    ['object without id or path', { pooling: 'cls' }],
    ['bad pooling', { id: 'a/b', revision: '0123456789abcdef0123456789abcdef01234567', pooling: 'max' }],
    ['relative path', { path: 'models/x' }],
    ['traversal id', { id: '../etc', revision: '0123456789abcdef0123456789abcdef01234567' }],
    ['no revision', { id: 'a/b' }],
    ['branch revision', { id: 'a/b', revision: 'main' }],
    ['tag revision', { id: 'a/b', revision: 'v2' }],
    ['short sha', { id: 'a/b', revision: '0123456' }],
    ['uppercase sha', { id: 'a/b', revision: '0123456789ABCDEF0123456789ABCDEF01234567' }],
  ])('malformed (%s) -> default plus a warning, never a throw', (_label, raw) => {
    const warn = vi.fn();
    const c = resolveEmbeddingModel(raw, warn);
    expect(c.kind === 'enabled' && c.profile.name).toBe(DEFAULT_EMBEDDING_PROFILE);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('resolveEmbeddingModel: valid values', () => {
  it('accepts every built-in profile name, each pinned with dims and a token limit', () => {
    const names = Object.keys(BUILTIN_EMBEDDING_PROFILES);
    expect(names).toEqual(['bge-small-en-v1.5', 'snowflake-arctic-embed-s', 'snowflake-arctic-embed-xs']);
    for (const name of names) {
      const warn = vi.fn();
      const c = resolveEmbeddingModel(name, warn);
      expect(c.kind === 'enabled' && c.profile.name).toBe(name);
      expect(c.kind === 'enabled' && c.profile.builtin).toBe(true);
      expect(c.kind === 'enabled' && c.profile.dims).toBe(384);
      expect(c.kind === 'enabled' && c.profile.tokenLimit).toBe(512);
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it('an unknown name is refused with a message naming every valid value', () => {
    const warn = vi.fn();
    resolveEmbeddingModel('no-such-model', warn);
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain('"no-such-model"');
    for (const name of [...Object.keys(BUILTIN_EMBEDDING_PROFILES), 'none']) expect(msg).toContain(name);
  });

  it('a prototype key is not a profile name', () => {
    const warn = vi.fn();
    const c = resolveEmbeddingModel('toString', warn);
    expect(c.kind === 'enabled' && c.profile.name).toBe(DEFAULT_EMBEDDING_PROFILE);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('readEmbeddingModelSetting', () => {
  let prior: string | null;
  beforeEach(() => {
    prior = fs.existsSync(KB_CONFIG_PATH) ? fs.readFileSync(KB_CONFIG_PATH, 'utf-8') : null;
    logWarn.mockClear();
  });
  afterEach(() => {
    if (prior !== null) fs.writeFileSync(KB_CONFIG_PATH, prior);
    else fs.rmSync(KB_CONFIG_PATH, { force: true });
  });
  const write = (raw: string) => {
    fs.mkdirSync(path.dirname(KB_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(KB_CONFIG_PATH, raw);
  };

  it('absent file or key -> undefined, no warning', () => {
    fs.rmSync(KB_CONFIG_PATH, { force: true });
    expect(readEmbeddingModelSetting()).toBeUndefined();
    write(JSON.stringify({ provider: 'sqlite' }));
    expect(readEmbeddingModelSetting()).toBeUndefined();
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('returns the raw embedding.model value', () => {
    write(JSON.stringify({ embedding: { model: 'none' } }));
    expect(readEmbeddingModelSetting()).toBe('none');
    write(JSON.stringify({ embedding: { model: 'snowflake-arctic-embed-s' } }));
    expect(readEmbeddingModelSetting()).toBe('snowflake-arctic-embed-s');
  });

  it('malformed file or embedding value -> undefined with a warning, never a throw, never quoting the file', () => {
    write('{"token_encrypted":"SECRET-BYTES", not json');
    expect(readEmbeddingModelSetting()).toBeUndefined();
    write(JSON.stringify({ embedding: 'oops' }));
    expect(readEmbeddingModelSetting()).toBeUndefined();
    write('[1,2]');
    expect(readEmbeddingModelSetting()).toBeUndefined();
    expect(logWarn).toHaveBeenCalledTimes(3);
    for (const call of logWarn.mock.calls) {
      expect(String(call[1])).toMatch(/using the default embedding model/);
      expect(String(call[1])).not.toContain('SECRET-BYTES');
    }
  });

  it('the checked reader tells an unusable file apart from an absent value', () => {
    fs.rmSync(KB_CONFIG_PATH, { force: true });
    expect(readEmbeddingModelSettingChecked()).toEqual({ ok: true, raw: undefined });
    write(JSON.stringify({ embedding: { model: 'none' } }));
    expect(readEmbeddingModelSettingChecked()).toEqual({ ok: true, raw: 'none' });
    write('{oops');
    expect(readEmbeddingModelSettingChecked().ok).toBe(false);
    write(JSON.stringify({ embedding: ['x'] }));
    expect(readEmbeddingModelSettingChecked().ok).toBe(false);
  });

  it('a malformed embedding key does not break the rest of KB config reading', () => {
    write(JSON.stringify({ provider: 'sqlite', tool_profile: 'developer', embedding: 42 }));
    expect(readEmbeddingModelSetting()).toBeUndefined();
    expect(readKbToolProfileFromDisk().name).toBe('developer');
    write(JSON.stringify({ provider: 'sqlite', tool_profile: 'developer', embedding: { model: { id: '../x' } } }));
    const warn = vi.fn();
    const c = resolveEmbeddingModel(readEmbeddingModelSetting(), warn);
    expect(c.kind === 'enabled' && c.profile.name).toBe(DEFAULT_EMBEDDING_PROFILE);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(readKbToolProfileFromDisk().name).toBe('developer');
  });
});
