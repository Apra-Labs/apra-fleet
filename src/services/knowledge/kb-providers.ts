import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { SqliteProvider } from './sqlite-provider.js';
import { HttpKbProvider } from './http-provider.js';
import { readKbConfigFromDisk, KB_CONFIG_PATH } from './kb-config.js';
import type { KbConfigResult } from './kb-config.js';
import { resolveProjectSlug, slugify } from './project-slug.js';
import { normaliseRepositoryRemote, resolveRepositoryIdentity } from './repository-header.js';
import type { MemoryProvider } from './types.js';
import { FLEET_DIR } from '../../paths.js';
import { logWarn } from '../../utils/log-helpers.js';
import { getEmbedder, getEmbeddingState } from './embedding/embedder.js';
import type { EmbedderState } from './embedding/embedder.js';
import type { EmbedderSource } from './embedding/embed-queue.js';
import { kbProcessRole } from './kb-process-role.js';
import { requestedFolderOrigin, unreadableOriginMessage, type OriginRead } from './call-origin.js';

/**
 * Where this host's local (sqlite) KB providers get their embedder for
 * hybrid recall and background embedding of captures: the process embedder
 * (embedding.model in the KB config picks the model, or 'none'; the default
 * built-in model is used when unset), but only in a process whose entry point
 * declared the 'server' role (kb-process-role.ts). A short-lived CLI process
 * (the post-merge `kb import` hook, other `kb` verbs) gets null: keyword-only,
 * no model load, no download, no embed worker and no vector rebuild claim.
 * The environment can still turn embedding off for a server with
 * APRA_FLEET_KB_EMBED=off (keyword and anchor search are unaffected): the
 * switch exists for sandboxes and air-gapped CI that must never attempt a
 * model download; the test suite sets it (tests/setup.ts) and attaches fakes
 * where it needs vectors. Never attached to HttpKbProvider: a remote KB server
 * ranks on its own. Read when a provider is built.
 */
export function kbEmbedderSource(): EmbedderSource | null {
  if (kbEmbeddingOffByEnv() || kbProcessRole() !== 'server') return null;
  return getEmbedder;
}

/**
 * True when this process has embedding switched off by the environment
 * (APRA_FLEET_KB_EMBED=off). The one decision shared by provider wiring,
 * fleet_status and kb_session_prime, so they cannot disagree.
 */
export function kbEmbeddingOffByEnv(): boolean {
  return process.env.APRA_FLEET_KB_EMBED === 'off';
}

/** The embedder state to report: disabled when the environment turns embedding off, else the process embedder's. Never loads a model. */
export function kbReportedEmbeddingState(): EmbedderState {
  return kbEmbeddingOffByEnv() ? { state: 'disabled' } : getEmbeddingState();
}

export interface KbProviders {
  // Widened from SqliteProvider so a config-selected HttpKbProvider can be
  // returned here. `global` stays SqliteProvider on purpose: there is exactly
  // one shared global KB and no remote story for it.
  project: MemoryProvider;
  global: SqliteProvider;
  projectSlug: string;
}

export async function createKbProviders(cwd?: string, remoteUrl?: string): Promise<KbProviders> {
  return createKbProvidersForSlug(slugFor(cwd, remoteUrl), cwd ?? process.cwd(), remoteUrl);
}

// There is exactly ONE global KB, shared by every project. Now that providers
// are cached per project slug, building it inside the per-slug factory would
// open a separate connection to the same file for every repo the process
// touches -- so it gets its own single-slot cache.
let _globalProvider: Promise<SqliteProvider> | null = null;

/** The single shared global KB provider. */
export function getGlobalKbProvider(): Promise<SqliteProvider> {
  return getGlobalProvider();
}

function getGlobalProvider(): Promise<SqliteProvider> {
  if (!_globalProvider) {
    _globalProvider = (async () => {
      const globalDir = path.join(FLEET_DIR, 'knowledge', 'global');
      fs.mkdirSync(globalDir, { recursive: true });
      const provider = new SqliteProvider(path.join(globalDir, 'kb.sqlite'));
      // Lazy: nothing loads until the first queued entry is embedded or a
      // query needs a vector, off the request path.
      provider.attachEmbedder(kbEmbedderSource());
      await provider.init();
      return provider;
    })();
  }
  return _globalProvider;
}

// The config-independent half of a repo's providers: the project
// SqliteProvider and the shared global one. Built once per (slug, repoPath);
// which provider the KB config selects on top of it is decided per call (see
// _selections below), so a config change never reopens these databases.
interface KbBaseProviders {
  projectSqlite: SqliteProvider;
  global: SqliteProvider;
}

