import { describe, it, expect, vi, afterEach } from 'vitest';
import { collectSecret } from '../src/utils/collect-secret.js';

describe('collectSecret without a TTY', () => {
  const orig = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  afterEach(() => {
    if (orig) Object.defineProperty(process.stdin, 'isTTY', orig);
    else delete (process.stdin as any).isTTY;
    vi.restoreAllMocks();
  });

  it('throws a clear error mentioning -y and never calls setRawMode', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true, writable: true });
    const setRaw = vi.fn();
    (process.stdin as any).setRawMode = setRaw;
    try {
      await expect(collectSecret('Enter value')).rejects.toThrow(/-y/);
      expect(setRaw).not.toHaveBeenCalled();
    } finally {
      delete (process.stdin as any).setRawMode;
    }
  });
});
