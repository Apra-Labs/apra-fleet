/**
 * ModelStore through an injected download seam: lazy first download, the
 * disabled choice, sha256 rejection, re-download of a corrupt file, local
 * folders, and one shared download for concurrent first requests.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  resolveEmbeddingModel,
  BUILTIN_EMBEDDING_PROFILES,
  DEFAULT_EMBEDDING_PROFILE,
  type EmbeddingModelChoice,
  type EmbeddingProfile,
} from '../../src/services/knowledge/embedding/profiles.js';
import { ModelStore, type ModelDownloadFn } from '../../src/services/knowledge/embedding/model-store.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** A built-in-shaped profile whose pinned hashes match the given file bodies. */
function pinnedProfile(bodies: Record<string, string>): EmbeddingProfile {
  return {
    ...BUILTIN_EMBEDDING_PROFILES[DEFAULT_EMBEDDING_PROFILE],
    source: {
      kind: 'hub',
      repo: 'Test/tiny-model',
      revision: 'abc123',
      files: Object.entries(bodies).map(([p, b]) => ({ path: p, sha256: sha(b) })),
    },
  };
}

/** Fake download seam serving bodies by the file path at the end of the URL. */
function fakeDownload(bodies: Record<string, string>, opts: { delayMs?: number } = {}) {
  const fn = vi.fn<ModelDownloadFn>(async (url, dest) => {
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    const rel = url.split('/resolve/abc123/')[1];
    if (!(rel in bodies)) throw new Error(`404 ${rel}`);
    fs.writeFileSync(dest, bodies[rel]);
  });
  return fn;
}

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-embed-store-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
describe('ModelStore', () => {
  const bodies = { 'config.json': '{"a":1}', 'onnx/model_quantized.onnx': 'ONNX-BYTES' };

  it('constructing the store downloads nothing; the first ensure() does', async () => {
    const download = fakeDownload(bodies);
    const store = new ModelStore({ modelsDir: tmp, download });
    expect(download).not.toHaveBeenCalled();
    const state = await store.ensure({ kind: 'enabled', profile: pinnedProfile(bodies) });
    expect(state.state).toBe('ready');
    expect(download).toHaveBeenCalledTimes(2);
    const dir = path.join(tmp, 'Test', 'tiny-model@abc123');
    expect(state.state === 'ready' && state.dir).toBe(dir);
    expect(fs.readFileSync(path.join(dir, 'onnx', 'model_quantized.onnx'), 'utf-8')).toBe('ONNX-BYTES');
  });

  it("'none' -> disabled without any download", async () => {
    const download = fakeDownload(bodies);
    const store = new ModelStore({ modelsDir: tmp, download });
    expect(await store.ensure({ kind: 'disabled' })).toEqual({ state: 'disabled' });
    expect(download).not.toHaveBeenCalled();
  });

  it('sha256 mismatch on a built-in profile -> failed and the bad file removed', async () => {
    const profile = pinnedProfile(bodies);
    const download = fakeDownload({ ...bodies, 'onnx/model_quantized.onnx': 'TAMPERED' });
    const store = new ModelStore({ modelsDir: tmp, download });
    const state = await store.ensure({ kind: 'enabled', profile });
    expect(state.state).toBe('failed');
    expect(state.state === 'failed' && state.reason).toMatch(/sha256 mismatch.*onnx\/model_quantized\.onnx/);
    // Staged download: no model folder, no staging leftovers; only the resume
    // folder (never a model folder), without the bad file.
    expect(fs.existsSync(path.join(tmp, 'Test', 'tiny-model@abc123'))).toBe(false);
    expect(fs.readdirSync(path.join(tmp, 'Test'))).toEqual(['tiny-model@abc123.partial']);
    expect(fs.existsSync(path.join(tmp, 'Test', 'tiny-model@abc123.partial', 'onnx', 'model_quantized.onnx'))).toBe(false);
  });

  it('a corrupt file already on disk is re-downloaded', async () => {
    const profile = pinnedProfile(bodies);
    const dir = path.join(tmp, 'Test', 'tiny-model@abc123');
    fs.mkdirSync(path.join(dir, 'onnx'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), bodies['config.json']);
    fs.writeFileSync(path.join(dir, 'onnx', 'model_quantized.onnx'), 'CORRUPT');
    const download = fakeDownload(bodies);
    const state = await new ModelStore({ modelsDir: tmp, download }).ensure({ kind: 'enabled', profile });
    expect(state.state).toBe('ready');
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('a download failure -> failed with the reason', async () => {
    const download = vi.fn<ModelDownloadFn>(async () => { throw new Error('ECONNREFUSED'); });
    const state = await new ModelStore({ modelsDir: tmp, download }).ensure({ kind: 'enabled', profile: pinnedProfile(bodies) });
    expect(state.state === 'failed' && state.reason).toMatch(/ECONNREFUSED/);
  });

  it('a local folder path resolves without any download', async () => {
    const folder = path.join(tmp, 'air-gapped');
    fs.mkdirSync(path.join(folder, 'onnx'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'onnx', 'model_quantized.onnx'), 'x');
    const choice = resolveEmbeddingModel({ path: folder, pooling: 'cls' }, vi.fn()) as EmbeddingModelChoice;
    const download = fakeDownload(bodies);
    const state = await new ModelStore({ modelsDir: tmp, download }).ensure(choice);
    expect(state, JSON.stringify(state)).toMatchObject({ state: 'ready', dir: folder });
    expect(download).not.toHaveBeenCalled();
  });

  it('a missing local folder -> failed, no download', async () => {
    const choice = resolveEmbeddingModel({ path: path.join(tmp, 'nope') }, vi.fn());
    const download = fakeDownload(bodies);
    const state = await new ModelStore({ modelsDir: tmp, download }).ensure(choice);
    expect(state.state === 'failed' && state.reason).toMatch(/does not exist/);
    expect(download).not.toHaveBeenCalled();
  });

  it('two concurrent first requests trigger one download', async () => {
    const download = fakeDownload(bodies, { delayMs: 20 });
    const store = new ModelStore({ modelsDir: tmp, download });
    const choice: EmbeddingModelChoice = { kind: 'enabled', profile: pinnedProfile(bodies) };
    const [a, b] = await Promise.all([store.ensure(choice), store.ensure(choice)]);
    expect(a.state).toBe('ready');
    expect(b).toBe(a);
    expect(download).toHaveBeenCalledTimes(2); // one per file, once
  });
});