// repoPath is the root the project provider anchors relative source_files at
// (the Phase 1 capture basis check and the basis hashes both use it). The global
// provider gets none on purpose: one shared KB spans every repo, so no single
// root is correct for it.
async function createBaseProvidersForSlug(slug: string, repoPath: string): Promise<KbBaseProviders> {
  const projectDir = path.join(FLEET_DIR, 'knowledge', slug);
  fs.mkdirSync(projectDir, { recursive: true });
  const projectSqlite = new SqliteProvider(path.join(projectDir, 'kb.sqlite'), repoPath);
  projectSqlite.attachEmbedder(kbEmbedderSource());
  await projectSqlite.init();
  const global = await getGlobalProvider();
  return { projectSqlite, global };
}

async function createKbProvidersForSlug(slug: string, repoPath: string, remoteUrl?: string): Promise<KbProviders> {
  return withSelectedProject(
    await createBaseProvidersForSlug(slug, repoPath), slug, repoPath, remoteUrl, kbConfigFingerprint(),
  );
}

async function withSelectedProject(
  base: KbBaseProviders,
  slug: string,
  repoPath: string,
  remoteUrl: string | undefined,
  configFingerprint: string,
  knownOrigin?: string,
): Promise<KbProviders> {
  return {
    project: await selectProjectProvider(base.projectSqlite, repoPath, remoteUrl, configFingerprint, slug, knownOrigin),
    global: base.global,
    projectSlug: slug,
  };
}

// Every HttpKbProvider this module builds, so resetKbProviders can dispose them.
// SqliteProvider has no dispose() (it has close()), so disposal must be narrowed
// to HTTP providers -- and _selections holds unresolved Promises, which a sync
// resetKbProviders cannot read .project off of. Hence a side-list.
const _httpProviders: HttpKbProvider[] = [];

// my-beads-db-0cd.12: parent bead .0cd criterion 1 requires getKbProviders to
// return SqliteProvider unchanged "in every other case, including
// missing/malformed config" -- but readKbConfigFromDisk (bead .1) throws by
// design on malformed JSON, provider "http" without a url/token_encrypted, or
// an undecryptable token. Resolving the conflict per bead .12's decision:
// readKbConfigFromDisk keeps throwing (bead .1's contract is unchanged), and
// THIS call site catches it, degrades to the already-built SqliteProvider, and
// logs a loud warning -- never a silent downgrade, never a hard failure of
// every kb_* tool over one bad config file.
//
// my-beads-db-u00.5: the warning is suppressed per FAILURE, not per process.
// A module-level boolean meant a long-lived fleet server warned once for the
// first bad config it ever saw and then stayed silent for the life of the
// process, even after the file was edited and broke differently. The key is
// the config path plus a hash of its content, so the same broken file warns
// once (no spam on every provider build), while a changed-but-still-broken
// file warns again.
const _warnedKbConfigFailures = new Set<string>();

// Path plus a hash of the config file's content: the one fingerprint used both
// to suppress repeat warnings for the same broken file and, in getKbProviders,
// to notice that the config changed and the selection must be redone.
function kbConfigFingerprint(): string {
  let contentHash: string;
  try {
    contentHash = crypto.createHash('sha256').update(fs.readFileSync(KB_CONFIG_PATH)).digest('hex');
  } catch (err) {
    // Absent file, or a read that raced a delete/rename; key on why.
    contentHash = `unreadable:${(err as Error).message}`;
  }
  return `${KB_CONFIG_PATH}\0${contentHash}`;
}

/**
 * Return the project provider the KB config selects. Stock path (no config file,
 * or provider "sqlite") returns the already-built SqliteProvider untouched.
 * A config file that fails to read (malformed JSON, http-without-url,
 * http-without-token, undecryptable token) degrades to the same SqliteProvider,
 * after a warning, once per distinct config content -- see the note above
 * _warnedKbConfigFailures.
 *
 * The HTTP branch gives HttpKbProvider no local store: over http the KB
 * server is the only source of truth. It passes the resolved repository (repoPath's origin remote and HEAD,
 * or the remote member's remoteUrl), which HttpKbProvider sends as the
 * X-Repository / X-Repository-Commit / X-Repository-Branch headers (commit and
 * branch only for a local folder) so a shared remote KB can keep
 * repositories apart. It comes only from the resolved anchor, never tool input.
 */
