import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign, createHash, type KeyObject } from 'node:crypto';
import {
  canonicalJson,
  createCommandVerifier,
  dispatchVerifiedCommand,
  generateSprintNameV1Args,
  type CommandKey,
  type CommandRegistry,
  type NonceStore,
} from '../src/services/cloud-command-verify.js';
import { FileNonceStore, NONCE_QUARANTINE_MS, captureCommandKeys, readCommandKeys, createDeviceCommandVerifier, commandKeysPath, commandNoncesPath } from '../src/services/cloud-command-state.js';

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'command-signing-v1.json'), 'utf-8'));

const NOW = 1766016000000;
const WS = 'ws_vector';
const DEV = 'dev_vector';
const PROJ = 'proj_vector';

class MemNonces implements NonceStore {
  m = new Map<string, number>();
  has(n: string, now: number) { const u = this.m.get(n); return u !== undefined && u >= now; }
  add(n: string, until: number) { this.m.set(n, until); }
}

const COMMANDS: CommandRegistry = { generateSprintName: { 1: { validate: generateSprintNameV1Args } } };

function newKey(): { priv: KeyObject; key: CommandKey } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return { priv: privateKey, key: { kid: createHash('sha256').update(spki).digest('base64url'), alg: 'ES256', publicKey: spki.toString('base64') } };
}

let nonceCounter = 0;
function bodyFor(kid: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cmd: 'generateSprintName', v: 1,
    args: { projectId: PROJ, beads: [{ id: 'b-1', title: 'Do the thing' }] },
    requestId: 'req-1', workspaceId: WS, projectId: PROJ, targetDeviceId: DEV, generation: 3,
    issuedAt: NOW, expiresAt: NOW + 120_000, nonce: `nonce-${++nonceCounter}`, kid,
    ...over,
  };
}

function signed(priv: KeyObject, body: Record<string, unknown>, kid = body.kid as string) {
  const sig = sign('sha256', Buffer.from(canonicalJson(body), 'utf8'), { key: priv, dsaEncoding: 'der' }).toString('base64');
  return { body, sig, kid };
}

function verifier(keys: CommandKey[], over: { now?: number; nonces?: NonceStore; log?: (m: string) => void } = {}) {
  let k = keys;
  const v = createCommandVerifier({
    keys: () => k,
    workspaceId: WS,
    deviceId: DEV,
    supervised: () => ({ [PROJ]: 3 }),
    now: () => over.now ?? NOW,
    nonces: over.nonces ?? new MemNonces(),
    commands: COMMANDS,
    ...(over.log ? { log: over.log } : {}),
  });
  return Object.assign(v, { setKeys: (n: CommandKey[]) => { k = n; } });
}

describe('golden vector', () => {
  it('canonicalises to the vector bytes', () => {
    expect(canonicalJson(golden.payload.body)).toBe(golden.canonical);
  });

  it('verifies under the vector key', () => {
    const r = verifier([golden.key]).verifyCommand(golden.payload);
    expect(r).toEqual({ ok: true, command: golden.payload.body });
  });

  it('a P1363 rendering of the vector signature is refused (the contract signs DER)', () => {
    const der = Buffer.from(golden.payload.sig, 'base64');
    // DER: 30 len 02 rlen r 02 slen s -> r||s, 32 bytes each.
    const rLen = der[3];
    const r = der.subarray(4, 4 + rLen);
    const s = der.subarray(6 + rLen);
    const p1363 = Buffer.concat([r.subarray(r.length - 32), s.subarray(s.length - 32)]);
    expect(verifier([golden.key]).verifyCommand({ ...golden.payload, sig: p1363.toString('base64') })).toEqual({ ok: false, code: 'bad_signature' });
  });
});

