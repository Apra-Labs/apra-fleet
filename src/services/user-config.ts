import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import type { LlmProvider } from '../types.js';

export type ModelTier = 'cheap' | 'standard' | 'premium';

export interface UserConfig {
  providers?: Partial<Record<LlmProvider, {
    modelMapping?: Partial<Record<ModelTier, string>>;
  }>>;
  logging?: {
    /** How many characters of a command/prompt to keep on its fleet-log line. */
    previewChars?: number;
  };
  /** Context-headroom admission control overrides (apra-fleet-eft.81.1).
   *  See src/services/context-admission.ts for the fleet defaults and the
   *  three-band decision this config tunes. */
  contextAdmission?: {
    /** S/M/L -> token estimate, for execute_prompt's `context_size` shorthand. */
    sizeBucketTokens?: Partial<Record<'S' | 'M' | 'L', number>>;
    /** Tokens reserved below the raw window before a dispatch is flagged near-margin. */
    safetyMarginTokens?: number;
    /** Per-provider context window (tokens), overriding the built-in defaults. */
    contextWindows?: Partial<Record<LlmProvider, number>>;
    /** 'enforce' (default) rejects over-demand dispatches; 'warn' never rejects,
     *  only attaches the structured warning. */
    mode?: 'enforce' | 'warn';
  };
  /** Live secret refresh threshold T = min(refreshFraction x lifetime, refreshMaxSeconds). */
  liveSecrets?: {
    refreshFraction?: number;
    refreshMaxSeconds?: number;
  };
  /**
   * Cloud device sync of workspace secrets. Off unless deviceSync is true;
   * it also needs this device joined to the cloud (apra-fleet join).
   * See src/services/cloud-secret-sync.ts.
   */
  cloud?: {
    deviceSync?: boolean;
    /**
     * How the device learns of cloud changes: "ws", "heartbeat" or "both"
     * (default). Kept as given; the sync validates it and logs a bad value
     * (cloud-change-channel.ts resolveChangeChannels).
     */
    changeChannel?: unknown;
    /**
     * Minimum seconds between two uploads of a project's beads snapshot
     * (default 60, clamped to 15-3600). Kept as given; the beads sync
     * validates it (cloud-beads-snapshot.ts resolveMinUploadIntervalMs).
     */
    beadsMinUploadIntervalSec?: unknown;
    // mainFolder and allowedGit: read fresh at each use, see cloud-member-settings.ts.
  };
}

export const DEFAULT_LIVE_SECRET_REFRESH_FRACTION = 0.1;
export const DEFAULT_LIVE_SECRET_REFRESH_MAX_SECONDS = 600;

/**
 * Default length of the command/prompt preview kept on a fleet-log line. The
 * line exists to identify which dispatch it is, not to preserve the full text
 * (which would bloat the log and persist unmasked data on disk); `watch` reads
 * the full prompt from the session transcript instead. Override via
 * `logging.previewChars` in config.json.
 */
export const DEFAULT_LOG_PREVIEW_CHARS = 256;

const VALID_PROVIDERS = new Set<string>(['claude', 'codex', 'copilot', 'agy']);
const VALID_TIERS = new Set<string>(['cheap', 'standard', 'premium']);

let cached: UserConfig | undefined;

