/**
 * Model store: puts an embedding model's files on disk, lazily, and says
 * whether it is usable.
 *
 * Models folder (the contract; existing downloads at this path are used
 * as-is, never re-downloaded):
 *   <FLEET_DIR>/models/<owner>/<name>@<revision>/
 *   e.g. <FLEET_DIR>/models/Xenova/bge-small-en-v1.5@ea104dacec62c0de699686887e3f920caeb4f3e3/
 * The repo id keeps its owner/name split, so the folder is also a valid
 * transformers.js local model id relative to <FLEET_DIR>/models. The files
 * keep their hub layout inside it (tokenizer.json, onnx/model_quantized.onnx,
 * ...).
 *
 * - Nothing downloads at construction or import time: the first ensure() call
 *   for a model does it, and concurrent first calls share that one download.
 * - A download is staged: every file goes into a temp folder beside the model
 *   folder (<name>@<revision>.part-<pid>-<random>), each built-in profile file
 *   is sha256-checked, and only a complete, verified set is renamed into
 *   place. A model folder therefore exists only when it is complete: an
 *   interrupted or failed download leaves nothing a later run could take for
 *   a ready model (the staging folder is removed, or, after a killed process,
 *   removed by the next attempt). Files already present and verified in an
 *   existing model folder are copied into the staging folder rather than
 *   downloaded again.
 * - Downloaded bytes survive a failed attempt (and a killed process) in a
 *   resume folder beside the model folder (<name>@<revision>.partial), owned
 *   by one process at a time through <name>@<revision>.partial.lock (holder
 *   pid; a dead holder's lock is taken over). Its name never equals a model
 *   folder, so it is never loaded as a model. The next attempt reuses files
 *   there that already pass sha256 and continues the others with an HTTP Range
 *   request; a server that ignores Range (200) or rejects it (416) gets a full
 *   re-download. A file that fails sha256 -- resumed or not -- is deleted. The
 *   resume folder is removed once the model is in place. When another live
 *   process holds the lock, this attempt downloads into its own staging folder
 *   without resume.
 * - A stall timeout (stallTimeoutMs, default MODEL_DOWNLOAD_STALL_MS) fails a
 *   download only when no bytes arrive for that long; a slow but steady
 *   download never times out. The reason names the stall.
 * - The default download (fetchDownload) honours HTTPS_PROXY, HTTP_PROXY and
 *   NO_PROXY (and their lowercase spellings) through undici's
 *   EnvHttpProxyAgent; plain fetch() ignores them.
 * - Sources, in order, for a built-in profile: the model folder itself (files
 *   already present and verified), then the apra-fleet GitHub release asset
 *   (modelReleaseAssetName in profiles.ts), then Hugging Face (HF_ENDPOINT
 *   honoured). Each file falls through to the next source on any failure of
 *   the previous one (unreachable, HTTP error, stall, sha256 mismatch); a
 *   source that failed to deliver a file is not asked for the later files of
 *   the same attempt. When every source fails the reason names each source
 *   tried and why it failed. Every file is sha256-verified whatever its
 *   source. Custom hub models (no pinned hashes) come from Hugging Face only.
 * - Files already on disk are re-verified once per process.
 * - A local folder (air-gapped installs) is used as-is: no download, no hash.
 *
 * The result is a typed state (ready | disabled | failed {reason}); this
 * module never throws to its caller.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import { FLEET_DIR } from '../../../paths.js';
import { logLine } from '../../../utils/log-helpers.js';
import { serverVersion } from '../../../version.js';
import { ONNX_FILE_FOR_DTYPE, modelReleaseAssetName, type EmbeddingModelChoice, type EmbeddingProfile } from './profiles.js';

export type ModelState =
  | { state: 'ready'; profile: EmbeddingProfile; dir: string }
  | { state: 'disabled' }
  | { state: 'failed'; profile?: EmbeddingProfile; reason: string };

/**
 * Download seam: fetch url into destPath. destPath may already hold bytes of
 * an earlier, interrupted attempt; the seam may continue them (HTTP Range) or
 * overwrite them, but must leave the whole file there on success. Rejects on
 * any failure. signal aborts when the download stalls; a seam that ignores it
 * is still cut off (the store stops waiting). onData, when called with each
 * chunk's size, counts as progress for the stall timeout; growth of destPath
 * counts too, so a seam that never calls it is not mistaken for a stall
 * while it writes.
 */