async function selectProjectProvider(
  projectProvider: SqliteProvider,
  repoPath: string,
  remoteUrl: string | undefined,
  configFingerprint: string,
  slug: string,
  knownOrigin?: string,
): Promise<MemoryProvider> {
  let config: KbConfigResult;
  try {
    config = readKbConfigFromDisk();
  } catch (err) {
    if (!_warnedKbConfigFailures.has(configFingerprint)) {
      _warnedKbConfigFailures.add(configFingerprint);
      logWarn(
        'kb-providers',
        `KB config error, falling back to SqliteProvider: ${(err as Error).message}`,
      );
    }
    return projectProvider;
  }
  if (config.provider !== 'http') {
    return projectProvider;
  }
  // my-beads-db-u00.4: the HTTP provider is init'd like any other provider,
  // so any setup HttpKbProvider.init() grows later runs here instead of being
  // skipped.
  // readKbConfigFromDisk throws on http-without-url/token, so the url and one
  // token source are present here. A token_ref config hands the provider the
  // secret NAME, never a value: the provider looks it up on every request, so a
  // secret update (which does not change config.json, hence never re-selects
  // here) still takes effect on the next call.
  const tokenSource = config.tokenSecretName !== undefined
    ? { secretName: config.tokenSecretName }
    : config.token!;
  const repository = await resolveRepositoryIdentity(repoPath, remoteUrl, undefined, knownOrigin);
  // The slug goes on every request (X-KB-Project) so a server for another
  // project refuses it instead of answering with that project's KB.
  const httpProvider = new HttpKbProvider(config.url!, tokenSource, {
    requestTimeoutMs: config.requestTimeoutMs,
    projectSlug: slug,
    ...(repository ? { repository } : {}),
  });
  try {
    await httpProvider.init();
  } catch (err) {
    // Not yet tracked in _httpProviders, so dispose it here.
    httpProvider.dispose();
    throw err;
  }
  _httpProviders.push(httpProvider);
  return httpProvider;
}

/**
 * True when the KB config selects the http project provider, decided from the
 * config file alone: no provider is built and no per-repo kb.sqlite is opened.
 * A config that fails to read gives false, the same SQLite decision
 * selectProjectProvider makes for it (and warns about on the next provider build).
 */
export function kbConfigSelectsHttp(): boolean {
  try {
    return readKbConfigFromDisk().provider === 'http';
  } catch {
    return false;
  }
}

// Keyed by (slug, repoPath), NOT slug alone and NOT a single slot. The fleet
// server is a long-lived process serving many members across many repos; a
// single memoised provider meant the first kb_* call bound every later call
// -- from every repo -- to one database. Keying by slug alone still let the
// first caller to resolve a given slug fix repoPath (load-bearing for the
// capture basis check and freshness sweep) for every later caller resolving
// to that same slug. Joined with NUL, which cannot appear in either
// component, so distinct pairs cannot collide into one key.
const _baseProviders = new Map<string, Promise<KbBaseProviders>>();

// my-beads-db-0d3.1: the config-selected providers, per (slug, repoPath), tagged
// with the config fingerprint they were selected under. Selection used to
// happen once inside the memoised build, so on a long-lived fleet server a
// kb_setup that pointed the install at a remote KB changed nothing until a
// restart. getKbProviders now fingerprints the config on every call and
// redoes the selection when it changed -- whichever process wrote the file.
interface KbSelection {
  configFingerprint: string;
  providers: Promise<KbProviders>;
}
const _selections = new Map<string, KbSelection>();

function providerKey(slug: string, repoPath: string): string {
  return `${slug}\0${repoPath}`;
}

// A selection also carries the repository the HTTP provider sends, which is a
// function of (repoPath, remoteUrl): slugs are lossy, so two remotes can share
// a slug, and a remoteUrl means the folder is on another host (no commit). The
// remoteUrl is therefore part of the selection key, so a cached selection can
// never hand out a provider sending another repository. The base SqliteProviders
// stay keyed by (slug, repoPath) and are shared.
function selectionKey(slug: string, repoPath: string, remoteUrl?: string): string {
  return `${providerKey(slug, repoPath)}\0${remoteUrl?.trim() ?? ''}`;
}

// my-beads-db-0cd.12: do NOT cache a rejected promise. Without this, one
// failed build (e.g. a disk error, not the config-read case above which no
// longer throws) permanently poisons this cache key: every later call for
// the same (slug, repoPath) gets the same rejected promise back, and
// fixing whatever caused the failure never recovers without a full
// resetKbProviders() or process restart. This .catch() is attached purely
// for cleanup -- it does not consume the rejection for the cached promise
// itself, so every awaiter still observes the rejection normally.
function evictOnReject<V>(cache: Map<string, V>, key: string, entry: V, pending: Promise<unknown>): void {
  pending.catch(() => {
    if (cache.get(key) === entry) {
      cache.delete(key);
    }
  });
}

