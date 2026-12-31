/**
 * Local text embedder for the KB: turns queries and documents into vectors
 * with the model the KB config selects (embedding.model), lazily.
 *
 * Runtime: the two packages transformers.js v4 itself runs on --
 * onnxruntime-web (ONNX Runtime compiled to WebAssembly) and
 * @huggingface/tokenizers (pure JS) -- driven directly, with pooling and
 * normalization done here. Not @huggingface/transformers: in Node its entry
 * point imports onnxruntime-node, a native addon that loads its .node binding
 * at import time, plus sharp (another native addon). The fleet server ships
 * as a Node SEA whose require() resolves builtins only, and build-sea.mjs's
 * loader {'.node': 'empty'} hides a native addon at BUILD time, so it would
 * only fail at RUNTIME -- the exact way better-sqlite3 once caused a silent
 * total KB outage (see the header of ../sqlite-provider.ts). Nothing on this
 * module's import graph is a native addon; tests/knowledge/kb-embed-check-dist-e2e.test.ts
 * asserts it (the built CLI embeds with a real model while process.dlopen
 * throws, in the main thread and the embed worker).
 *
 * WASM binary: onnxruntime-web's 'onnxruntime-web/wasm' entry is the bundle
 * variant, whose Emscripten glue is inlined (no runtime import() of a sibling
 * .mjs, which a SEA cannot do); only the ~14 MB ort-wasm-simd-threaded.wasm
 * must be supplied, and it is handed over as bytes (env.wasm.wasmBinary), so
 * no file path is ever resolved by the runtime. Decision: in the SEA binary
 * the .wasm is embedded as a SEA asset (WASM_SEA_ASSET, added by
 * scripts/gen-sea-config.mjs), so the binary is version-locked to the glue it
 * was bundled with and works offline; in plain Node it is read from the
 * installed onnxruntime-web package. The model itself is never shipped: the
 * model store downloads it on first use.
 *
 * Threads: the model loads and runs in a worker thread (worker-runtime.ts ->
 * embed-worker.ts -> ort-runtime.ts), never on the server's main thread,
 * because one onnxruntime-web session.run is seconds of synchronous CPU that
 * would otherwise freeze every tool call and /health. Inside the worker,
 * numThreads 1 -- the threaded build would spawn its own workers from a
 * script URL, which a SEA does not have.
 *
 * Failure policy: any download or load failure (or a worker that dies, or a
 * document batch during which the worker finished no text for
 * EMBEDDER_DOC_BATCH_DEADLINE_MS) moves
 * the embedder to failed, logged once per attempt with the reason;
 * embedQuery/embedDocuments then resolve to null (never throw or reject) so
 * callers fall back to keyword and anchor search. A failed load is retried in
 * the background after a bounded backoff (embedderRetryDelayMs: 60 s, doubling,
 * capped at 15 min), never left failed for the life of the process; onReady
 * listeners (the embed queue) hear when a retry succeeds.
 *
 * Start-up: warmUp() starts the load in the background without waiting. The
 * embed queue calls it after a KB opens with vectors already stored, so
 * semantic search comes back after a restart without any write.
 */
import fs from 'node:fs';
import { logLine, logWarn } from '../../../utils/log-helpers.js';
import { KB_CONFIG_PATH, readEmbeddingModelSetting, readEmbeddingModelSettingChecked } from '../kb-config.js';
import { ModelStore } from './model-store.js';
import {
  resolveEmbeddingModel,
  type EmbeddingModelChoice,
  type EmbeddingProfile,
} from './profiles.js';
import type { EmbeddingRuntime, EmbeddingRuntimeFactory } from './ort-runtime.js';
import { createWorkerRuntime, EmbedWorkerLostError } from './worker-runtime.js';

export type { EmbeddingRuntime, EmbeddingRuntimeFactory } from './ort-runtime.js';
export { poolAndNormalize, createInProcessOrtRuntime } from './ort-runtime.js';
export { WASM_SEA_ASSET, EMBED_WORKER_SEA_ASSET, loadOrtWasmBinary, EmbedWorkerLostError } from './worker-runtime.js';

export type EmbedderState =
  | { state: 'idle'; modelId: string; revision: string }
  | { state: 'loading'; modelId: string; revision: string }
  | { state: 'downloading'; modelId: string; revision: string }
  | { state: 'ready'; modelId: string; revision: string; dims: number }
  | { state: 'disabled' }
  | { state: 'failed'; modelId?: string; revision?: string; reason: string };