describe('refusal codes, in contract order', () => {
  const a = newKey();
  const other = newKey();
  const code = (payload: unknown, opts: Parameters<typeof verifier>[1] = {}) => {
    const r = verifier([a.key], opts).verifyCommand(payload);
    return r.ok ? 'ok' : r.code;
  };

  it('accepts a good command', () => {
    expect(code(signed(a.priv, bodyFor(a.key.kid)))).toBe('ok');
  });

  it('malformed: not {body, sig, kid}, empty requestId/nonce, non-integer times, uncanonicalisable body', () => {
    const good = signed(a.priv, bodyFor(a.key.kid));
    expect(code(null)).toBe('malformed');
    expect(code({ body: good.body, kid: good.kid })).toBe('malformed');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { requestId: '' })))).toBe('malformed');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { nonce: 5 })))).toBe('malformed');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW + 0.5 })))).toBe('malformed');
    expect(code({ ...good, body: { ...good.body, args: { x: '\ud800' } } })).toBe('malformed');
    // malformed wins over an unknown kid.
    expect(code({ ...good, kid: 'nope', body: { ...good.body, kid: 'nope', requestId: '' } })).toBe('malformed');
  });

  it('unknown_kid: a kid not in the key set, or a body kid that differs; wins over a bad signature', () => {
    expect(code(signed(other.priv, bodyFor(other.key.kid)))).toBe('unknown_kid');
    const good = signed(a.priv, bodyFor(a.key.kid));
    expect(code({ ...good, kid: other.key.kid })).toBe('unknown_kid');
    expect(code({ ...good, body: { ...good.body, kid: other.key.kid } })).toBe('unknown_kid');
  });

  it('unknown_kid: a key whose kid does not hash its SPKI is never trusted', () => {
    const forged = { ...other.key, kid: a.key.kid };
    expect(verifier([forged]).verifyCommand(signed(other.priv, bodyFor(a.key.kid))).ok).toBe(false);
    expect(verifier([{ ...a.key, alg: 'RS256' }]).verifyCommand(signed(a.priv, bodyFor(a.key.kid)))).toEqual({ ok: false, code: 'unknown_kid' });
  });

  it('bad_signature: a tampered arg, a tampered sig, a signature by another key; wins over wrong_workspace', () => {
    const good = signed(a.priv, bodyFor(a.key.kid));
    expect(code({ ...good, body: { ...good.body, args: { projectId: PROJ, beads: [{ id: 'b-1', title: 'Do another thing' }] } } })).toBe('bad_signature');
    const sig = Buffer.from(good.sig, 'base64');
    sig[sig.length - 1] ^= 1;
    expect(code({ ...good, sig: sig.toString('base64') })).toBe('bad_signature');
    expect(code({ ...good, sig: 'not-a-signature' })).toBe('bad_signature');
    expect(code(signed(other.priv, bodyFor(a.key.kid)))).toBe('bad_signature');
    const wrongWs = signed(a.priv, bodyFor(a.key.kid, { workspaceId: 'ws-other' }));
    expect(code({ ...wrongWs, sig: good.sig })).toBe('bad_signature');
  });

  it('wrong_workspace then wrong_device', () => {
    expect(code(signed(a.priv, bodyFor(a.key.kid, { workspaceId: 'ws-other', targetDeviceId: 'dev-other' })))).toBe('wrong_workspace');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { targetDeviceId: 'dev-other', projectId: 'p-other' })))).toBe('wrong_device');
  });

  it('unknown_project then stale_generation; both win over the time checks', () => {
    expect(code(signed(a.priv, bodyFor(a.key.kid, { projectId: 'p-other', generation: 9 })))).toBe('unknown_project');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { projectId: 'toString' })))).toBe('unknown_project');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { generation: 2, expiresAt: NOW - 120_000, issuedAt: NOW - 180_000 })))).toBe('stale_generation');
  });

  it('clock_skew: issuedAt more than 60 s ahead; 60 s is allowed', () => {
    expect(code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW + 60_001, expiresAt: NOW + 120_000 })))).toBe('clock_skew');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW + 60_000, expiresAt: NOW + 120_000 })))).toBe('ok');
  });

  it('expired: expiresAt more than 60 s past; 60 s is allowed; wins over expiry_too_long', () => {
    expect(code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW - 120_000, expiresAt: NOW - 60_001 })))).toBe('expired');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW - 120_000, expiresAt: NOW - 60_000 })))).toBe('ok');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW - 600_000, expiresAt: NOW - 60_001 })))).toBe('expired');
  });

  it('expiry_too_long: a lifetime over 5 minutes, or not positive', () => {
    expect(code(signed(a.priv, bodyFor(a.key.kid, { expiresAt: NOW + 300_001 })))).toBe('expiry_too_long');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { expiresAt: NOW + 300_000 })))).toBe('ok');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { expiresAt: NOW })))).toBe('expiry_too_long');
  });

  it('replay: a nonce accepted before; a refused command does not burn its nonce', () => {
    const nonces = new MemNonces();
    const v = verifier([a.key], { nonces });
    const cmd = signed(a.priv, bodyFor(a.key.kid));
    expect(v.verifyCommand(cmd).ok).toBe(true);
    expect(v.verifyCommand(cmd)).toEqual({ ok: false, code: 'replay' });
    // Same nonce, re-signed with an unknown command: replay is checked first.
    expect(v.verifyCommand(signed(a.priv, { ...cmd.body, cmd: 'nope' }))).toEqual({ ok: false, code: 'replay' });
    const badArgs = signed(a.priv, bodyFor(a.key.kid, { args: { projectId: PROJ, beads: [], extra: 1 } }));
    expect(v.verifyCommand(badArgs)).toEqual({ ok: false, code: 'bad_args' });
    expect(nonces.m.has(badArgs.body.nonce as string)).toBe(false);
    expect(nonces.m.get(cmd.body.nonce as string)).toBe((cmd.body.expiresAt as number) + 60_000);
  });

  it('unknown_command, unsupported_version, bad_args', () => {
    expect(code(signed(a.priv, bodyFor(a.key.kid, { cmd: 'runShell', v: 9 })))).toBe('unknown_command');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { cmd: '__proto__' })))).toBe('unknown_command');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { v: 2, args: 'junk' })))).toBe('unsupported_version');
    expect(code(signed(a.priv, bodyFor(a.key.kid, { args: { projectId: PROJ, beads: [{ id: 'b', title: 't', evil: true }] } })))).toBe('bad_args');
  });

  it('logs only the code, requestId and cmd (never args or the signature)', () => {
    const lines: string[] = [];
    const cmd = signed(a.priv, bodyFor(a.key.kid, { workspaceId: 'ws-other', args: { projectId: PROJ, beads: [{ id: 'b', title: 'SECRET-ARG' }] } }));
    verifier([a.key], { log: (m) => lines.push(m) }).verifyCommand(cmd);
    expect(lines).toEqual(['cloud command refused: wrong_workspace (requestId req-1, cmd generateSprintName)']);
    expect(lines.join()).not.toContain('SECRET-ARG');
    expect(lines.join()).not.toContain(cmd.sig);
  });
});