function getBaseProviders(slug: string, repoPath: string, key: string): Promise<KbBaseProviders> {
  let pending = _baseProviders.get(key);
  if (!pending) {
    // Store the promise, not the resolved value, so concurrent callers for the
    // same (slug, repoPath) pair share one provider instead of racing to build
    // two. Two different repoPaths sharing a slug get two SqliteProvider
    // handles on the same kb.sqlite file -- safe, since SqliteProvider.init
    // sets WAL + busy_timeout=5000.
    pending = createBaseProvidersForSlug(slug, repoPath);
    _baseProviders.set(key, pending);
    evictOnReject(_baseProviders, key, pending, pending);
  }
  return pending;
}

function disposeIfHttp(provider: MemoryProvider): void {
  if (!(provider instanceof HttpKbProvider)) return;
  provider.dispose();
  const index = _httpProviders.indexOf(provider);
  if (index !== -1) _httpProviders.splice(index, 1);
}

// A superseded selection's HttpKbProvider is disposed. dispose() releases
// nothing today (the provider holds no queue, listener or handle), so a caller
// still holding the old provider mid-call keeps a working provider.
function retireSelection(selection: KbSelection): void {
  selection.providers.then(
    providers => disposeIfHttp(providers.project),
    () => {
      // Nothing to dispose: every awaiter of this build already received its
      // rejection, and selectProjectProvider disposes an HttpKbProvider whose
      // init fails before rethrowing.
    },
  );
}

async function selectProviders(
  slug: string,
  repoPath: string,
  remoteUrl: string | undefined,
  configFingerprint: string,
  knownOrigin?: string,
): Promise<KbProviders> {
  const base = await getBaseProviders(slug, repoPath, providerKey(slug, repoPath));
  return withSelectedProject(base, slug, repoPath, remoteUrl, configFingerprint, knownOrigin);
}

// resolveProjectSlug shells out to git, so cache per (cwd, remoteUrl) pair --
// keying by cwd alone would let the first call for a directory pin its slug,
// leaving a later call that does supply a remote URL stuck with the stale
// value. Joined with NUL, which cannot appear in a path or URL, so distinct
// pairs cannot collide into one key.
const _slugCache = new Map<string, string>();

function slugFor(cwd?: string, remoteUrl?: string): string {
  const dir = cwd ?? process.cwd();
  const key = `${dir}\0${remoteUrl ?? ''}`;
  const requested = remoteUrl ? undefined : requestedFolderOrigin(dir);
  if (requested !== undefined) return requestedFolderSlug(dir, key, requested);
  let slug = _slugCache.get(key);
  if (slug === undefined) {
    slug = resolveProjectSlug(dir, remoteUrl);
    _slugCache.set(key, slug);
  }
  return slug;
}

// A call that passed repo_folder uses the folder's CURRENT origin, read once
// for the whole call (call-origin.ts), so the store, the X-Repository header,
// the Repository line and the call log name one repository, and a `git remote
// set-url` is followed on the next such call. Only a slug derived from an
// origin is cached. When the origin cannot be read the call fails naming the
// folder: a folder-name fallback slug is never used, never cached, and never
// replaces the slug later calls without repo_folder keep using.
function requestedFolderSlug(dir: string, key: string, origin: OriginRead): string {
  if (origin.kind === 'failed') throw new Error(unreadableOriginMessage(dir, origin.reason));
  const slug = origin.kind === 'ok' ? slugify(origin.url) : '';
  if (!slug) {
    throw new Error(
      `The requested repository folder '${dir}' has no origin remote a KB store name can be derived from; the call was not run and no store named after the folder was used.`,
    );
  }
  _slugCache.set(key, slug);
  return slug;
}

/**
 * The origin URL the running repo_folder call read for `repoPath`, when it
 * read one; undefined otherwise (no repo_folder, no origin, or a failed read).
 */
function requestedOriginUrl(repoPath: string, remoteUrl: string | undefined): string | undefined {
  if (remoteUrl) return undefined;
  const origin = requestedFolderOrigin(repoPath);
  return origin?.kind === 'ok' ? origin.url : undefined;
}

/**
 * True when `project` sends the repository `originUrl` names: always for a
 * provider that sends no X-Repository (SQLite), and for an HttpKbProvider
 * whose X-Repository equals the normalised origin.
 */