export type ModelDownloadFn = (
  url: string,
  destPath: string,
  signal?: AbortSignal,
  onData?: (bytes: number) => void,
) => Promise<void>;

export interface ModelStoreOptions {
  /** Root of the models folder; default <FLEET_DIR>/models. */
  modelsDir?: string;
  /** Download seam; default fetchDownload (proxy-aware, resumes partial files). Tests inject a fake. */
  download?: ModelDownloadFn;
  /** Hugging Face endpoint; default HF_ENDPOINT or https://huggingface.co. */
  hubEndpoint?: string;
  /** Fail a download when no bytes arrive for this long; default MODEL_DOWNLOAD_STALL_MS. */
  stallTimeoutMs?: number;
  /**
   * Base URL of the GitHub release holding the built-in model files (asset
   * names appended after a '/'), or several tried in order; null, '' or []
   * turns the release source off. Default: defaultModelReleaseBaseUrls().
   */
  releaseBaseUrl?: string | readonly string[] | null;
  /** Info log for download start and finish; default logLine('kb_embedding', ...). */
  log?: (message: string) => void;
}

/** Default stall timeout: a download with no bytes for this long has failed. */
export const MODEL_DOWNLOAD_STALL_MS = 60 * 1000;

/** Env var overriding the model release base URL ('off', 'none' or empty turns the release source off). */
export const MODEL_RELEASE_URL_ENV = 'APRA_FLEET_MODEL_RELEASE_URL';

/** GitHub repository whose releases carry the built-in model files (same repo as member-fleet-install.ts RELEASE_REPO). */
export const MODEL_RELEASE_REPO = 'Apra-Labs/apra-fleet';

/** A build version with the _<6 hex> commit suffix scripts/build-sea.mjs appends when git is available. */
const SUFFIXED_BUILD_VERSION = /^(v\d+\.\d+\.\d+)_[0-9a-f]{6}$/i;

/**
 * Where the release source looks for model files, in the order tried.
 *
 * Choice: the releases of the RUNNING build's version, not a fixed
 * model-assets release. The release workflow attaches the pinned
 * default-model files to every release it publishes, so an installed build
 * finds the files its own profiles.ts pins with no separate release to create
 * or keep in step with profile changes. The build version is not always a
 * release tag, though:
 *  - an npm/tsc install (no .git) reports a bare v<x.y.z>: the stable tag;
 *  - a CI-built binary reports v<x.y.z>_<sha6> (scripts/build-sea.mjs appends
 *    the commit whenever git is available), whether it ships in the stable
 *    v<x.y.z> release or in the v<x.y.z>_<sha6> prerelease of that commit --
 *    and prereleases are pruned to the newest few per branch.
 * So a suffixed version tries two releases: the exact build tag (the
 * prerelease, while it exists) and then the stable tag with the suffix
 * stripped (the same rule member-fleet-install.ts uses for binaries). Asset
 * names carry the model revision and every file is sha256-verified, so any
 * release carrying the assets is safe to read. A local dev build's version
 * names no published release: the requests 404 and the download falls
 * through to Hugging Face.
 *
 * APRA_FLEET_MODEL_RELEASE_URL overrides it with one base URL (tests point it
 * at a local server; 'off', 'none' or '' turns the release source off).
 */
export function defaultModelReleaseBaseUrls(env: NodeJS.ProcessEnv = process.env, version: string = serverVersion): string[] {
  const override = env[MODEL_RELEASE_URL_ENV];
  if (override !== undefined) {
    const v = override.trim();
    if (v === '' || v === 'off' || v === 'none') return [];
    return [v.replace(/\/+$/, '')];
  }
  const tags = [version];
  const m = SUFFIXED_BUILD_VERSION.exec(version);
  if (m) tags.push(m[1]);
  return tags.map((t) => `https://github.com/${MODEL_RELEASE_REPO}/releases/download/${encodeURIComponent(t)}`);
}

