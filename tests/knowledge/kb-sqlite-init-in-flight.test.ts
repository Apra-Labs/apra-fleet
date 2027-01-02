/**
 * While an open waits to retry the WAL switch, the provider must not look
 * ready: a second init() on the same object waits for the open in progress,
 * and nothing can reach a handle whose tables do not exist yet.
 *
 * node:sqlite is the real one, except that the first WAL switch answers
 * "database is locked" once, as it can when another process opens the file.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const lock = vi.hoisted(() => ({ left: 0 }));
vi.mock('node:sqlite', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:sqlite')>();
  class DatabaseSync extends real.DatabaseSync {
    exec(sql: string): void {
      if (sql === 'PRAGMA journal_mode=WAL' && lock.left > 0) {
        lock.left--;
        throw new Error('database is locked');
      }
      super.exec(sql);
    }
  }
  return { ...real, DatabaseSync };
});

const { SqliteProvider } = await import('../../src/services/knowledge/sqlite-provider.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-init-in-flight-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('KB open while the WAL switch is being retried', () => {
  it('a second init() waits for the open in progress, and the tables exist when it returns', async () => {
    lock.left = 1;
    const provider = new SqliteProvider(path.join(dir, 'kb.sqlite'));
    const first = provider.init();
    const second = provider.init();
    try {
      await second;
      const db = (provider as unknown as { db: import('node:sqlite').DatabaseSync | null }).db;
      expect(db).not.toBeNull();
      expect(db!.prepare('SELECT count(*) AS n FROM entries').get()).toEqual({ n: 0 });
      await first;
      expect(lock.left).toBe(0);
    } finally {
      await first.catch(() => {});
      provider.close();
    }
  });
});