export function loadUserConfig(): UserConfig {
  if (cached !== undefined) return cached;

  const configPath = path.join(FLEET_DIR, 'config.json');
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch {
    cached = {};
    return cached;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error('[fleet] user config malformed, ignoring');
    cached = {};
    return cached;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    console.error('[fleet] user config malformed, ignoring');
    cached = {};
    return cached;
  }

  const obj = parsed as Record<string, unknown>;
  const result: UserConfig = {};

  if (obj.providers && typeof obj.providers === 'object' && !Array.isArray(obj.providers)) {
    const providers = obj.providers as Record<string, unknown>;
    result.providers = {};

    for (const [provKey, provVal] of Object.entries(providers)) {
      if (!VALID_PROVIDERS.has(provKey)) {
        console.error(`[fleet] user config: unknown provider "${provKey}", skipping`);
        continue;
      }
      if (typeof provVal !== 'object' || provVal === null || Array.isArray(provVal)) continue;

      const provObj = provVal as Record<string, unknown>;
      if (provObj.modelMapping && typeof provObj.modelMapping === 'object' && !Array.isArray(provObj.modelMapping)) {
        const mapping = provObj.modelMapping as Record<string, unknown>;
        const validMapping: Partial<Record<ModelTier, string>> = {};

        for (const [tierKey, tierVal] of Object.entries(mapping)) {
          if (!VALID_TIERS.has(tierKey)) {
            console.error(`[fleet] user config: unknown tier "${tierKey}" in provider "${provKey}", skipping`);
            continue;
          }
          if (typeof tierVal === 'string') {
            validMapping[tierKey as ModelTier] = tierVal;
          }
        }

        (result.providers as Record<string, { modelMapping?: Partial<Record<ModelTier, string>> }>)[provKey] = { modelMapping: validMapping };
      }
    }
  }

  if (obj.logging && typeof obj.logging === 'object' && !Array.isArray(obj.logging)) {
    const logging = obj.logging as Record<string, unknown>;
    const preview = logging.previewChars;
    if (typeof preview === 'number' && Number.isFinite(preview) && preview >= 0) {
      result.logging = { previewChars: Math.floor(preview) };
    } else if (preview !== undefined) {
      console.error('[fleet] user config: logging.previewChars must be a non-negative number, ignoring');
    }
  }

  if (obj.contextAdmission && typeof obj.contextAdmission === 'object' && !Array.isArray(obj.contextAdmission)) {
    const ca = obj.contextAdmission as Record<string, unknown>;
    const parsedCa: NonNullable<UserConfig['contextAdmission']> = {};

    if (ca.sizeBucketTokens && typeof ca.sizeBucketTokens === 'object' && !Array.isArray(ca.sizeBucketTokens)) {
      const buckets = ca.sizeBucketTokens as Record<string, unknown>;
      const validBuckets: Partial<Record<'S' | 'M' | 'L', number>> = {};
      for (const [bucketKey, bucketVal] of Object.entries(buckets)) {
        if (bucketKey !== 'S' && bucketKey !== 'M' && bucketKey !== 'L') {
          console.error(`[fleet] user config: unknown contextAdmission.sizeBucketTokens key "${bucketKey}", skipping`);
          continue;
        }
        if (typeof bucketVal === 'number' && Number.isFinite(bucketVal) && bucketVal >= 0) {
          validBuckets[bucketKey] = bucketVal;
        } else {
          console.error(`[fleet] user config: contextAdmission.sizeBucketTokens.${bucketKey} must be a non-negative number, ignoring`);
        }
      }
      parsedCa.sizeBucketTokens = validBuckets;
    }

    if (ca.safetyMarginTokens !== undefined) {
      if (typeof ca.safetyMarginTokens === 'number' && Number.isFinite(ca.safetyMarginTokens) && ca.safetyMarginTokens >= 0) {
        parsedCa.safetyMarginTokens = ca.safetyMarginTokens;
      } else {
        console.error('[fleet] user config: contextAdmission.safetyMarginTokens must be a non-negative number, ignoring');
      }
    }

    if (ca.contextWindows && typeof ca.contextWindows === 'object' && !Array.isArray(ca.contextWindows)) {
      const windows = ca.contextWindows as Record<string, unknown>;
      const validWindows: Partial<Record<LlmProvider, number>> = {};
      for (const [provKey, winVal] of Object.entries(windows)) {
        if (!VALID_PROVIDERS.has(provKey)) {
          console.error(`[fleet] user config: unknown provider "${provKey}" in contextAdmission.contextWindows, skipping`);
          continue;
        }
        if (typeof winVal === 'number' && Number.isFinite(winVal) && winVal >= 0) {
          validWindows[provKey as LlmProvider] = winVal;
        } else {
          console.error(`[fleet] user config: contextAdmission.contextWindows.${provKey} must be a non-negative number, ignoring`);
        }
      }
      parsedCa.contextWindows = validWindows;
    }

    if (ca.mode !== undefined) {
      if (ca.mode === 'enforce' || ca.mode === 'warn') {
        parsedCa.mode = ca.mode;
      } else {
        console.error('[fleet] user config: contextAdmission.mode must be "enforce" or "warn", ignoring');
      }
    }

    result.contextAdmission = parsedCa;
  }

  if (obj.liveSecrets && typeof obj.liveSecrets === 'object' && !Array.isArray(obj.liveSecrets)) {
    const ls = obj.liveSecrets as Record<string, unknown>;
    const parsedLs: NonNullable<UserConfig['liveSecrets']> = {};

    if (ls.refreshFraction !== undefined) {
      if (typeof ls.refreshFraction === 'number' && ls.refreshFraction > 0 && ls.refreshFraction < 1) {
        parsedLs.refreshFraction = ls.refreshFraction;
      } else {
        console.error('[fleet] user config: liveSecrets.refreshFraction must be a number between 0 and 1 (both exclusive), using the default');
      }
    }

    if (ls.refreshMaxSeconds !== undefined) {
      if (typeof ls.refreshMaxSeconds === 'number' && Number.isFinite(ls.refreshMaxSeconds) && ls.refreshMaxSeconds > 0) {
        parsedLs.refreshMaxSeconds = ls.refreshMaxSeconds;
      } else {
        console.error('[fleet] user config: liveSecrets.refreshMaxSeconds must be a positive number, using the default');
      }
    }

    result.liveSecrets = parsedLs;
  } else if (obj.liveSecrets !== undefined) {
    console.error('[fleet] user config: liveSecrets must be an object, using the defaults');
  }

  if (obj.cloud && typeof obj.cloud === 'object' && !Array.isArray(obj.cloud)) {
    const cl = obj.cloud as Record<string, unknown>;
    if (cl.deviceSync !== undefined) {
      if (typeof cl.deviceSync === 'boolean') {
        result.cloud = { deviceSync: cl.deviceSync };
      } else {
        console.error('[fleet] user config: cloud.deviceSync must be true or false, using false');
      }
    }
    if (cl.changeChannel !== undefined) result.cloud = { ...result.cloud, changeChannel: cl.changeChannel };
    if (cl.beadsMinUploadIntervalSec !== undefined) result.cloud = { ...result.cloud, beadsMinUploadIntervalSec: cl.beadsMinUploadIntervalSec };
  } else if (obj.cloud !== undefined) {
    console.error('[fleet] user config: cloud must be an object, using the defaults');
  }

  cached = result;
  return cached;
}