/** First release base URL defaultModelReleaseBaseUrls tries, or null when the release source is off. */
export function defaultModelReleaseBaseUrl(env: NodeJS.ProcessEnv = process.env, version: string = serverVersion): string | null {
  return defaultModelReleaseBaseUrls(env, version)[0] ?? null;
}

/** One place a model file can be downloaded from. */
interface DownloadSource {
  label: string;
  /** Identity for the per-attempt dead-source map (two release tags share a label). */
  key: string;
  url: (repo: string, revision: string, filePath: string) => string;
}

function sizeOf(file: string): number {
  try { return fs.statSync(file).size; } catch { return 0; }
}

/** Parse the first byte position of a Content-Range header (bytes <start>-<end>/<total>). */
function contentRangeStart(header: string | null): number | null {
  const m = header ? /^bytes\s+(\d+)-\d+\/(?:\d+|\*)$/i.exec(header.trim()) : null;
  return m ? Number(m[1]) : null;
}

/**
 * Default download: stream the HTTP body to destPath, abortable at any point.
 * Goes through undici's EnvHttpProxyAgent, so HTTPS_PROXY / HTTP_PROXY /
 * NO_PROXY (and lowercase spellings) apply; global fetch() ignores them. When
 * destPath already holds bytes it asks for the rest with a Range request and
 * appends on 206; on 200 (Range ignored) it rewrites the file whole, and on
 * 416 (partial already as large as, or larger than, the file) it deletes the
 * partial and downloads afresh.
 */
export const fetchDownload: ModelDownloadFn = async (url, destPath, signal, onData) => {
  // Built per call: it reads the proxy variables at construction.
  const dispatcher = new EnvHttpProxyAgent();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const have = sizeOf(destPath);
      const headers: Record<string, string> = { 'accept-encoding': 'identity' };
      if (have > 0) headers.range = `bytes=${have}-`;
      const res = await undiciFetch(url, { redirect: 'follow', signal, headers, dispatcher });
      if (res.status === 416 && have > 0) {
        await res.body?.cancel().catch(() => {});
        fs.rmSync(destPath, { force: true });
        continue;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
      }
      const append = res.status === 206 && have > 0 && contentRangeStart(res.headers.get('content-range')) === have;
      if (res.status === 206 && !append) {
        // A range we did not ask for: start over without one.
        await res.body.cancel().catch(() => {});
        fs.rmSync(destPath, { force: true });
        continue;
      }
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          onData?.(chunk.length);
          cb(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
        counter,
        fs.createWriteStream(destPath, { flags: append ? 'a' : 'w' }),
        signal ? { signal } : {},
      );
      return;
    }
    throw new Error(`server rejected the byte range for ${url} twice`);
  } finally {
    dispatcher.destroy().catch(() => {});
  }
};

export function sha256OfFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * An error's message plus its cause chain: undici rejects with a bare
 * "fetch failed" whose cause carries the real reason (e.g. connect
 * ECONNREFUSED <proxy host:port>), which an operator needs to see.
 */
function errMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  let out = err.message;
  let cause: unknown = (err as { cause?: unknown }).cause;
  for (let depth = 0; cause !== undefined && cause !== null && depth < 3; depth++) {
    const msg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
    const code = (cause as { code?: unknown }).code;
    const part = msg !== '' ? msg : typeof code === 'string' ? code : '';
    if (part !== '' && !out.includes(part)) out += `: ${part}`;
    cause = cause instanceof Error ? (cause as { cause?: unknown }).cause : undefined;
  }
  return out;
}

/** True when a process with this pid is running on this host. */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Rename a complete, verified staging folder to dir; an existing dir is moved
 * aside first and restored if the rename fails, then removed.
 */
function swapIntoPlace(staging: string, dir: string): void {
  const old = fs.existsSync(dir) ? `${dir}.old-${process.pid}-${randomUUID().slice(0, 8)}` : null;
  if (old) fs.renameSync(dir, old);
  try {
    fs.renameSync(staging, dir);
  } catch (err) {
    if (old) fs.renameSync(old, dir);
    throw err;
  }
  if (old) fs.rmSync(old, { recursive: true, force: true });
}