export type EmbedderLog = (message: string) => void;

export interface EmbedderOptions {
  choice: EmbeddingModelChoice;
  store?: ModelStore;
  runtimeFactory?: EmbeddingRuntimeFactory;
  log?: EmbedderLog;
  /** Retry backoff after a failed load (defaults: EMBEDDER_RETRY_INITIAL_MS, EMBEDDER_RETRY_MAX_MS). */
  retry?: { initialMs?: number; maxMs?: number };
  /** No-progress watchdog for a document batch (default EMBEDDER_DOC_BATCH_DEADLINE_MS). */
  docBatchDeadlineMs?: number;
}

/** First retry after a failed model load. */
export const EMBEDDER_RETRY_INITIAL_MS = 60_000;
/** Longest wait between load retries. */
export const EMBEDDER_RETRY_MAX_MS = 15 * 60_000;
/**
 * No-progress watchdog for a document batch: a worker that finishes no text
 * (of any request) for this long while a batch waits is treated as hung:
 * terminated, the embedder marked failed (so the embed queue releases its
 * rebuild claim) and retried after the backoff. Each text is truncated to the
 * model's token limit, so one text is seconds even on a slow host; a large
 * batch, or one queued behind other batches or queries, keeps resetting it.
 * A runtime that reports no activity (lastActivityAt) gets it as a total.
 */
export const EMBEDDER_DOC_BATCH_DEADLINE_MS = 5 * 60_000;

