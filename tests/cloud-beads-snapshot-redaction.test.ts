/**
 * The redaction of a backlog snapshot over a whole backlog: the written forms of the
 * secrets are worked out once, the result is that of redacting each text by itself, and
 * the server gets to its other work in between. The same for the texts of sprint views.
 */
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectBacklog, SNAPSHOT_REDACTION } from '../src/services/cloud-beads-snapshot.js';
import { cleanText, prepareClean } from '../src/services/cloud-sprint-view.js';
import { knownSecretForms, redactSecretValues, redactTokenShapes } from '../src/utils/redact-known-secrets.js';

vi.mock('../src/utils/redact-known-secrets.js', async (original) => {
  const real = await original<typeof import('../src/utils/redact-known-secrets.js')>();
  return { ...real, knownSecretForms: vi.fn(real.knownSecretForms) };
});
const built = vi.mocked(knownSecretForms);
beforeEach(() => { built.mockClear(); });

const PEM = `-----BEGIN KEY-----\n${randomBytes(300).toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END KEY-----`;
const VALUES = ['pa"ss$wo\\rd-77', "it's a `secret` 100%&more", 'postgres-main', 'postgres-main-longer', PEM, ...Array.from({ length: 20 }, () => randomBytes(18).toString('base64')), 'short'];
const forms = (v: string) => [v, encodeURIComponent(v), Buffer.from(v).toString('base64'), JSON.stringify(v), v.replace(/'/g, "'\\''"), v.slice(0, 9), v.toUpperCase()];
const row = (i: number) => {
  const all = forms(VALUES[i % VALUES.length]);
  const other = forms(VALUES[(i * 7 + 3) % VALUES.length]);
  return { id: `foo-a${i}`, title: `Use ${all[i % all.length]} and ${other[(i + 2) % other.length]}`, description: `${other[i % other.length]}${all[(i + 1) % all.length]} ghp_${'A'.repeat(30)}`, labels: [all[0], 'plain', i], nested: { deep: [other[0]], none: null } };
};
const eachByItself = (v: unknown): unknown => {
  if (typeof v === 'string') return redactTokenShapes(redactSecretValues(v, VALUES.filter((x) => x.length >= 8), SNAPSHOT_REDACTION, false), SNAPSHOT_REDACTION);
  if (Array.isArray(v)) return v.map(eachByItself);
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, eachByItself(x)])) : v;
};

describe('redaction over a whole backlog', () => {
  it('works out the forms once, however many issues there are, and redacts as each text by itself', async () => {
    const rows = Array.from({ length: 400 }, (_, i) => row(i));
    const got = await projectBacklog(rows, 'foo', [], VALUES);
    expect(built).toHaveBeenCalledTimes(1);
    const byId = new Map(got.issues.map((r) => [r.id, r]));
    for (const r of rows) expect(byId.get(r.id)).toEqual(eachByItself(r));
    expect(got.redacted).toBeGreaterThan(1000);
    expect(JSON.stringify(got.issues)).not.toContain('postgres-main');
  });

  it('lets the server work between two issues', async () => {
    let turns = 0;
    let going = true;
    const tick = (): void => { turns++; if (going) setImmediate(tick); };
    setImmediate(tick);
    const text = 'an ordinary sentence of a description. '.repeat(500);
    await projectBacklog(Array.from({ length: 1000 }, (_, i) => ({ id: `foo-a${i}`, description: text })), 'foo', [], VALUES);
    going = false;
    expect(turns).toBeGreaterThan(1);
  });

  it('the texts of a sprint view share one set of forms', () => {
    const ctx = prepareClean(VALUES, null);
    for (let i = 0; i < 200; i++) cleanText(`title ${i} ${VALUES[i % 5]}`, ctx, 300);
    expect(built).toHaveBeenCalledTimes(1);
  });
});