export class ModelStore {
  readonly modelsDir: string;
  private readonly download: ModelDownloadFn;
  private readonly hubEndpoint: string;
  private readonly stallMs: number;
  private readonly releaseBaseUrls: string[];
  private readonly log: (message: string) => void;
  /** One promise per model folder: in flight, or settled ready. Failures are dropped so a later call may retry. */
  private readonly pending = new Map<string, Promise<ModelState>>();
  /** Model folders with a file download in flight right now (progress signal for the embedder state). */
  private readonly downloading = new Map<string, number>();

  constructor(opts: ModelStoreOptions = {}) {
    this.modelsDir = opts.modelsDir ?? path.join(FLEET_DIR, 'models');
    this.download = opts.download ?? fetchDownload;
    this.hubEndpoint = (opts.hubEndpoint ?? process.env.HF_ENDPOINT ?? 'https://huggingface.co').replace(/\/+$/, '');
    this.stallMs = opts.stallTimeoutMs ?? MODEL_DOWNLOAD_STALL_MS;
    const rel = opts.releaseBaseUrl === undefined ? defaultModelReleaseBaseUrls() : opts.releaseBaseUrl;
    const list = rel === null ? [] : typeof rel === 'string' ? [rel] : [...rel];
    this.releaseBaseUrls = [...new Set(list.map((u) => u.trim().replace(/\/+$/, '')).filter((u) => u !== ''))];
    this.log = opts.log ?? ((m) => logLine('kb_embedding', m));
  }

  /** Download sources for a profile, in the order they are tried. */
  private sourcesFor(profile: EmbeddingProfile): DownloadSource[] {
    const out: DownloadSource[] = [];
    const pinned = profile.source.kind === 'hub' && profile.source.files.every((f) => typeof f.sha256 === 'string' && f.sha256 !== '');
    if (profile.builtin && pinned) {
      for (const release of this.releaseBaseUrls) {
        out.push({
          label: 'GitHub release',
          key: `release ${release}`,
          url: (repo, revision, filePath) => `${release}/${modelReleaseAssetName(repo, revision, filePath)}`,
        });
      }
    }
    const hub = this.hubEndpoint;
    out.push({
      label: 'Hugging Face',
      key: 'hub',
      url: (repo, revision, filePath) => `${hub}/${repo}/resolve/${encodeURIComponent(revision)}/${filePath}`,
    });
    return out;
  }

  /**
   * True from the moment a download of this profile's model starts until it
   * ends (every file fetched and verified, or failed): one continuous
   * downloading phase, so a reported state never flaps between files.
   */
  isDownloading(profile: EmbeddingProfile): boolean {
    return (this.downloading.get(this.modelDir(profile)) ?? 0) > 0;
  }

  /** Folder a profile's files live in (the local folder itself for a local profile). */
  modelDir(profile: EmbeddingProfile): string {
    const src = profile.source;
    if (src.kind === 'local') return src.path;
    const parts = src.repo.split('/');
    parts[parts.length - 1] = `${parts[parts.length - 1]}@${src.revision}`;
    return path.join(this.modelsDir, ...parts);
  }

  /**
   * Cheap identity of a profile's model folder (one stat: inode and mtime, or
   * 'absent'). Placing a model (a finished download or `kb model import`)
   * renames a new folder into place, which changes it.
   */
  folderSignature(profile: EmbeddingProfile): string {
    try {
      const st = fs.statSync(this.modelDir(profile), { bigint: true });
      return `${st.ino}:${st.mtimeNs}`;
    } catch {
      return 'absent';
    }
  }