/** Wait before retry number `failures` (1-based): initial, doubling, capped at max. */
export function embedderRetryDelayMs(
  failures: number,
  initialMs = EMBEDDER_RETRY_INITIAL_MS,
  maxMs = EMBEDDER_RETRY_MAX_MS,
): number {
  return Math.min(maxMs, initialMs * 2 ** Math.max(0, failures - 1));
}

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} s`;
}

const defaultLog: EmbedderLog = (m) => logWarn('kb_embedding', m);

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Query vectors kept per embedder (see Embedder.embedQuery); 384 dims -> ~1.5 KB each. */
export const QUERY_VECTOR_CACHE_SIZE = 256;

export class Embedder {
  private readonly choice: EmbeddingModelChoice;
  private readonly store: ModelStore;
  private readonly runtimeFactory: EmbeddingRuntimeFactory;
  private readonly log: EmbedderLog;
  private current: EmbedderState;
  private runtime: EmbeddingRuntime | null = null;
  private loading: Promise<EmbeddingRuntime | null> | null = null;
  private readonly retryInitialMs: number;
  private readonly retryMaxMs: number;
  private readonly docBatchDeadlineMs: number;
  /**
   * Consecutive failures -- failed loads and lost workers -- driving the
   * backoff. Reset only when a document batch succeeds, not when a load
   * succeeds: a worker that loads and then dies on the same batch keeps
   * backing off further instead of reloading every 60 s.
   */
  private failures = 0;
  /** Failures since the runtime was last ready: for the recovery log line only. */
  private failedSinceReady = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private readonly readyListeners = new Set<() => void>();
  /** Query text -> vector (or the in-flight embedding), oldest first. See embedQuery. */
  private readonly queryCache = new Map<string, Promise<Float32Array | null>>();
  /** Set by retire(): replaced by a model switch, never loads again. */
  private retiredFlag = false;
  /** Model folder signature (ModelStore.folderSignature) when the last load failed. */
  private failedFolderSig: string | null = null;

  constructor(opts: EmbedderOptions) {
    this.choice = opts.choice;
    this.retryInitialMs = opts.retry?.initialMs ?? EMBEDDER_RETRY_INITIAL_MS;
    this.retryMaxMs = opts.retry?.maxMs ?? EMBEDDER_RETRY_MAX_MS;
    this.docBatchDeadlineMs = opts.docBatchDeadlineMs ?? EMBEDDER_DOC_BATCH_DEADLINE_MS;
    this.store = opts.store ?? new ModelStore();
    this.runtimeFactory = opts.runtimeFactory ?? createOrtRuntime;
    this.log = opts.log ?? defaultLog;
    this.current = opts.choice.kind === 'disabled'
      ? { state: 'disabled' }
      : { state: 'idle', modelId: opts.choice.profile.modelId, revision: opts.choice.profile.revision };
  }

  /** Loading is reported as downloading while the model store is fetching the model's files. */
  get state(): EmbedderState {
    const cur = this.current;
    if (cur.state === 'loading' && this.choice.kind === 'enabled' && this.store.isDownloading?.(this.choice.profile)) {
      return { state: 'downloading', modelId: cur.modelId, revision: cur.revision };
    }
    return cur;
  }

  /** The active profile, or null when embedding is disabled. */
  get profile(): EmbeddingProfile | null {
    return this.choice.kind === 'enabled' ? this.choice.profile : null;
  }
  get modelId(): string | null { return this.profile?.modelId ?? null; }
  get revision(): string | null { return this.profile?.revision ?? null; }
  /** Vector size: the loaded model's, else the profile's (undefined for a not-yet-loaded custom model). */
  get dims(): number | undefined { return this.runtime?.dims ?? this.profile?.dims; }
  get tokenLimit(): number | null { return this.profile?.tokenLimit ?? null; }
  /**
   * True once retire() ran: this embedder was replaced by a model switch.
   * Embed calls resolve to null and nothing loads; a caller that still holds
   * it (an embed queue mid-batch) should fetch the current one again.
   */
  get retired(): boolean { return this.retiredFlag; }

  /**
   * Start loading the model in the background if nothing has started it yet
   * (state idle). Never waits, never throws; a no-op when disabled, loading,
   * ready, or failed (a failed load retries on its own timer).
   */
  warmUp(): void {
    if (this.retiredFlag) return;
    if (this.choice.kind !== 'enabled' || this.current.state !== 'idle') return;
    void this.ensureLoaded();
  }

  /**
   * While failed and no load is in flight: when the model folder changed
   * since the failure (an offline `kb model import`, or another process
   * finishing the download), load now instead of after the backoff. Never
   * waits, never throws.
   */
  retryIfModelChanged(): void {
    if (this.retiredFlag || this.choice.kind !== 'enabled' || this.current.state !== 'failed' || this.runtime || this.loading) return;
    const profile = this.choice.profile;
    if (typeof this.store.folderSignature !== 'function') return;
    let sig: string;
    try { sig = this.store.folderSignature(profile); } catch { return; }
    if (this.failedFolderSig === null || sig === this.failedFolderSig) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.log(`embedding model folder for ${profile.modelId}@${profile.revision} changed; retrying the load now`);
    this.loading = this.load(profile);
  }

  /** Call cb each time a load succeeds (first load or a retry). Returns an unsubscribe. */
  onReady(cb: () => void): () => void {
    this.readyListeners.add(cb);
    return () => { this.readyListeners.delete(cb); };
  }

  /**
   * Embed a search query (profile query prefix applied). Null when disabled or failed.
   *
   * Query vectors are cached per text (LRU, QUERY_VECTOR_CACHE_SIZE entries)
   * for the life of this embedder, which is bound to one model id and
   * revision, so a repeated query -- a session prime re-asking the same
   * situation, or concurrent identical queries -- never re-runs the model.
   * Concurrent calls for the same text share one in-flight embedding. A null
   * (failed) result is not cached. Each caller gets its own copy.
   */
  async embedQuery(text: string): Promise<Float32Array | null> {
    const hit = this.queryCache.get(text);
    if (hit) {
      // Refresh recency.
      this.queryCache.delete(text);
      this.queryCache.set(text, hit);
      const v = await hit;
      return v ? v.slice() : null;
    }
    // High priority: a search query goes ahead of background document batches.
    const pending = this.embedWith([text], this.profile?.queryPrefix ?? '', 'high').then((out) => (out ? out[0] : null));
    this.queryCache.set(text, pending);
    while (this.queryCache.size > QUERY_VECTOR_CACHE_SIZE) {
      this.queryCache.delete(this.queryCache.keys().next().value as string);
    }
    const v = await pending;
    if (!v) {
      if (this.queryCache.get(text) === pending) this.queryCache.delete(text);
      return null;
    }
    return v.slice();
  }

  /** Embed documents (profile doc prefix applied). Null when disabled or failed. */
  async embedDocuments(texts: string[]): Promise<Float32Array[] | null> {
    if (texts.length === 0) return this.choice.kind === 'enabled' && this.current.state !== 'failed' ? [] : null;
    return this.embedWith(texts, this.profile?.docPrefix ?? '');
  }

  private async embedWith(texts: string[], prefix: string, priority: 'high' | 'normal' = 'normal'): Promise<Float32Array[] | null> {
    try {
      const runtime = await this.ensureLoaded();
      if (!runtime) return null;
      const run = runtime.embed(texts.map((t) => prefix + t), { priority });
      // Queries have their own deadline (QUERY_EMBED_DEADLINE_MS in the caller).
      if (priority === 'high') return await run;
      const out = await this.withinDocDeadline(runtime, run);
      if (out) this.failures = 0;
      return out;
    } catch (err) {
      if (err instanceof EmbedWorkerLostError) {
        // The worker died under this request: the runtime is gone (onLost has
        // normally marked the embedder failed already).
        this.markLost(err.message);
        return null;
      }
      // A run error on one input is not a load failure: the model stays ready.
      this.log(`embedding failed for ${this.modelId ?? 'model'}: ${errMessage(err)}`);
      return null;
    }
  }

  /**
   * Wait for a document batch while the runtime makes progress: it times out
   * only after docBatchDeadlineMs with no text finished (lastActivityAt; the
   * whole wait for a runtime that does not report it). A runtime that stalls
   * is hung: marked lost (failed, backoff) and closed, which terminates the
   * worker. Resolves null on timeout.
   */
  private async withinDocDeadline(runtime: EmbeddingRuntime, run: Promise<Float32Array[]>): Promise<Float32Array[] | null> {
    let timer: NodeJS.Timeout | undefined;
    const started = Date.now();
    const timedOut = new Promise<null>((resolve) => {
      const arm = (ms: number) => {
        timer = setTimeout(() => {
          const idle = Date.now() - Math.max(started, runtime.lastActivityAt?.() ?? started);
          if (idle >= this.docBatchDeadlineMs) resolve(null);
          else arm(this.docBatchDeadlineMs - idle);
        }, ms);
        timer.unref?.();
      };
      arm(this.docBatchDeadlineMs);
    });
    try {
      const out = await Promise.race([run, timedOut]);
      if (out) return out;
    } finally {
      if (timer) clearTimeout(timer);
    }
    run.catch(() => undefined); // close() below rejects it
    if (this.runtime === runtime) {
      this.markLost(`the embed worker finished no text for ${seconds(this.docBatchDeadlineMs)} during a document batch; embed worker terminated`);
    }
    // Not awaited: a stuck terminate must not hold the caller (and its rebuild claim).
    void Promise.resolve().then(() => runtime.close?.()).catch(() => undefined);
    return null;
  }

  /** The runtime died on its own (worker crash/exit): failed, keyword search keeps serving. */
  private markLost(reason: string): void {
    if (!this.runtime || this.choice.kind !== 'enabled') return;
    const profile = this.choice.profile;
    this.runtime = null;
    this.loading = null;
    this.current = { state: 'failed', modelId: profile.modelId, revision: profile.revision, reason };
    const delay = this.scheduleRetry(profile);
    this.log(`embedding model ${profile.modelId}@${profile.revision} stopped, semantic search off (keyword and anchor search remain): ${reason}; retrying in ${seconds(delay)}`);
  }

  /**
   * Arm the next load attempt after the backoff for the current failure count.
   * Records the model folder signature, so retryIfModelChanged skips the
   * backoff only when the folder really changed after this failure (a lost
   * worker as well as a failed load). Returns the wait.
   */
  private scheduleRetry(profile: EmbeddingProfile): number {
    try { this.failedFolderSig = this.store.folderSignature?.(profile) ?? null; } catch { this.failedFolderSig = null; }
    this.failures++;
    this.failedSinceReady++;
    const delay = embedderRetryDelayMs(this.failures, this.retryInitialMs, this.retryMaxMs);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.retiredFlag) return;
      if (this.current.state !== 'failed' || this.runtime || this.loading) return;
      this.loading = this.load(profile);
    }, delay);
    this.retryTimer.unref?.();
    return delay;
  }

  /**
   * Release the loaded runtime (terminates the embed worker). The embedder can
   * load again on the next embed call. Never throws.
   */
  async close(): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const runtime = this.runtime ?? (this.loading ? await this.loading.catch(() => null) : null);
    if (this.retryTimer) clearTimeout(this.retryTimer); // a load that failed while closing
    this.retryTimer = null;
    this.runtime = null;
    this.loading = null;
    this.failures = 0;
    this.failedSinceReady = 0;
    if (this.choice.kind === 'enabled') {
      this.current = { state: 'idle', modelId: this.choice.profile.modelId, revision: this.choice.profile.revision };
    }
    try { await runtime?.close?.(); } catch { /* shutting down */ }
  }

  /**
   * Stop this embedder for good: it was replaced by a model switch. Releases
   * the runtime like close(), drops onReady listeners, and from now on every
   * embed call resolves to null without loading anything. Never throws.
   */
  async retire(): Promise<void> {
    this.retiredFlag = true;
    this.readyListeners.clear();
    this.queryCache.clear();
    await this.close();
  }

  private ensureLoaded(): Promise<EmbeddingRuntime | null> {
    if (this.retiredFlag) return Promise.resolve(null);
    if (this.runtime) return Promise.resolve(this.runtime);
    if (this.choice.kind === 'disabled' || this.current.state === 'failed') return Promise.resolve(null);
    if (!this.loading) this.loading = this.load(this.choice.profile);
    return this.loading;
  }

  private async load(profile: EmbeddingProfile): Promise<EmbeddingRuntime | null> {
    const ids = { modelId: profile.modelId, revision: profile.revision };
    this.current = { state: 'loading', ...ids };
    let reason: string;
    try {
      const stored = await this.store.ensure({ kind: 'enabled', profile });
      if (stored.state === 'ready') {
        const runtime = await this.runtimeFactory(profile, stored.dir);
        if (this.retiredFlag) {
          // Replaced while loading (a retire() that timed out waiting for this
          // load): never keep a worker alive for a model nobody uses.
          this.loading = null;
          try { await runtime.close?.(); } catch { /* best effort */ }
          return null;
        }
        this.runtime = runtime;
        this.current = { state: 'ready', ...ids, dims: runtime.dims };
        this.loading = null;
        runtime.onLost?.((reason) => { if (this.runtime === runtime) this.markLost(reason); });
        if (this.failedSinceReady > 0) {
          const n = this.failedSinceReady;
          this.log(`embedding model ${profile.modelId}@${profile.revision} loaded after ${n} failure${n === 1 ? '' : 's'}; semantic search on`);
          this.failedSinceReady = 0;
        }
        for (const cb of [...this.readyListeners]) {
          try { cb(); } catch { /* a listener must not break the load */ }
        }
        return runtime;
      }
      reason = stored.state === 'failed' ? stored.reason : `model store returned ${stored.state}`;
    } catch (err) {
      reason = `load failed: ${errMessage(err)}`;
    }
    this.current = { state: 'failed', ...ids, reason };
    this.loading = null;
    const delay = this.scheduleRetry(profile);
    this.log(`embedding model ${profile.modelId}@${profile.revision} unavailable, semantic search off (keyword and anchor search remain): ${reason}; retrying in ${seconds(delay)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Process-wide embedder (lazy): built from the KB config on first use.
// ---------------------------------------------------------------------------

let shared: Embedder | null = null;
/** Identity of the choice `shared` was built from (see choiceKey). */
let sharedKey: string | null = null;
/** True while a test pinned `shared` (_setEmbedderForTest): no config re-read. */
let pinned = false;
/** KB config file signature (see configSignature) when it was last read. */
let lastConfigSig: string | null = null;

/**
 * A stable identity for a resolved embedding choice: 'disabled', or the whole
 * profile as JSON (two custom objects naming the same model with different
 * prefixes or pooling are different choices).
 */
export function embeddingChoiceKey(choice: EmbeddingModelChoice): string {
  return choice.kind === 'disabled' ? 'disabled' : JSON.stringify(choice.profile);
}

/**
 * Cheap signature of the KB config file: mtime (ns), size and inode, or
 * 'absent'. One stat, no read and no JSON parse.
 */
function configSignature(): string {
  try {
    const st = fs.statSync(KB_CONFIG_PATH, { bigint: true });
    return `${st.mtimeNs}:${st.size}:${st.ino}`;
  } catch {
    return 'absent';
  }
}

/**
 * The process embedder for this host's KB config; constructing it loads nothing.
 *
 * Re-read on change: every call compares the KB config file's signature
 * (mtime, size, inode -- one stat, no JSON parse when unchanged) with the one
 * seen last. When it changed, embedding.model is read and resolved again and,
 * if the resolved choice differs, the process embedder is switched (as by
 * switchEmbedder). This is how a change made by another process -- the
 * `apra-fleet kb embedding` CLI, a kb_setup call served elsewhere, a hand
 * edit -- reaches a running server without a restart. A value that does not
 * resolve (or a file that cannot be parsed) keeps the current embedder and
 * logs one warning; it never fails the caller.
 */
export function getEmbedder(): Embedder {
  if (!shared) {
    lastConfigSig = configSignature();
    const choice = resolveEmbeddingModel(readEmbeddingModelSetting(), (m) => logWarn('kb_config', m));
    shared = new Embedder({ choice });
    sharedKey = embeddingChoiceKey(choice);
    return shared;
  }
  if (!pinned) reloadIfConfigChanged();
  return shared;
}

function reloadIfConfigChanged(): void {
  const sig = configSignature();
  if (sig === lastConfigSig) return;
  lastConfigSig = sig;
  const current = describeShared();
  const read = readEmbeddingModelSettingChecked();
  if (!read.ok) {
    logWarn('kb_config', `${read.reason}; keeping the current embedding model (${current})`);
    return;
  }
  let problem: string | null = null;
  const choice = resolveEmbeddingModel(read.raw, (m) => { problem ??= m; });
  if (problem !== null) {
    logWarn('kb_config', `KB config changed but ${String(problem).replace(/; using the default [^;]*$/, '')}; keeping the current embedding model (${current})`);
    return;
  }
  const old = installEmbedder(choice);
  if (old) {
    logLine('kb_config', `KB config changed: embedding model switched from ${current} to ${describeShared()}`);
    void old.retire().catch(() => undefined);
  }
}

function describeShared(): string {
  const p = shared?.profile;
  if (!shared) return 'not set';
  return p ? `${p.modelId}@${p.revision}` : 'none';
}

/**
 * Make `choice` the process embedder when it differs from the current one.
 * Returns the replaced embedder (to retire) or null when nothing changed.
 */
function installEmbedder(choice: EmbeddingModelChoice): Embedder | null {
  const key = embeddingChoiceKey(choice);
  if (!shared || key === sharedKey) return null;
  const old = shared;
  shared = new Embedder({ choice });
  sharedKey = key;
  return old;
}

/**
 * Switch the process embedder to `choice` without a restart. The new embedder
 * is installed BEFORE the old one is shut down, so a query never finds no
 * embedder; the old one is retired (its worker terminated, bounded by
 * timeoutMs, and it never loads again). Returns true when a switch happened,
 * false when the process has not built its embedder yet (getEmbedder reads
 * the config when first needed) or the choice is the one already active.
 * Vectors are stored per model id, revision and dims, so a switch never mixes
 * vectors: the embed queues re-embed under the new model on their next run
 * (any KB read or write kicks one). Never throws.
 */
export async function switchEmbedder(choice: EmbeddingModelChoice, timeoutMs = 2000): Promise<boolean> {
  // The caller usually just wrote the config: take that write as seen, so the
  // next getEmbedder does not re-read and re-resolve the same value.
  if (shared && !pinned) lastConfigSig = configSignature();
  const old = installEmbedder(choice);
  if (!old) return false;
  await boundedWait(old.retire(), timeoutMs);
  return true;
}

async function boundedWait(p: Promise<void>, timeoutMs: number): Promise<void> {
  let t: NodeJS.Timeout | undefined;
  await Promise.race([
    p.catch(() => undefined),
    new Promise<void>((r) => { t = setTimeout(r, timeoutMs); t.unref?.(); }),
  ]);
  if (t) clearTimeout(t);
}

/** Current state of the process embedder, without loading anything. */
export function getEmbeddingState(): EmbedderState {
  return getEmbedder().state;
}

/**
 * Server shutdown: terminate the process embedder's worker, bounded so a stuck
 * worker can never hang the stop. Never throws.
 */
export async function shutdownEmbedder(timeoutMs = 2000): Promise<void> {
  const e = shared;
  if (!e) return;
  await boundedWait(e.close(), timeoutMs);
}

/** Tests only: replace (or with null, reset) the process embedder. */
export function _setEmbedderForTest(e: Embedder | null): void {
  shared = e;
  sharedKey = null;
  pinned = e !== null;
  lastConfigSig = null;
}

// ---------------------------------------------------------------------------
// onnxruntime-web runtime (in a worker thread)
// ---------------------------------------------------------------------------

/**
 * Default runtime factory: the model loads and runs in a worker thread
 * (worker-runtime.ts, embed-worker.ts), never on the calling thread.
 */
export const createOrtRuntime: EmbeddingRuntimeFactory = (profile, dir) => createWorkerRuntime(profile, dir);
