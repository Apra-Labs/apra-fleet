import fs from 'node:fs';
import path from 'node:path';

// Provider keys the code_* tools accept (PROVIDERS in src/tools/code-intelligence.ts).
export const CODE_INTEL_PROVIDER_KEYS = ['codebase-memory', 'gitnexus', 'none'] as const;
export type CodeIntelProviderKey = typeof CODE_INTEL_PROVIDER_KEYS[number];

export const GITNEXUS_LICENSE_NAME = 'PolyForm Noncommercial License 1.0.0';
export const GITNEXUS_LICENSE_URL = 'https://github.com/abhigyanpatwari/GitNexus/blob/main/LICENSE';

function isProviderKey(v: unknown): v is CodeIntelProviderKey {
  return typeof v === 'string' && (CODE_INTEL_PROVIDER_KEYS as readonly string[]).includes(v);
}

export type CodeIntelConfigResult =
  | { provider: CodeIntelProviderKey; kept: boolean; configPath: string; invalid?: undefined }
  | { provider?: undefined; kept: false; configPath: string; invalid: string };

/**
 * Write <configDir>/config.json for code intelligence. A valid provider the
 * user already chose (including 'none', the off switch) and every other key
 * (e.g. autoReindex) are kept, so install and update never turn GitNexus back
 * on. A missing file, or a missing or unknown provider, becomes 'gitnexus'.
 * A file that exists but is not a JSON object is left untouched and reported
 * as `invalid` (the parse error), so a mistyped off switch is never replaced.
 */
export function writeCodeIntelConfig(configDir: string): CodeIntelConfigResult {
  const configPath = path.join(configDir, 'config.json');
  let existing: Record<string, unknown> = {};
  let raw: string | undefined;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch {
    // absent or unreadable: start fresh
  }
  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { kept: false, configPath, invalid: err instanceof Error ? err.message : String(err) };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kept: false, configPath, invalid: 'not a JSON object' };
    }
    existing = parsed as Record<string, unknown>;
  }
  const kept = isProviderKey(existing.provider);
  const provider: CodeIntelProviderKey = kept ? existing.provider as CodeIntelProviderKey : 'gitnexus';
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ ...existing, provider }, null, 2));
  return { provider, kept, configPath };
}

/** The install warning for a config.json that is not valid JSON (left unchanged). */
export function codeIntelInvalidConfigWarning(configPath: string, invalid: string): string {
  return `${configPath} is not valid JSON (${invalid}); left unchanged. Code intelligence may not use the provider you meant. ` +
    `Fix the file, e.g. {"provider": "none"} to turn it off or {"provider": "gitnexus"} to use GitNexus, then re-run 'apra-fleet install'.`;
}

/** The one install line that tells the user which third-party tool code intelligence runs, and how to switch it. */
export function codeIntelInstallNotice(provider: CodeIntelProviderKey, configPath: string): string {
  if (provider === 'none') {
    return `Code intelligence is off ("provider": "none" in ${configPath}). To turn it on: set "provider": "gitnexus" there.`;
  }
  if (provider === 'gitnexus') {
    return `Code intelligence uses GitNexus, a third-party tool under the ${GITNEXUS_LICENSE_NAME} (${GITNEXUS_LICENSE_URL}), fetched with npx on first use. To turn it off: set "provider": "none" in ${configPath}.`;
  }
  return `Code intelligence uses provider '${provider}' (set in ${configPath}). To turn it off: set "provider": "none" there.`;
}