export function getModelOverride(provider: LlmProvider, tier: ModelTier): string | undefined {
  const config = loadUserConfig();
  return config.providers?.[provider]?.modelMapping?.[tier];
}

/** Characters of command/prompt text to keep on a fleet-log line (config-driven). */
export function getLogPreviewChars(): number {
  return loadUserConfig().logging?.previewChars ?? DEFAULT_LOG_PREVIEW_CHARS;
}

/** The live secret refresh settings (config-driven); an absent or invalid value gives the default. */
export function getLiveSecretRefreshConfig(): { refreshFraction: number; refreshMaxSeconds: number } {
  const ls = loadUserConfig().liveSecrets;
  return {
    refreshFraction: ls?.refreshFraction ?? DEFAULT_LIVE_SECRET_REFRESH_FRACTION,
    refreshMaxSeconds: ls?.refreshMaxSeconds ?? DEFAULT_LIVE_SECRET_REFRESH_MAX_SECONDS,
  };
}

/**
 * True only when config.json certainly does not turn cloud.deviceSync on: it
 * reads, and the switch is absent or false. A missing, damaged or unreadable
 * file, or another value, says nothing (false): secrets are deleted on a true.
 * Reads the file.
 */
export function cloudDeviceSyncTurnedOff(): boolean {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(FLEET_DIR, 'config.json'), 'utf-8')) as { cloud?: { deviceSync?: unknown } } | null;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
    if (cfg.cloud === undefined) return true;
    if (!cfg.cloud || typeof cfg.cloud !== 'object' || Array.isArray(cfg.cloud)) return false;
    return cfg.cloud.deviceSync === undefined || cfg.cloud.deviceSync === false;
  } catch { return false; }
}

/** True only when config.json sets cloud.deviceSync to true. */
export function cloudDeviceSyncSwitchOn(): boolean {
  return loadUserConfig().cloud?.deviceSync === true;
}

/**
 * cloud.deviceSync as config.json has it now. 'absent': no file, or no switch
 * in it. 'unclear': the file cannot be read, is not valid, or holds something
 * that is neither true nor false. A file with a byte order mark is not read by
 * loadUserConfig, so its `true` counts as absent (writing it again repairs that).
 */
export function readDeviceSyncSwitch(): 'on' | 'off' | 'absent' | 'unclear' {
  let text: string;
  try { text = fs.readFileSync(path.join(FLEET_DIR, 'config.json'), 'utf-8'); } catch (err: any) {
    return err?.code === 'ENOENT' ? 'absent' : 'unclear';
  }
  try {
    const cfg = JSON.parse(text.replace(/^\uFEFF/, '')) as { cloud?: { deviceSync?: unknown } } | null;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return 'unclear';
    if (cfg.cloud === undefined) return 'absent';
    if (!cfg.cloud || typeof cfg.cloud !== 'object' || Array.isArray(cfg.cloud)) return 'unclear';
    const v = cfg.cloud.deviceSync;
    if (v === true) return text.startsWith('\uFEFF') ? 'absent' : 'on';
    return v === undefined ? 'absent' : v === false ? 'off' : 'unclear';
  } catch { return 'unclear'; }
}

/**
 * Takes the `cloud` part of config.json as it is now into the cached config.
 * Everything else stays as it was read first: a running server must not take up
 * other edits of the file in the middle of a sprint. Returns the way back.
 */
export function refreshCloudConfig(): () => void {
  const before = loadUserConfig();
  cached = undefined;
  const { cloud } = loadUserConfig();
  cached = { ...before, cloud };
  return () => { cached = before; };
}

/** Reset the cached config -- for testing only. */
export function _resetCache(): void {
  cached = undefined;
}