describe('key rotation overlap', () => {
  it('accepts the previous key while it is advertised, refuses it once bootstrap drops it', () => {
    const prev = newKey();
    const cur = newKey();
    const v = verifier([cur.key, prev.key]);
    expect(v.verifyCommand(signed(prev.priv, bodyFor(prev.key.kid))).ok).toBe(true);
    expect(v.verifyCommand(signed(cur.priv, bodyFor(cur.key.kid))).ok).toBe(true);
    v.setKeys([cur.key]);
    expect(v.verifyCommand(signed(prev.priv, bodyFor(prev.key.kid)))).toEqual({ ok: false, code: 'unknown_kid' });
    v.setKeys([]);
    expect(v.verifyCommand(signed(cur.priv, bodyFor(cur.key.kid)))).toEqual({ ok: false, code: 'unknown_kid' });
  });
});

describe('canonicalJson (RFC 8785)', () => {
  it('sorts keys by UTF-16 code units (the RFC 8785 sort example)', () => {
    const o = { '\u20ac': 'Euro Sign', '\r': 'Carriage Return', '\ufb33': 'Hebrew Letter Dalet With Dagesh', '1': 'One', '\ud83d\ude00': 'Emoji: Grinning Face', '\u0080': 'Control', '\u00f6': 'Latin Small Letter O With Diaeresis' };
    // (Read back from the string: JS objects list integer-like keys first.)
    const keys = [...canonicalJson(o).matchAll(/"((?:[^"\\]|\\.)*)":/g)].map((m) => JSON.parse(`"${m[1]}"`));
    expect(keys).toEqual(['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33']);
  });

  it('sorts nested keys and keeps array order', () => {
    expect(canonicalJson({ b: [3, { z: 1, a: 2 }], a: null, c: true })).toBe('{"a":null,"b":[3,{"a":2,"z":1}],"c":true}');
  });

  it('escapes strings as RFC 8785 does', () => {
    expect(canonicalJson('\u20ac$\u000f\nA\'B"\\\\"/')).toBe('"\u20ac$\\u000f\\nA\'B\\"\\\\\\\\\\"/"');
    expect(canonicalJson('\u0001\b\t\f\r\u001f\u007f')).toBe('"\\u0001\\b\\t\\f\\r\\u001f\u007f"');
    expect(canonicalJson('\ud83d\ude00')).toBe('"\ud83d\ude00"');
  });

  it('formats numbers as ECMAScript does', () => {
    const cases: [number, string][] = [
      [0, '0'], [-0, '0'], [1, '1'], [-1, '-1'], [4.5, '4.5'], [4.50, '4.5'], [1e21, '1e+21'], [1e20, '100000000000000000000'],
      [1e-7, '1e-7'], [0.000001, '0.000001'], [333333333.3333333, '333333333.3333333'], [1e300 * 10, '1e+301'],
      [5e-324, '5e-324'], [9007199254740993, '9007199254740992'], [0.1 + 0.2, '0.30000000000000004'], [-1.5e-10, '-1.5e-10'],
    ];
    for (const [n, s] of cases) expect(canonicalJson(n)).toBe(s);
  });

  it('refuses what JSON cannot carry', () => {
    expect(() => canonicalJson(NaN)).toThrow();
    expect(() => canonicalJson(Infinity)).toThrow();
    expect(() => canonicalJson('\udc00x')).toThrow();
    expect(() => canonicalJson({ ['\ud800']: 1 })).toThrow();
    expect(() => canonicalJson(new Date(0))).toThrow();
    expect(() => canonicalJson(undefined)).toThrow();
    expect(() => canonicalJson({ a: () => 1 })).toThrow();
  });
});

