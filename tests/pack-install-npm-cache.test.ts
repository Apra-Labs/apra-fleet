import { describe, it, expect } from 'vitest';
import { sharedNpmCacheEnv } from './helpers/pack-install-undici.js';

// The pack/install proofs must not use the per-file sandbox profile's empty
// npm cache (a cold registry fetch timed out on Windows); they use the real one.
describe('sharedNpmCacheEnv', () => {
  it('points npm at the real Windows cache, not the sandbox LOCALAPPDATA', () => {
    const env = sharedNpmCacheEnv(
      { APRA_TEST_REAL_HOME: 'C:\\Users\\runneradmin', LOCALAPPDATA: 'C:\\sandbox\\home\\AppData\\Local' },
      'win32',
    );
    expect(env.npm_config_cache).toBe('C:\\Users\\runneradmin\\AppData\\Local\\npm-cache');
  });

  it('points npm at the real ~/.npm elsewhere', () => {
    expect(sharedNpmCacheEnv({ APRA_TEST_REAL_HOME: '/home/u' }, 'linux').npm_config_cache).toBe('/home/u/.npm');
  });

  it('leaves the env alone with no real home or an explicit cache', () => {
    const none = { PATH: 'x' };
    expect(sharedNpmCacheEnv(none, 'linux')).toBe(none);
    const set = { APRA_TEST_REAL_HOME: '/h', npm_config_cache: '/c' };
    expect(sharedNpmCacheEnv(set, 'linux')).toBe(set);
  });
});
