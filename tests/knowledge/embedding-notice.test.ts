import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { embeddingNotice } from '../../src/services/knowledge/embedding/embedding-notice.js';
import { kbEmbeddingCompactLine } from '../../src/tools/check-status.js';
import type { EmbedderState } from '../../src/services/knowledge/embedding/embedder.js';

// The notice names a state, a reason and the command that fixes it; every
// command it names must be a real verb in src/index.ts.

const INDEX_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/index.ts'), 'utf-8');

const FAKE_STATES: Record<string, EmbedderState> = {
  idle: { state: 'idle', modelId: 'm', revision: 'r' },
  loading: { state: 'loading', modelId: 'm', revision: 'r' },
  ready: { state: 'ready', modelId: 'm', revision: 'r', dims: 4 },
  downloading: { state: 'downloading', modelId: 'm', revision: 'r' },
  disabled: { state: 'disabled' },
  failed: { state: 'failed', modelId: 'm', revision: 'r', reason: 'download failed: HTTP 500' },
};

describe('embeddingNotice', () => {
  it.each(['idle', 'loading', 'ready'])('has no notice while %s', (k) => {
    expect(embeddingNotice(FAKE_STATES[k])).toBeNull();
  });

  it('is null for an unknown state (reading never fails)', () => {
    expect(embeddingNotice(undefined)).toBeNull();
  });

  it.each([
    ['downloading', 'downloading'],
    ['disabled', 'off'],
    ['failed', 'failed'],
  ])('%s names its state, a reason and a fix', (k, state) => {
    const n = embeddingNotice(FAKE_STATES[k]);
    expect(n?.state).toBe(state);
    expect(n?.reason.length).toBeGreaterThan(0);
    expect(n?.fix).toMatch(/apra-fleet kb /);
    expect(n?.line).toContain(n!.reason);
  });

  it('failed is a WARNING-level line carrying the reason', () => {
    const line = embeddingNotice(FAKE_STATES.failed)!.line;
    expect(line).toMatch(/^WARNING: /);
    expect(line).toContain('HTTP 500');
    expect(kbEmbeddingCompactLine(FAKE_STATES.failed)).toMatch(/^WARNING: /);
  });

  it('every `apra-fleet kb <verb>` a notice names is dispatched in src/index.ts', () => {
    for (const k of ['downloading', 'disabled', 'failed']) {
      const n = embeddingNotice(FAKE_STATES[k])!;
      const verbs = [...(n.fix + ' ' + n.line).matchAll(/apra-fleet kb (\w+)/g)].map(m => m[1]);
      expect(verbs.length).toBeGreaterThan(0);
      for (const v of verbs) expect(INDEX_SRC).toContain(`subCmd === '${v}'`);
    }
  });

  it('compact lines name every state', () => {
    expect(kbEmbeddingCompactLine(FAKE_STATES.ready)).toContain('ready');
    expect(kbEmbeddingCompactLine(FAKE_STATES.loading)).toContain('loading');
    expect(kbEmbeddingCompactLine(FAKE_STATES.idle)).toContain('not loaded yet');
    expect(kbEmbeddingCompactLine(FAKE_STATES.downloading)).toContain('semantic search starting');
    expect(kbEmbeddingCompactLine(FAKE_STATES.disabled)).toContain('semantic search off');
  });
});