describe('dispatchVerifiedCommand', () => {
  it('runs the handler only for a verified command', async () => {
    const a = newKey();
    const ran: unknown[] = [];
    const commands: CommandRegistry = { generateSprintName: { 1: { validate: generateSprintNameV1Args, run: (args) => { ran.push(args); return 'named'; } } } };
    const v = createCommandVerifier({ keys: () => [a.key], workspaceId: WS, deviceId: DEV, supervised: () => ({ [PROJ]: 3 }), now: () => NOW, nonces: new MemNonces(), commands });
    const good = signed(a.priv, bodyFor(a.key.kid));
    expect(await dispatchVerifiedCommand(v, commands, good)).toMatchObject({ ok: true, result: 'named' });
    expect(await dispatchVerifiedCommand(v, commands, good)).toEqual({ ok: false, code: 'replay' });
    expect(await dispatchVerifiedCommand(v, commands, { ...good, body: { ...good.body, nonce: 'n2' } })).toEqual({ ok: false, code: 'bad_signature' });
    expect(ran).toHaveLength(1);
  });
});

describe('device state', () => {
  let dir: string;
  const creds = { workspaceId: WS, deviceId: DEV };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cmd-verify-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('a replayed nonce is refused across a restart (a new store on the same file)', () => {
    const a = newKey();
    const cmd = signed(a.priv, bodyFor(a.key.kid));
    const file = commandNoncesPath(dir);
    expect(verifier([a.key], { nonces: new FileNonceStore(file, NOW) }).verifyCommand(cmd).ok).toBe(true);
    expect(verifier([a.key], { nonces: new FileNonceStore(file, NOW + 1000) }).verifyCommand(cmd)).toEqual({ ok: false, code: 'replay' });
    expect(fs.readdirSync(dir)).toEqual(['cloud-command-nonces.json']);
  });

  it('prunes expired nonces on load and on write', () => {
    const file = commandNoncesPath(dir);
    const s = new FileNonceStore(file, NOW);
    s.add('old', NOW + 10, NOW);
    s.add('new', NOW + 100_000, NOW);
    expect(new FileNonceStore(file, NOW + 50).size).toBe(1);
    const t = new FileNonceStore(file, NOW);
    t.add('x', NOW + 200_000, NOW + 50);
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8'))).sort()).toEqual(['new', 'x']);
  });

  it('an unreadable replay cache refuses every command until no lost nonce can still be valid', () => {
    const a = newKey();
    const file = commandNoncesPath(dir);
    fs.writeFileSync(file, '{not json');
    const logs: string[] = [];
    const store = new FileNonceStore(file, NOW, (m) => logs.push(m));
    expect(logs[0]).toMatch(/could not be read/);
    expect(verifier([a.key], { nonces: store }).verifyCommand(signed(a.priv, bodyFor(a.key.kid)))).toEqual({ ok: false, code: 'replay' });
    const later = NOW + NONCE_QUARANTINE_MS;
    const fresh = signed(a.priv, bodyFor(a.key.kid, { issuedAt: later, expiresAt: later + 60_000 }));
    expect(verifier([a.key], { nonces: store, now: later }).verifyCommand(fresh).ok).toBe(true);
  });

  it('a nonce that cannot be persisted refuses the command', () => {
    const a = newKey();
    const failing: NonceStore = { has: () => false, add: () => { throw new Error('disk full'); } };
    expect(verifier([a.key], { nonces: failing }).verifyCommand(signed(a.priv, bodyFor(a.key.kid)))).toEqual({ ok: false, code: 'replay' });
  });

  it('captures keys only with device sync on; binds them to the device; bootstrap replaces, absent keeps', () => {
    const a = newKey();
    const b = newKey();
    const file = commandKeysPath(dir);
    expect(captureCommandKeys('join', [a.key], creds, { syncOn: () => false, file })).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(captureCommandKeys('join', [a.key, { ...b.key, kid: 'forged' }], creds, { syncOn: () => true, file })).toBe(true);
    expect(readCommandKeys(creds, file)).toEqual([a.key]);
    expect(readCommandKeys({ workspaceId: WS, deviceId: 'other' }, file)).toEqual([]);
    expect(captureCommandKeys('bootstrap', undefined, creds, { syncOn: () => true, file })).toBe(false);
    expect(readCommandKeys(creds, file)).toEqual([a.key]);
    captureCommandKeys('bootstrap', [b.key], creds, { syncOn: () => true, file });
    expect(readCommandKeys(creds, file)).toEqual([b.key]);
    captureCommandKeys('bootstrap', [], creds, { syncOn: () => true, file });
    expect(readCommandKeys(creds, file)).toEqual([]);
  });

  it('createDeviceCommandVerifier: null with sync off or not joined; reads the stored keys otherwise', () => {
    const a = newKey();
    const dc = { server: 'https://x', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'c' };
    expect(createDeviceCommandVerifier({ syncOn: () => false, readCredentials: () => dc, dir })).toBeNull();
    expect(createDeviceCommandVerifier({ syncOn: () => true, readCredentials: () => null, dir })).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
    captureCommandKeys('join', [a.key], dc, { syncOn: () => true, file: commandKeysPath(dir) });
    const v = createDeviceCommandVerifier({ syncOn: () => true, readCredentials: () => dc, dir, now: () => NOW, supervised: () => ({ [PROJ]: 3 }), commands: COMMANDS })!;
    expect(v.verifyCommand(signed(a.priv, bodyFor(a.key.kid))).ok).toBe(true);
  });
});