function sendsRepositoryOf(project: MemoryProvider, originUrl: string): boolean {
  if (!(project instanceof HttpKbProvider)) return true;
  return project.repositoryRemote() === normaliseRepositoryRemote(originUrl);
}

/** The project slug (KB identity) for a repo folder, cached like getKbProviders'. */
export function getProjectSlug(cwd?: string, remoteUrl?: string): string {
  return slugFor(cwd, remoteUrl);
}

/**
 * Resolve the KB providers for a repo. `cwd` should be the repo the call is
 * about -- omitting it falls back to the calling process's cwd, which is only
 * correct for single-repo CLI invocations, never for server-handled tool calls.
 *
 * Returns the identical object for repeated calls on the same (slug, repoPath,
 * remoteUrl) while the KB config is unchanged. Once the config content changes, the next
 * call selects the project provider afresh; the SqliteProviders underneath are
 * reused, never reopened.
 */
export async function getKbProviders(cwd?: string, remoteUrl?: string): Promise<KbProviders> {
  const slug = slugFor(cwd, remoteUrl);
  const repoPath = cwd ?? process.cwd();
  const key = selectionKey(slug, repoPath, remoteUrl);
  const configFingerprint = kbConfigFingerprint();
  // A repo_folder call's one origin read (call-origin.ts); undefined otherwise.
  const knownOrigin = requestedOriginUrl(repoPath, remoteUrl);
  const current = _selections.get(key);
  if (current && current.configFingerprint === configFingerprint) {
    const providers = await current.providers;
    if (knownOrigin !== undefined) {
      // The X-Repository header must name the repository this call read, even
      // when the new origin gives the same slug (my_repo -> myrepo): a
      // provider sending another repository is retired and rebuilt from it.
      if (sendsRepositoryOf(providers.project, knownOrigin)) return providers;
      if (_selections.get(key) === current) {
        _selections.delete(key);
        retireSelection(current);
      }
      return getKbProviders(cwd, remoteUrl);
    }
    const changedOrigin = providers.project instanceof HttpKbProvider
      ? providers.project.repositoryOriginChange()
      : undefined;
    if (changedOrigin === undefined) return providers;
    // The folder's origin moved (read in the background, off the request path).
    // X-KB-Project and X-Repository both come from the origin, so they must move
    // together: re-derive the slug from the new origin and drop this selection,
    // so the next build sends the new pair rather than a mixed one. (A selection
    // under the new slug, if any, is reused.) The old provider is retired.
    const slugKey = `${cwd ?? process.cwd()}\0${remoteUrl ?? ''}`;
    const nextSlug = slugify(changedOrigin);
    if (nextSlug) _slugCache.set(slugKey, nextSlug);
    else _slugCache.delete(slugKey);
    if (_selections.get(key) === current) {
      _selections.delete(key);
      retireSelection(current);
    }
    return getKbProviders(cwd, remoteUrl);
  }
  if (current) {
    retireSelection(current);
  }
  const selection: KbSelection = {
    configFingerprint,
    providers: selectProviders(slug, repoPath, remoteUrl, configFingerprint, knownOrigin),
  };
  _selections.set(key, selection);
  evictOnReject(_selections, key, selection, selection.providers);
  return selection.providers;
}

/**
 * Close every SQLite handle this module cached (each per-slug project provider
 * and the shared global one), then reset the caches. resetKbProviders alone
 * only disposes HTTP providers and drops the maps, leaving the sqlite files
 * open -- which keeps them locked on Windows, so a caller that deletes the data
 * directory afterwards (a scratch folder) needs this instead. Never throws.
 */
export async function closeKbProviders(): Promise<void> {
  const pending: Array<Promise<KbBaseProviders> | Promise<SqliteProvider>> = [..._baseProviders.values()];
  if (_globalProvider) pending.push(_globalProvider);
  for (const p of pending) {
    try {
      const resolved = await p;
      const providers: Array<{ close(): void }> = 'projectSqlite' in resolved ? [resolved.projectSqlite] : [resolved];
      for (const q of providers) q.close();
    } catch { /* a build that failed holds nothing open */ }
  }
  resetKbProviders();
}

export function resetKbProviders(): void {
  // Every tracked HttpKbProvider is disposed before the maps are cleared, so a
  // provider that ever holds a resource releases it on reset.
  for (const httpProvider of _httpProviders) {
    httpProvider.dispose();
  }
  _httpProviders.length = 0;
  _baseProviders.clear();
  _selections.clear();
  _slugCache.clear();
  _globalProvider = null;
  _warnedKbConfigFailures.clear();
}
