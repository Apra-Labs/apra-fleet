/**
 * The real embedder runtime from the built CLI: `node dist/index.js kb
 * embed-check --model-dir <tiny model>` loads an ONNX model through
 * onnxruntime-web (WASM) in the embed worker thread and embeds one text. No
 * mock runtime and no network. Scope: the tiny generated model
 * (tests/helpers/tiny-embedding-model.ts), not the default model, run through
 * `node dist`, not the SEA binary (its embedded WASM asset is not exercised
 * here). Runs in `npm test` on every CI OS (ubuntu, macos arm64, windows), so
 * a platform where the WASM runtime cannot load and embed in a worker fails CI.
 *
 * It also checks the embedder's no-native-addon claim (embedder.ts header):
 * the child runs with process.dlopen replaced by a function that records the
 * addon and throws, in the main thread and (via inherited execArgv) in the
 * embed worker, so loading any native .node addon on this path fails the run.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeTinyModel, TINY_DIMS } from '../helpers/tiny-embedding-model.js';

const ROOT = path.resolve(__dirname, '..', '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.js');

let scratch: string;

beforeAll(() => {
  if (!fs.existsSync(DIST_INDEX)) throw new Error(`built CLI missing at ${DIST_INDEX}: run npm run build first`);
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-embed-check-dist-')));
});

afterAll(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

describe('kb embed-check on the built CLI with a real tiny model', { timeout: 120_000 }, () => {
  it('loads the model through onnxruntime-web in the worker and embeds, with no native addon loaded', () => {
    const model = writeTinyModel(path.join(scratch, 'tiny'));
    const marker = path.join(scratch, 'dlopen.log');
    const guard = path.join(scratch, 'no-native.cjs');
    fs.writeFileSync(guard, [
      "const fs = require('node:fs');",
      'process.dlopen = function (_module, filename) {',
      `  fs.appendFileSync(${JSON.stringify(marker)}, String(filename) + '\\n');`,
      "  throw new Error('native addon loaded: ' + filename);",
      '};',
      '',
    ].join('\n'));
    const env: NodeJS.ProcessEnv = { ...process.env, APRA_FLEET_DATA_DIR: path.join(scratch, 'data') };
    const r = spawnSync(process.execPath, ['--require', guard, DIST_INDEX, 'kb', 'embed-check', '--model-dir', model, '--text', 'hello world'], {
      cwd: scratch, env, encoding: 'utf-8', timeout: 90_000, windowsHide: true,
    });
    const out = `${r.stdout}\n${r.stderr}`;
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf-8') : '', 'native addons loaded').toBe('');
    expect(r.status, out).toBe(0);
    const line = r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? '';
    const result = JSON.parse(line) as { ok: boolean; dims?: number; revision?: string; origin?: string };
    expect(result, out).toMatchObject({ ok: true, dims: TINY_DIMS, revision: 'local' });
  });
});
