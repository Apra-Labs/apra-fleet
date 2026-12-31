/**
 * Test embed workers: the REAL worker protocol (embed-worker-core.ts
 * serveEmbedWorker) serving a fake runtime defined in the test, bundled with
 * esbuild and started through the REAL main-thread side (worker-runtime.ts
 * createWorkerRuntime). Only the model is fake.
 *
 * busyRuntimeSource(ms) is CPU-bound like onnxruntime-web WASM: each text
 * spins the thread for ms milliseconds without yielding, which is what froze
 * the server's event loop when embedding ran on the main thread.
 */
import fs from 'node:fs';
import path from 'node:path';
import { threadId } from 'node:worker_threads';
import { build } from 'esbuild';
import type { EmbedWorkerSpawn } from '../../src/services/knowledge/embedding/worker-runtime.js';

const ROOT = path.resolve(__dirname, '..', '..');
const CORE = path.join(ROOT, 'src', 'services', 'knowledge', 'embedding', 'embed-worker-core.ts');

/** Bundle a worker whose runtime factory is the given JS expression (profile, dir) => Promise<EmbeddingRuntime>. */
export async function testWorkerSpawn(factoryExpr: string, workerData?: unknown): Promise<EmbedWorkerSpawn> {
  const out = await build({
    stdin: {
      contents: [
        `import { parentPort, workerData } from 'node:worker_threads';`,
        `import { serveEmbedWorker } from ${JSON.stringify(CORE)};`,
        `serveEmbedWorker(parentPort, ${factoryExpr});`,
      ].join('\n'),
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
  });
  return { script: { script: out.outputFiles[0].text, eval: true, origin: 'esbuild-source' }, workerData };
}

/** JS source of a CPU-bound fake runtime: dims 4, each text spins busyMs then yields a deterministic vector. */
export function busyRuntimeSource(busyMs: number): string {
  return `async (profile, dir) => ({
    dims: 4,
    async embed(texts) {
      return texts.map((t) => {
        const until = Date.now() + ${busyMs};
        let x = 0;
        while (Date.now() < until) x += Math.sqrt(x + 1);
        const v = new Float32Array(4);
        for (let i = 0; i < t.length; i++) v[i % 4] += t.charCodeAt(i);
        v[3] += x > 0 ? 0 : 1;
        return v;
      });
    },
  })`;
}

/** One text's CPU-bound work, as a recording runtime logged it. */
export interface WorkRecord { text: string; start: number; end: number; threadId: number }

/**
 * JS source of the busyRuntimeSource fake that also appends one WorkRecord
 * line (Date.now() bounds of the spin and the worker_threads threadId) to
 * logFile per text.
 */
export function recordingRuntimeSource(busyMs: number, logFile: string): string {
  return `async (profile, dir) => ({
    dims: 4,
    async embed(texts) {
      const fs = require('node:fs');
      const { threadId } = require('node:worker_threads');
      return texts.map((t) => {
        const start = Date.now();
        const until = start + ${busyMs};
        let x = 0;
        while (Date.now() < until) x += Math.sqrt(x + 1);
        fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ text: t, start, end: Date.now(), threadId }) + '\\n');
        const v = new Float32Array(4);
        for (let i = 0; i < t.length; i++) v[i % 4] += t.charCodeAt(i);
        v[3] += x > 0 ? 0 : 1;
        return v;
      });
    },
  })`;
}

/** The same recording fake, run in-process on this thread (the pre-worker behaviour, as a control). */
export function recordingInProcessRuntime(busyMs: number, logFile: string) {
  return {
    dims: 4,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((t) => {
        const start = Date.now();
        const until = start + busyMs;
        let x = 0;
        while (Date.now() < until) x += Math.sqrt(x + 1);
        fs.appendFileSync(logFile, JSON.stringify({ text: t, start, end: Date.now(), threadId }) + '\n');
        const v = new Float32Array(4);
        for (let i = 0; i < t.length; i++) v[i % 4] += t.charCodeAt(i);
        v[3] += x > 0 ? 0 : 1;
        return v;
      });
    },
  };
}

/** The WorkRecords a recording runtime wrote, in order. */
export function readWorkLog(logFile: string): WorkRecord[] {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as WorkRecord);
}

/**
 * Run fn while a 5 ms interval ticks on this thread; return the Date.now() of
 * every tick. The interval runs 50 ms before and after fn too, so ticks exist
 * even when fn blocks the event loop for its whole run.
 */
export async function recordMainThreadTicks<T>(fn: () => Promise<T>): Promise<{ result: T; ticks: number[] }> {
  const ticks: number[] = [];
  const timer = setInterval(() => { ticks.push(Date.now()); }, 5);
  const settle = () => new Promise((r) => setTimeout(r, 50));
  try {
    await settle();
    const result = await fn();
    await settle();
    return { result, ticks };
  } finally {
    clearInterval(timer);
  }
}

/**
 * Main-thread ticks that fired strictly inside a record's spin. A spin on this
 * thread blocks the event loop for its whole span, so it can contain none.
 */
export function ticksDuringWork(records: WorkRecord[], ticks: number[]): number {
  return ticks.filter((t) => records.some((r) => r.start < t && t < r.end)).length;
}
