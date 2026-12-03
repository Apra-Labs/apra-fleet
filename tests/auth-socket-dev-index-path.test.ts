import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { resolveDevIndexJs } from '../src/services/auth-socket.js';

describe('resolveDevIndexJs', () => {
  it('resolves a Windows file URL without a doubled drive letter', () => {
    const p = resolveDevIndexJs('file:///C:/repo/dist/services/auth-socket.js', true);
    expect(p).toBe(path.win32.normalize('C:/repo/dist/index.js'));
    expect(p.match(/C:/g)).toHaveLength(1);
  });

  it('resolves a POSIX file URL to dist/index.js', () => {
    expect(resolveDevIndexJs('file:///opt/app/dist/services/auth-socket.js', false)).toBe('/opt/app/dist/index.js');
  });

  it('resolves this module real URL to an index.js path with at most one drive prefix', () => {
    const p = resolveDevIndexJs(import.meta.url);
    expect(p).toMatch(/index\.js$/);
    expect((p.match(/[A-Za-z]:/g) ?? []).length).toBeLessThanOrEqual(1);
  });

  it('does not throw when a POSIX URL meets Windows semantics (falls back to the URL path)', () => {
    expect(resolveDevIndexJs('file:///opt/app/dist/services/auth-socket.js', true)).toBe('/opt/app/dist/index.js');
  });
});