  /** Make the chosen model usable, downloading it on first request. Never throws. */
  ensure(choice: EmbeddingModelChoice): Promise<ModelState> {
    if (choice.kind === 'disabled') return Promise.resolve({ state: 'disabled' });
    const profile = choice.profile;
    const dir = this.modelDir(profile);
    const existing = this.pending.get(dir);
    if (existing) return existing;
    const p = this.materialize(profile, dir).then(
      (state) => {
        if (state.state !== 'ready') this.pending.delete(dir);
        return state;
      },
      (err: unknown): ModelState => {
        this.pending.delete(dir);
        return { state: 'failed', profile, reason: errMessage(err) };
      },
    );
    this.pending.set(dir, p);
    return p;
  }

  private async materialize(profile: EmbeddingProfile, dir: string): Promise<ModelState> {
    const src = profile.source;
    if (src.kind === 'local') {
      let isDir = false;
      try { isDir = fs.statSync(dir).isDirectory(); } catch { /* missing */ }
      if (!isDir) return { state: 'failed', profile, reason: `local model folder ${dir} does not exist` };
      const onnx = ONNX_FILE_FOR_DTYPE[profile.dtype];
      if (!fs.existsSync(path.join(dir, onnx))) {
        return { state: 'failed', profile, reason: `local model folder ${dir} has no ${onnx} (dtype ${profile.dtype})` };
      }
      return { state: 'ready', profile, dir };
    }

    // Which files of an existing model folder are present and intact.
    const good = new Set<string>();
    /** Local files that failed their pinned sha256 (corrupt or tampered), named in a failure reason. */
    const corrupt: string[] = [];
    for (const file of src.files) {
      const at = path.join(dir, ...file.path.split('/'));
      if (!fs.existsSync(at)) continue;
      if (file.sha256) {
        const actual = await sha256OfFile(at);
        if (actual !== file.sha256) {
          // Corrupt or tampered: fetch afresh.
          corrupt.push(`${at} (expected ${file.sha256}, got ${actual})`);
          continue;
        }
      }
      good.add(file.path);
    }
    if (good.size === src.files.length) return { state: 'ready', profile, dir };

    const parent = path.dirname(dir);
    const base = path.basename(dir);
    fs.mkdirSync(parent, { recursive: true });
    this.removeAbandonedStaging(parent, base);
    const staging = path.join(parent, `${base}.part-${process.pid}-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(staging, { recursive: true });
    // Resume folder: survives a failed attempt; null when another live process owns it.
    const resumeDir = this.claimResumeDir(parent, base);
    const lockFile = path.join(parent, `${base}.partial.lock`);

    const sources = this.sourcesFor(profile);
    /** Sources that already failed a file this attempt, with why: not asked again. */
    const dead = new Map<string, string>();
    const local = corrupt.length > 0 ? `local model file failed sha256 verification: ${corrupt.join('; ')}; ` : '';
    const fetchList = src.files.filter((f) => !good.has(f.path)).map((f) => f.path);
    this.log(
      `model download started: ${src.repo}@${src.revision}, ${fetchList.length} file(s) (${fetchList.join(', ')}) ` +
      `from ${sources.map((so) => `${so.label} ${so.url(src.repo, src.revision, '')}`).join(', then ')} into ${dir}` +
      (corrupt.length > 0 ? ` (replacing ${corrupt.length} local file(s) that failed sha256 verification)` : ''),
    );
    let fetchedBytes = 0;
    const usedSources = new Set<string>();
    // One continuous downloading phase (see isDownloading).
    this.downloading.set(dir, (this.downloading.get(dir) ?? 0) + 1);

    let current = '';
    try {
      for (const file of src.files) {
        current = file.path;
        const rel = file.path.split('/');
        const staged = path.join(staging, ...rel);
        fs.mkdirSync(path.dirname(staged), { recursive: true });
        if (good.has(file.path)) {
          fs.copyFileSync(path.join(dir, ...rel), staged);
          continue;
        }
        const target = resumeDir ? path.join(resumeDir, ...rel) : staged;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        // A file finished and verified by an earlier attempt needs no request.
        const done = resumeDir !== null && file.sha256 !== undefined && file.sha256 !== ''
          && fs.existsSync(target) && (await sha256OfFile(target)) === file.sha256;
        if (!done) {
          const failures: string[] = [];
          let fetched = false;
          nextSource: for (const source of sources) {
            const url = source.url(src.repo, src.revision, file.path);
            const earlier = dead.get(source.key);
            if (earlier !== undefined) {
              failures.push(`${source.label} (${url}): not tried, it failed an earlier file: ${earlier}`);
              continue;
            }
            // A resumed file joins bytes from an earlier attempt (or an earlier
            // source) with this source's rest; a bad prefix would fail sha256
            // on every resume, so a mismatch after a resume retries this source
            // once from byte 0.
            let resumed = sizeOf(target) > 0;
            for (;;) {
              try {
                await this.downloadWatched(url, target);
              } catch (err) {
                const why = errMessage(err);
                dead.set(source.key, why);
                failures.push(`${source.label} (${url}): ${why}`);
                if (sources.length === 1) throw new Error(why);
                continue nextSource;
              }
              if (file.sha256) {
                const actual = await sha256OfFile(target);
                if (actual !== file.sha256) {
                  fs.rmSync(target, { force: true });
                  if (resumed) { resumed = false; continue; }
                  const why = `sha256 mismatch for ${src.repo}@${src.revision}/${file.path}: expected ${file.sha256}, got ${actual}; file removed`;
                  if (sources.length === 1) return { state: 'failed', profile, reason: `${local}${why}` };
                  failures.push(`${source.label} (${url}): ${why}`);
                  continue nextSource;
                }
              }
              break;
            }
            fetched = true;
            fetchedBytes += sizeOf(target);
            usedSources.add(source.label);
            break;
          }
          if (!fetched) {
            return {
              state: 'failed',
              profile,
              reason: `${local}download of ${src.repo}@${src.revision}/${file.path} failed from every source: ${failures.join('; ')}`,
            };
          }
        }
        if (target !== staged) fs.copyFileSync(target, staged);
      }
      // Complete and verified: swap the staging folder into place.
      swapIntoPlace(staging, dir);
      if (resumeDir) fs.rmSync(resumeDir, { recursive: true, force: true });
      this.log(
        `model download finished: ${src.repo}@${src.revision}, ${fetchedBytes} bytes from ${[...usedSources].join(' and ') || 'the resume folder'}, ` +
        `sha256 verified, into ${dir}`,
      );
      return { state: 'ready', profile, dir };
    } catch (err) {
      return {
        state: 'failed',
        profile,
        reason: `${local}download of ${src.repo}@${src.revision}/${current} failed: ${errMessage(err)}`,
      };
    } finally {
      const left = (this.downloading.get(dir) ?? 1) - 1;
      if (left > 0) this.downloading.set(dir, left); else this.downloading.delete(dir);
      fs.rmSync(staging, { recursive: true, force: true });
      if (resumeDir) fs.rmSync(lockFile, { force: true });
    }
  }

  /**
   * Download url to target under a stall watchdog of its own (one per
   * attempt, so a stalled source does not abort the next source's attempt):
   * fails only when no bytes arrive for stallMs, with a reason naming the
   * stall. Rejects on any failure.
   */
  private async downloadWatched(url: string, target: string): Promise<void> {
    const stallSecs = this.stallMs / 1000;
    const stallReason = `stalled: no data received for ${stallSecs} s (model download stall timeout)`;
    const stall = new AbortController();
    let onStall!: (err: Error) => void;
    const stallHit = new Promise<never>((_, reject) => { onStall = reject; });
    stallHit.catch(() => { /* observed via the race below */ });
    let watchedSize = sizeOf(target);
    let lastActivity = Date.now();
    const markActivity = () => { lastActivity = Date.now(); };
    const timer = setInterval(() => {
      if (stall.signal.aborted) return;
      const size = sizeOf(target);
      if (size !== watchedSize) { watchedSize = size; markActivity(); }
      if (Date.now() - lastActivity >= this.stallMs) {
        const err = new Error(stallReason);
        stall.abort(err);
        onStall(err);
      }
    }, Math.max(10, Math.min(1000, Math.floor(this.stallMs / 4))));
    timer.unref?.();
    try {
      await Promise.race([this.download(url, target, stall.signal, markActivity), stallHit]);
    } catch (err) {
      throw new Error(stall.signal.aborted ? stallReason : errMessage(err));
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * Place a built-in profile's files from somewhere other than a download
   * (apra-fleet kb model import): populate(staging) writes files into a
   * fresh staging folder beside the model folder (hub layout); every file of
   * the profile must then be present there and match its pinned sha256, or
   * nothing is placed. A complete, verified set is renamed into place at
   * modelDir(profile) -- the same atomic swap a download ends with -- so a
   * later ensure() finds it ready without a request. Never throws for a bad
   * input: the result names the missing or mismatched file.
   */
  async importModel(
    profile: EmbeddingProfile,
    populate: (staging: string) => Promise<void>,
  ): Promise<{ ok: true; dir: string } | { ok: false; reason: string }> {
    const src = profile.source;
    if (src.kind !== 'hub' || !profile.builtin) {
      return { ok: false, reason: `${profile.name} is not a built-in model with pinned file hashes` };
    }
    const dir = this.modelDir(profile);
    const parent = path.dirname(dir);
    const base = path.basename(dir);
    fs.mkdirSync(parent, { recursive: true });
    this.removeAbandonedStaging(parent, base);
    const staging = path.join(parent, `${base}.part-${process.pid}-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      await populate(staging);
      for (const file of src.files) {
        const at = path.join(staging, ...file.path.split('/'));
        if (!fs.existsSync(at) || !fs.statSync(at).isFile()) {
          return { ok: false, reason: `missing file ${file.path} (model ${src.repo}@${src.revision}); nothing was placed` };
        }
        if (!file.sha256) {
          return { ok: false, reason: `no pinned sha256 for ${file.path}; nothing was placed` };
        }
        const actual = await sha256OfFile(at);
        if (actual !== file.sha256) {
          return {
            ok: false,
            reason: `sha256 mismatch for ${file.path} (model ${src.repo}@${src.revision}): expected ${file.sha256}, got ${actual}; nothing was placed`,
          };
        }
      }
      swapIntoPlace(staging, dir);
      // A resume folder of an earlier download is no longer needed.
      const lockFile = path.join(parent, `${base}.partial.lock`);
      let holder = 0;
      try { holder = Number(fs.readFileSync(lockFile, 'utf-8').trim()); } catch { /* no lock */ }
      if (!pidAlive(holder)) {
        fs.rmSync(path.join(parent, `${base}.partial`), { recursive: true, force: true });
        fs.rmSync(lockFile, { force: true });
      }
      this.pending.delete(dir);
      return { ok: true, dir };
    } catch (err) {
      return { ok: false, reason: `${errMessage(err)}; nothing was placed` };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /**
   * Take the resume folder <base>.partial for this process: create the lock
   * <base>.partial.lock holding our pid, taking over a lock whose holder is no
   * longer running. Returns null when a live holder (another process, or this
   * one through another store) has it.
   */
  private claimResumeDir(parent: string, base: string): string | null {
    const lockFile = path.join(parent, `${base}.partial.lock`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null;
        let holder = 0;
        try { holder = Number(fs.readFileSync(lockFile, 'utf-8').trim()); } catch { /* vanished */ }
        if (pidAlive(holder)) return null;
        fs.rmSync(lockFile, { force: true });
        continue;
      }
      const resumeDir = path.join(parent, `${base}.partial`);
      try {
        fs.mkdirSync(resumeDir, { recursive: true });
      } catch {
        fs.rmSync(lockFile, { force: true });
        return null;
      }
      return resumeDir;
    }
    return null;
  }

  /** Remove staging/old folders of this model left by a process that is no longer running. */
  private removeAbandonedStaging(parent: string, base: string): void {
    let names: string[];
    try { names = fs.readdirSync(parent); } catch { return; }
    const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(part|old)-(\\d+)-[0-9a-f]+$`);
    for (const name of names) {
      const m = re.exec(name);
      if (!m || pidAlive(Number(m[2]))) continue;
      fs.rmSync(path.join(parent, name), { recursive: true, force: true });
    }
  }
}
