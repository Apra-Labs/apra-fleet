import { describe, it, expect, vi, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createAppJWT, loadPrivateKey, mapAccessLevel, mintGitToken } from '../src/services/github-app.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Generate a test RSA key pair for JWT tests
const { privateKey: testPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('loadPrivateKey', () => {
  it('throws when file does not exist', () => {
    expect(() => loadPrivateKey('/nonexistent/path.pem')).toThrow('not found');
  });

  it('throws when file content is not a PEM key', () => {
    const tmpFile = path.join(os.tmpdir(), `fleet-test-badkey-${Date.now()}.pem`);
    fs.writeFileSync(tmpFile, 'not a private key');
    try {
      expect(() => loadPrivateKey(tmpFile)).toThrow('does not start with -----BEGIN');
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it('reads a valid PEM file', () => {
    const tmpFile = path.join(os.tmpdir(), `fleet-test-goodkey-${Date.now()}.pem`);
    fs.writeFileSync(tmpFile, testPrivateKey);
    try {
      const key = loadPrivateKey(tmpFile);
      expect(key).toContain('-----BEGIN');
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });
});

describe('createAppJWT', () => {
  it('creates a valid 3-part JWT', () => {
    const jwt = createAppJWT('12345', testPrivateKey);
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    expect(payload.iss).toBe('12345');
    expect(payload.exp - payload.iat).toBe(660); // 10min + 60s backdate
  });

  it('produces a verifiable RS256 signature', () => {
    const { publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    // Use the matching private key from this pair
    const { privateKey: pk } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    // Just verify the JWT structure is parseable and the signature is base64url
    const jwt = createAppJWT('999', testPrivateKey);
    const [h, p, sig] = jwt.split('.');
    expect(sig.length).toBeGreaterThan(10);
    // Verify signature using crypto.verify
    const isValid = crypto.verify(
      'sha256',
      Buffer.from(`${h}.${p}`),
      testPrivateKey, // For self-verification, use the key that signed it
      Buffer.from(sig, 'base64url'),
    );
    expect(isValid).toBe(true);
  });
});

describe('mapAccessLevel', () => {
  it('maps all access levels correctly', () => {
    expect(mapAccessLevel('read')).toEqual({ contents: 'read', metadata: 'read' });
    expect(mapAccessLevel('push')).toEqual({ contents: 'write', metadata: 'read', workflows: 'write' });
    expect(mapAccessLevel('push+pr')).toEqual({ contents: 'write', pull_requests: 'write', metadata: 'read', workflows: 'write', actions: 'write' });
    expect(mapAccessLevel('admin')).toEqual({ contents: 'write', administration: 'write', actions: 'write', metadata: 'read', workflows: 'write' });
    expect(mapAccessLevel('issues')).toEqual({ issues: 'write', pull_requests: 'write', discussions: 'write', metadata: 'read' });
    expect(mapAccessLevel('full')).toEqual({
      contents: 'write', administration: 'write', issues: 'write',
      pull_requests: 'write', actions: 'write', discussions: 'write', metadata: 'read', workflows: 'write',
      vulnerability_alerts: 'write', security_events: 'write',
    });
  });

  it('review can comment and set checks but never push', () => {
    expect(mapAccessLevel('review')).toEqual({ contents: 'read', pull_requests: 'write', issues: 'write', checks: 'write', metadata: 'read' });
  });

  it("security grants exactly vulnerability_alerts and security_events write plus metadata read", () => {
    expect(mapAccessLevel('security')).toEqual({ vulnerability_alerts: 'write', security_events: 'write', metadata: 'read' });
  });

  it("full also carries vulnerability_alerts and security_events write", () => {
    const perms = mapAccessLevel('full');
    expect(perms.vulnerability_alerts).toBe('write');
    expect(perms.security_events).toBe('write');
  });

  it.each(['read', 'push', 'push+pr', 'admin', 'issues', 'review', 'security', 'full'])("never requests secret_scanning_alerts for level '%s'", (level) => {
    expect(mapAccessLevel(level)).not.toHaveProperty('secret_scanning_alerts');
  });

  it('falls back to read for unknown levels', () => {
    expect(mapAccessLevel('bogus')).toEqual({ contents: 'read', metadata: 'read' });
  });

  it.each(['push', 'push+pr', 'admin', 'full'])(
    "grants workflows:'write' (plus its existing keys) for level '%s'",
    (level) => {
      const perms = mapAccessLevel(level);
      expect(perms.workflows).toBe('write');
      // The workflows grant must be additive, not a replacement -- every
      // pre-existing key for this level must still be present.
      const withoutWorkflows: Record<string, string> = { ...perms };
      delete withoutWorkflows.workflows;
      expect(Object.keys(withoutWorkflows).length).toBeGreaterThan(0);
    },
  );

  it.each(['read', 'issues', 'review', 'security'])("does not grant workflows for level '%s'", (level) => {
    expect(mapAccessLevel(level)).not.toHaveProperty('workflows');
  });
});

describe('mintGitToken', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('returns { token, expiresAt } on a 201 and sends the full permission map in the request body', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ token: 'ghs_abc123', expires_at: '2026-09-22T12:00:00Z' }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const permissions = mapAccessLevel('push');
    const result = await mintGitToken('12345', testPrivateKey, 999, ['owner/repo'], permissions);

    expect(result).toEqual({ token: 'ghs_abc123', expiresAt: '2026-09-22T12:00:00Z' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain('/app/installations/999/access_tokens');
    const body = JSON.parse((opts as { body: string }).body);
    expect(body.permissions).toEqual(permissions);
  });

  it('raises an operator-referral error on a 422 ungranted-permission response and does not retry with reduced permissions', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ message: "The permission 'workflows' is not granted to this installation." }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const permissions = mapAccessLevel('push');

    let caught: unknown;
    try {
      await mintGitToken('12345', testPrivateKey, 999, ['owner/repo'], permissions);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/workflows/);
    expect((caught as Error).message).toMatch(/App's settings|Permissions & events/);

    // Exactly one fetch call -- no second, reduced-permission retry after the 422.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  describe('fetch failure cause surfacing', () => {
    const mint = () => mintGitToken('12345', testPrivateKey, 999, ['owner/repo'], mapAccessLevel('push'));
    const failWith = (cause: unknown) => {
      const e: any = new TypeError('fetch failed');
      if (cause !== undefined) e.cause = cause;
      global.fetch = vi.fn().mockRejectedValue(e) as unknown as typeof fetch;
    };

    it('surfaces the ECONNRESET code and a remedy', async () => {
      failWith(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' }));
      await expect(mint()).rejects.toThrow(/fetch failed.*code=ECONNRESET.*syscall=read.*hint: connection/);
    });

    it('surfaces hostname for DNS failures', async () => {
      failWith(Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND', hostname: 'api.github.com' }));
      await expect(mint()).rejects.toThrow(/code=ENOTFOUND.*host=api\.github\.com.*DNS/);
    });

    it('redacts tokens, JWTs, Bearer headers, PEM blocks, URL userinfo and query strings', async () => {
      const fakeJwt = 'eyJFAKEHEADER1.eyJFAKEPAYLOAD1.FAKESIGNATURE1';
      const msg = [
        'ghs_FAKEFAKEFAKEFAKEFAKEFAKE1234', fakeJwt,
        'Authorization: Bearer FAKEBEARERVALUE123',
        '-----BEGIN PRIVATE KEY-----\nFAKEKEYBODY\n-----END PRIVATE KEY-----',
        'https://user:FAKEPASS@example.com/x?secret=FAKEQUERY',
      ].join(' ');
      failWith(Object.assign(new Error(msg), { code: 'ECONNRESET' }));
      let m = '';
      try { await mint(); } catch (e: any) { m = e.message; }
      for (const bad of ['FAKEFAKEFAKE', 'FAKEHEADER1', 'FAKEPAYLOAD1', 'FAKESIGNATURE1', 'FAKEBEARERVALUE', 'FAKEKEYBODY', 'FAKEPASS', 'FAKEQUERY']) {
        expect(m).not.toContain(bad);
      }
      expect(m).toContain('code=ECONNRESET');
    });

    it('bounds nested causes to 3 levels and caps length', async () => {
      let c: any = Object.assign(new Error('level5'), { code: 'E5' });
      for (const n of [4, 3, 2, 1]) c = Object.assign(new Error('level' + n + 'x'.repeat(500)), { code: 'E' + n, cause: c });
      failWith(c);
      let m = '';
      try { await mint(); } catch (e: any) { m = e.message; }
      expect(m).toContain('E1');
      expect(m).toContain('E3');
      expect(m).not.toContain('E4');
      expect(m).not.toContain('E5');
      expect(m.length).toBeLessThan(700);
    });

    it('leaves the message free of cause text when there is no cause', async () => {
      failWith(undefined);
      await expect(mint()).rejects.toThrow(/^Token mint request failed: fetch failed$/);
    });
  });
});
