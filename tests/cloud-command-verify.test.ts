import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign, createHash, type KeyObject } from 'node:crypto';
import {
  canonicalJson,
  commandIdOf,
  createCommandVerifier,
  dispatchVerifiedCommand,
  generateSprintNameV1Args,
  strictBase64,
  KEY_REFRESH_INTERVAL_MS,
  NonceReplayedError,
  type CommandKey,
  type CommandRegistry,
  type NonceStore,
} from '../src/services/cloud-command-verify.js';
import { FileNonceStore, nonceStoreFor, refreshCommandKeysFromBootstrap, NONCE_QUARANTINE_MS, captureCommandKeys, readCommandKeys, createDeviceCommandVerifier, commandKeysPath, commandNoncesPath } from '../src/services/cloud-command-state.js';

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'command-signing-v1.json'), 'utf-8'));

const NOW = 1766016000000;
const WS = 'ws_vector';
const DEV = 'dev_vector';
const PROJ = 'proj_vector';

class MemNonces implements NonceStore {
  m = new Map<string, number>();
  available() { return true; }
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

/** A payload and the msg_id the cloud sends it under. */
function inEnvelope(payload: unknown): [unknown, unknown] {
  return [payload, commandIdOf((payload as { body?: Record<string, unknown> } | null)?.body ?? {})];
}

function verifier(keys: CommandKey[], over: { now?: number; nonces?: NonceStore; log?: (m: string) => void; refreshKeys?: () => Promise<boolean> } = {}) {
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
    ...(over.refreshKeys ? { refreshKeys: over.refreshKeys } : {}),
  });
  return Object.assign(v, { setKeys: (n: CommandKey[]) => { k = n; } });
}

describe('wrong_command_id (the envelope id is the one computed from the signed body)', () => {
  const a = newKey();
  it('computes the contract vector', () => {
    expect(commandIdOf({ workspaceId: 'ws_vector', projectId: 'proj_vector', requestId: 'req_vector_0001' })).toBe('7PA49J5DKCVRJ4S9059Y2JMYSX');
    expect(commandIdOf(golden.payload.body)).toBe(golden.commandId);
  });

  it('a relabelled command, a missing id and another spelling of the id are refused; the nonce is not used up', async () => {
    const v = verifier([a.key]);
    const cmd = signed(a.priv, bodyFor(a.key.kid));
    const id = commandIdOf(cmd.body)!;
    for (const msgId of [commandIdOf({ ...cmd.body, requestId: 'req-2' }), undefined, null, '', id.toLowerCase(), [id]]) {
      expect(await v.verifyCommand(cmd, msgId)).toEqual({ ok: false, code: 'wrong_command_id' });
    }
    expect((await v.verifyCommand(cmd, id)).ok).toBe(true);
  });

  it('comes after the signature and before every refusal that is reported', async () => {
    const v = verifier([a.key]);
    const cmd = signed(a.priv, bodyFor(a.key.kid, { workspaceId: 'ws-other' }));
    expect(await v.verifyCommand(cmd, 'x')).toEqual({ ok: false, code: 'wrong_command_id' });
    expect(await v.verifyCommand({ ...cmd, body: { ...cmd.body, nonce: 'n' } }, 'x')).toEqual({ ok: false, code: 'bad_signature' });
  });

  it.each([['a number', { projectId: 7 }], ['a line feed', { requestId: 'a\nb' }]])('an id part that is %s has no id: refused whatever the envelope says', async (_n, over) => {
    const cmd = signed(a.priv, bodyFor(a.key.kid, over));
    expect(commandIdOf(cmd.body)).toBeNull();
    expect(await verifier([a.key]).verifyCommand(cmd, null)).toEqual({ ok: false, code: 'wrong_command_id' });
  });

  it('the handler of a relabelled command never runs', async () => {
    let ran = 0;
    const v = verifier([a.key]);
    const spy = { ...v, commands: { generateSprintName: { 1: { validate: generateSprintNameV1Args, run: () => { ran++; } } } } };
    expect(await dispatchVerifiedCommand(spy, signed(a.priv, bodyFor(a.key.kid)), 'x')).toEqual({ ok: false, code: 'wrong_command_id' });
    expect(ran).toBe(0);
  });
});

describe('golden vector', () => {
  it('canonicalises to the vector bytes', async () => {
    expect(canonicalJson(golden.payload.body)).toBe(golden.canonical);
  });

  it('verifies under the vector key', async () => {
    const r = await verifier([golden.key]).verifyCommand(...inEnvelope(golden.payload));
    expect(r).toEqual({ ok: true, command: golden.payload.body });
  });

  it('a P1363 rendering of the vector signature is refused (the contract signs DER)', async () => {
    const der = Buffer.from(golden.payload.sig, 'base64');
    // DER: 30 len 02 rlen r 02 slen s -> r||s, 32 bytes each.
    const rLen = der[3];
    const r = der.subarray(4, 4 + rLen);
    const s = der.subarray(6 + rLen);
    const p1363 = Buffer.concat([r.subarray(r.length - 32), s.subarray(s.length - 32)]);
    expect(await verifier([golden.key]).verifyCommand(...inEnvelope({ ...golden.payload, sig: p1363.toString('base64') }))).toEqual({ ok: false, code: 'bad_signature' });
  });
});

describe('refusal codes, in contract order', () => {
  const a = newKey();
  const other = newKey();
  const code = async (payload: unknown, opts: Parameters<typeof verifier>[1] = {}) => {
    const r = await verifier([a.key], opts).verifyCommand(...inEnvelope(payload));
    return r.ok ? 'ok' : r.code;
  };

  it('accepts a good command', async () => {
    expect(await code(signed(a.priv, bodyFor(a.key.kid)))).toBe('ok');
  });

  it('malformed: not {body, sig, kid}, empty requestId/nonce, non-integer times, uncanonicalisable body', async () => {
    const good = signed(a.priv, bodyFor(a.key.kid));
    expect(await code(null)).toBe('malformed');
    expect(await code({ body: good.body, kid: good.kid })).toBe('malformed');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { requestId: '' })))).toBe('malformed');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { nonce: 5 })))).toBe('malformed');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW + 0.5 })))).toBe('malformed');
    expect(await code({ ...good, body: { ...good.body, args: { x: '\ud800' } } })).toBe('malformed');
    // malformed wins over an unknown kid.
    expect(await code({ ...good, kid: 'nope', body: { ...good.body, kid: 'nope', requestId: '' } })).toBe('malformed');
  });

  it('unknown_kid: a kid not in the key set, or a body kid that differs; wins over a bad signature', async () => {
    expect(await code(signed(other.priv, bodyFor(other.key.kid)))).toBe('unknown_kid');
    const good = signed(a.priv, bodyFor(a.key.kid));
    expect(await code({ ...good, kid: other.key.kid })).toBe('unknown_kid');
    expect(await code({ ...good, body: { ...good.body, kid: other.key.kid } })).toBe('unknown_kid');
  });

  it('unknown_kid: a key whose kid does not hash its SPKI is never trusted', async () => {
    const forged = { ...other.key, kid: a.key.kid };
    expect((await verifier([forged]).verifyCommand(...inEnvelope(signed(other.priv, bodyFor(a.key.kid))))).ok).toBe(false);
    expect(await verifier([{ ...a.key, alg: 'RS256' }]).verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid))))).toEqual({ ok: false, code: 'unknown_kid' });
  });

  it('bad_signature: a tampered arg, a tampered sig, a signature by another key; wins over wrong_workspace', async () => {
    const good = signed(a.priv, bodyFor(a.key.kid));
    expect(await code({ ...good, body: { ...good.body, args: { projectId: PROJ, beads: [{ id: 'b-1', title: 'Do another thing' }] } } })).toBe('bad_signature');
    const sig = Buffer.from(good.sig, 'base64');
    sig[sig.length - 1] ^= 1;
    expect(await code({ ...good, sig: sig.toString('base64') })).toBe('bad_signature');
    expect(await code({ ...good, sig: 'not-a-signature' })).toBe('bad_signature');
    expect(await code(signed(other.priv, bodyFor(a.key.kid)))).toBe('bad_signature');
    const wrongWs = signed(a.priv, bodyFor(a.key.kid, { workspaceId: 'ws-other' }));
    expect(await code({ ...wrongWs, sig: good.sig })).toBe('bad_signature');
  });

  it('wrong_workspace then wrong_device', async () => {
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { workspaceId: 'ws-other', targetDeviceId: 'dev-other' })))).toBe('wrong_workspace');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { targetDeviceId: 'dev-other', projectId: 'p-other' })))).toBe('wrong_device');
  });

  it('unknown_project then stale_generation; both win over the time checks', async () => {
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { projectId: 'p-other', generation: 9 })))).toBe('unknown_project');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { projectId: 'toString' })))).toBe('unknown_project');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { generation: 2, expiresAt: NOW - 120_000, issuedAt: NOW - 180_000 })))).toBe('stale_generation');
  });

  it('clock_skew: issuedAt more than 60 s ahead; 60 s is allowed', async () => {
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW + 60_001, expiresAt: NOW + 120_000 })))).toBe('clock_skew');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW + 60_000, expiresAt: NOW + 120_000 })))).toBe('ok');
  });

  it('expired: expiresAt more than 60 s past; 60 s is allowed; wins over expiry_too_long', async () => {
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW - 120_000, expiresAt: NOW - 60_001 })))).toBe('expired');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW - 120_000, expiresAt: NOW - 60_000 })))).toBe('ok');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { issuedAt: NOW - 600_000, expiresAt: NOW - 60_001 })))).toBe('expired');
  });

  it('expiry_too_long: a lifetime over 5 minutes, or not positive', async () => {
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { expiresAt: NOW + 300_001 })))).toBe('expiry_too_long');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { expiresAt: NOW + 300_000 })))).toBe('ok');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { expiresAt: NOW })))).toBe('expiry_too_long');
  });

  it('replay: a nonce accepted before; a refused command does not burn its nonce', async () => {
    const nonces = new MemNonces();
    const v = verifier([a.key], { nonces });
    const cmd = signed(a.priv, bodyFor(a.key.kid));
    expect((await v.verifyCommand(...inEnvelope(cmd))).ok).toBe(true);
    expect(await v.verifyCommand(...inEnvelope(cmd))).toEqual({ ok: false, code: 'replay' });
    // Same nonce, re-signed with an unknown command: replay is checked first.
    expect(await v.verifyCommand(...inEnvelope(signed(a.priv, { ...cmd.body, cmd: 'nope' })))).toEqual({ ok: false, code: 'replay' });
    const badArgs = signed(a.priv, bodyFor(a.key.kid, { args: { projectId: PROJ, beads: [], extra: 1 } }));
    expect(await v.verifyCommand(...inEnvelope(badArgs))).toEqual({ ok: false, code: 'bad_args' });
    expect(nonces.m.has(badArgs.body.nonce as string)).toBe(false);
    expect(nonces.m.get(cmd.body.nonce as string)).toBe((cmd.body.expiresAt as number) + 60_000);
  });

  it('unknown_command, unsupported_version, bad_args', async () => {
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { cmd: 'runShell', v: 9 })))).toBe('unknown_command');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { cmd: '__proto__' })))).toBe('unknown_command');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { v: 2, args: 'junk' })))).toBe('unsupported_version');
    expect(await code(signed(a.priv, bodyFor(a.key.kid, { args: { projectId: PROJ, beads: [{ id: 'b', title: 't', evil: true }] } })))).toBe('bad_args');
  });

  it('logs only the code, requestId and cmd (never args or the signature)', async () => {
    const lines: string[] = [];
    const cmd = signed(a.priv, bodyFor(a.key.kid, { workspaceId: 'ws-other', args: { projectId: PROJ, beads: [{ id: 'b', title: 'SECRET-ARG' }] } }));
    await verifier([a.key], { log: (m) => lines.push(m) }).verifyCommand(...inEnvelope(cmd));
    expect(lines).toEqual(['cloud command refused: wrong_workspace (requestId req-1, cmd generateSprintName)']);
    expect(lines.join()).not.toContain('SECRET-ARG');
    expect(lines.join()).not.toContain(cmd.sig);
  });
});

describe('key rotation overlap', () => {
  it('accepts the previous key while it is advertised, refuses it once bootstrap drops it', async () => {
    const prev = newKey();
    const cur = newKey();
    const v = verifier([cur.key, prev.key]);
    expect((await v.verifyCommand(...inEnvelope(signed(prev.priv, bodyFor(prev.key.kid))))).ok).toBe(true);
    expect((await v.verifyCommand(...inEnvelope(signed(cur.priv, bodyFor(cur.key.kid))))).ok).toBe(true);
    v.setKeys([cur.key]);
    expect(await v.verifyCommand(...inEnvelope(signed(prev.priv, bodyFor(prev.key.kid))))).toEqual({ ok: false, code: 'unknown_kid' });
    v.setKeys([]);
    expect(await v.verifyCommand(...inEnvelope(signed(cur.priv, bodyFor(cur.key.kid))))).toEqual({ ok: false, code: 'unknown_kid' });
  });
});

describe('canonicalJson (RFC 8785)', () => {
  it('sorts keys by UTF-16 code units (the RFC 8785 sort example)', async () => {
    const o = { '\u20ac': 'Euro Sign', '\r': 'Carriage Return', '\ufb33': 'Hebrew Letter Dalet With Dagesh', '1': 'One', '\ud83d\ude00': 'Emoji: Grinning Face', '\u0080': 'Control', '\u00f6': 'Latin Small Letter O With Diaeresis' };
    // (Read back from the string: JS objects list integer-like keys first.)
    const keys = [...canonicalJson(o).matchAll(/"((?:[^"\\]|\\.)*)":/g)].map((m) => JSON.parse(`"${m[1]}"`));
    expect(keys).toEqual(['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33']);
  });

  it('sorts nested keys and keeps array order', async () => {
    expect(canonicalJson({ b: [3, { z: 1, a: 2 }], a: null, c: true })).toBe('{"a":null,"b":[3,{"a":2,"z":1}],"c":true}');
  });

  it('escapes strings as RFC 8785 does', async () => {
    expect(canonicalJson('\u20ac$\u000f\nA\'B"\\\\"/')).toBe('"\u20ac$\\u000f\\nA\'B\\"\\\\\\\\\\"/"');
    expect(canonicalJson('\u0001\b\t\f\r\u001f\u007f')).toBe('"\\u0001\\b\\t\\f\\r\\u001f\u007f"');
    expect(canonicalJson('\ud83d\ude00')).toBe('"\ud83d\ude00"');
  });

  it('formats numbers as ECMAScript does', async () => {
    const cases: [number, string][] = [
      [0, '0'], [-0, '0'], [1, '1'], [-1, '-1'], [4.5, '4.5'], [4.50, '4.5'], [1e21, '1e+21'], [1e20, '100000000000000000000'],
      [1e-7, '1e-7'], [0.000001, '0.000001'], [333333333.3333333, '333333333.3333333'], [1e300 * 10, '1e+301'],
      [5e-324, '5e-324'], [9007199254740993, '9007199254740992'], [0.1 + 0.2, '0.30000000000000004'], [-1.5e-10, '-1.5e-10'],
    ];
    for (const [n, s] of cases) expect(canonicalJson(n)).toBe(s);
  });

  it('refuses what JSON cannot carry', async () => {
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
    expect(await dispatchVerifiedCommand(v, ...inEnvelope(good))).toMatchObject({ ok: true, result: 'named' });
    expect(await dispatchVerifiedCommand(v, ...inEnvelope(good))).toEqual({ ok: false, code: 'replay' });
    expect(await dispatchVerifiedCommand(v, ...inEnvelope({ ...good, body: { ...good.body, nonce: 'n2' } }))).toEqual({ ok: false, code: 'bad_signature' });
    expect(ran).toHaveLength(1);
  });

  it('runs the handler of the registry the verifier validated against, never another', async () => {
    const a = newKey();
    const ran: string[] = [];
    const commands: CommandRegistry = { generateSprintName: { 1: { validate: generateSprintNameV1Args, run: () => { ran.push('validated'); } } } };
    const v = createCommandVerifier({ keys: () => [a.key], workspaceId: WS, deviceId: DEV, supervised: () => ({ [PROJ]: 3 }), now: () => NOW, nonces: new MemNonces(), commands });
    expect(v.commands).toBe(commands);
    expect(dispatchVerifiedCommand.length).toBe(3);
    await dispatchVerifiedCommand(v, ...inEnvelope(signed(a.priv, bodyFor(a.key.kid))));
    expect(ran).toEqual(['validated']);
  });
});

describe('device state', () => {
  let dir: string;
  const creds = { workspaceId: WS, deviceId: DEV };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cmd-verify-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('a replayed nonce is refused across a restart (a new store on the same file)', async () => {
    const a = newKey();
    const cmd = signed(a.priv, bodyFor(a.key.kid));
    const file = commandNoncesPath(dir);
    expect((await verifier([a.key], { nonces: new FileNonceStore(file, NOW) }).verifyCommand(...inEnvelope(cmd))).ok).toBe(true);
    expect(await verifier([a.key], { nonces: new FileNonceStore(file, NOW + 1000) }).verifyCommand(...inEnvelope(cmd))).toEqual({ ok: false, code: 'replay' });
    expect(fs.readdirSync(dir)).toEqual(['cloud-command-nonces.json']);
  });

  it('prunes expired nonces on load and on write', async () => {
    const file = commandNoncesPath(dir);
    const s = new FileNonceStore(file, NOW);
    s.add('old', NOW + 10, NOW);
    s.add('new', NOW + 100_000, NOW);
    expect(new FileNonceStore(file, NOW + 50).size).toBe(1);
    const t = new FileNonceStore(file, NOW);
    t.add('x', NOW + 200_000, NOW + 50);
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8'))).sort()).toEqual(['new', 'x']);
  });

  it('an unreadable replay cache refuses every command until no lost nonce can still be valid', async () => {
    const a = newKey();
    const file = commandNoncesPath(dir);
    fs.writeFileSync(file, '{not json');
    const logs: string[] = [];
    const store = new FileNonceStore(file, NOW, (m) => logs.push(m));
    expect(logs[0]).toMatch(/could not be read/);
    expect(store.available(NOW)).toBe(false);
    // The quarantine answers at the replay position: identity checks still come first.
    expect(await verifier([a.key], { nonces: store }).verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid, { targetDeviceId: 'x' }))))).toEqual({ ok: false, code: 'wrong_device' });
    expect(await verifier([a.key], { nonces: store }).verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid))))).toEqual({ ok: false, code: 'replay_store_unavailable' });
    expect(() => store.add('n', NOW + 1, NOW)).toThrow();
    // The store check comes before the command checks: an unknown command is still refused as the store.
    expect(await verifier([a.key], { nonces: store }).verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid, { cmd: 'nope' }))))).toEqual({ ok: false, code: 'replay_store_unavailable' });
    const later = NOW + NONCE_QUARANTINE_MS;
    const fresh = signed(a.priv, bodyFor(a.key.kid, { issuedAt: later, expiresAt: later + 60_000 }));
    expect((await verifier([a.key], { nonces: store, now: later }).verifyCommand(...inEnvelope(fresh))).ok).toBe(true);
  });

  it('a nonce that cannot be persisted refuses the command', async () => {
    const a = newKey();
    const failing: NonceStore = { available: () => true, has: () => false, add: () => { throw new Error('disk full'); } };
    expect(await verifier([a.key], { nonces: failing }).verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid))))).toEqual({ ok: false, code: 'replay_store_unavailable' });
  });

  it('a cache damaged while running is found at the next write: replay_store_unavailable, then overwritten after the quarantine', async () => {
    const a = newKey();
    const file = commandNoncesPath(dir);
    const store = new FileNonceStore(file, NOW);
    expect((await verifier([a.key], { nonces: store }).verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid))))).ok).toBe(true);
    fs.writeFileSync(file, '[1,2');
    expect(await verifier([a.key], { nonces: store }).verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid))))).toEqual({ ok: false, code: 'replay_store_unavailable' });
    const later = NOW + NONCE_QUARANTINE_MS;
    const fresh = signed(a.priv, bodyFor(a.key.kid, { issuedAt: later, expiresAt: later + 60_000 }));
    expect((await verifier([a.key], { nonces: store, now: later }).verifyCommand(...inEnvelope(fresh))).ok).toBe(true);
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8')))).toEqual([fresh.body.nonce]);
  });

  it('two stores on one file never lose each other\'s nonces; one store per file per process', async () => {
    const file = commandNoncesPath(dir);
    const s1 = new FileNonceStore(file, NOW);
    const s2 = new FileNonceStore(file, NOW);
    s1.add('A', NOW + 100_000, NOW);
    s2.add('B', NOW + 100_000, NOW);
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8'))).sort()).toEqual(['A', 'B']);
    expect(new FileNonceStore(file, NOW).has('A', NOW)).toBe(true);
    // A nonce the other store recorded meanwhile is never recorded (and accepted) twice: a replay.
    expect(() => s2.add('A', NOW + 100_000, NOW)).toThrow(NonceReplayedError);
    const a = newKey();
    const cmd = signed(a.priv, bodyFor(a.key.kid));
    const s3 = new FileNonceStore(file, NOW);
    const s4 = new FileNonceStore(file, NOW);
    expect((await verifier([a.key], { nonces: s3 }).verifyCommand(...inEnvelope(cmd))).ok).toBe(true);
    expect(await verifier([a.key], { nonces: s4 }).verifyCommand(...inEnvelope(cmd))).toEqual({ ok: false, code: 'replay' });
    expect(nonceStoreFor(file, NOW)).toBe(nonceStoreFor(path.join(dir, '.', 'cloud-command-nonces.json'), NOW));
  });

  it('captures keys only with device sync on; binds them to the device; bootstrap replaces, absent keeps', async () => {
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
    // No revoke-all: an empty, null, non-list or all-invalid list keeps the stored keys.
    const logs: string[] = [];
    for (const bad of [[], null, 'junk', [{ ...a.key, kid: 'forged' }], [{ ...a.key, alg: 'RS256' }]]) {
      expect(captureCommandKeys('bootstrap', bad, creds, { syncOn: () => true, file, log: (m) => logs.push(m) })).toBe(false);
      expect(readCommandKeys(creds, file)).toEqual([b.key]);
    }
    expect(logs.filter((l) => l.includes('holds no valid key; the stored keys are kept'))).toHaveLength(5);
    // A non-empty list that omits a stored kid drops it.
    captureCommandKeys('bootstrap', [a.key], creds, { syncOn: () => true, file });
    expect(readCommandKeys(creds, file)).toEqual([a.key]);
  });

  it('a non-empty list whose entries are all invalid (bad SPKI, unknown alg, forged kid) keeps the stored keys, like []', async () => {
    const a = newKey();
    const file = commandKeysPath(dir);
    captureCommandKeys('join', [a.key], creds, { syncOn: () => true, file });
    const junkSpki = Buffer.from('not a key').toString('base64');
    const allInvalid = [
      { kid: createHash('sha256').update(Buffer.from('not a key')).digest('base64url'), alg: 'ES256', publicKey: junkSpki },
      { ...a.key, alg: 'EdDSA' },
      { ...newKey().key, kid: a.key.kid },
      { kid: a.key.kid, alg: 'ES256' },
    ];
    expect(captureCommandKeys('bootstrap', allInvalid, creds, { syncOn: () => true, file })).toBe(false);
    expect(readCommandKeys(creds, file)).toEqual([a.key]);
  });

  it('after a restart, a [] bootstrap still leaves the persisted keys verifying', async () => {
    const a = newKey();
    const dc = { server: 'https://cloud.example', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'c' };
    captureCommandKeys('join', [a.key], dc, { syncOn: () => true, file: commandKeysPath(dir) });
    // A new process: nothing in memory, only the files in the data dir.
    vi.resetModules();
    const fresh = await import('../src/services/cloud-command-state.js');
    expect(await fresh.refreshCommandKeysFromBootstrap({ creds: dc, fetch: (async () => new Response(JSON.stringify({ commandKeys: [] }), { status: 200 })) as unknown as typeof fetch, syncOn: () => true, file: fresh.commandKeysPath(dir) })).toBe(false);
    const v = fresh.createDeviceCommandVerifier({ syncOn: () => true, readCredentials: () => dc, dir, now: () => NOW, supervised: () => ({ [PROJ]: 3 }), commands: COMMANDS })!;
    expect((await v.verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid))))).ok).toBe(true);
  });

  it('a join reply with no valid key pins nothing', async () => {
    const file = commandKeysPath(dir);
    expect(captureCommandKeys('join', [], creds, { syncOn: () => true, file })).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('createDeviceCommandVerifier: null with sync off or not joined; reads the stored keys otherwise', async () => {
    const a = newKey();
    const dc = { server: 'https://x', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'c' };
    expect(createDeviceCommandVerifier({ syncOn: () => false, readCredentials: () => dc, dir })).toBeNull();
    expect(createDeviceCommandVerifier({ syncOn: () => true, readCredentials: () => null, dir })).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
    captureCommandKeys('join', [a.key], dc, { syncOn: () => true, file: commandKeysPath(dir) });
    const v = createDeviceCommandVerifier({ syncOn: () => true, readCredentials: () => dc, dir, now: () => NOW, supervised: () => ({ [PROJ]: 3 }), commands: COMMANDS })!;
    expect((await v.verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid))))).ok).toBe(true);
  });
});

describe('key checks', () => {
  it('a valid-kid ES256-labelled key that is not P-256 is never trusted', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
    const key: CommandKey = { kid: createHash('sha256').update(spki).digest('base64url'), alg: 'ES256', publicKey: spki.toString('base64') };
    expect(await verifier([key]).verifyCommand(...inEnvelope(signed(privateKey, bodyFor(key.kid))))).toEqual({ ok: false, code: 'unknown_kid' });
  });

  it('decodes signatures and keys as strict standard base64', async () => {
    const a = newKey();
    const good = signed(a.priv, bodyFor(a.key.kid));
    const urlSig = good.sig.replace(/\+/g, '-').replace(/\//g, '_');
    const variants = [`${good.sig}\n`, ` ${good.sig}`, good.sig.replace(/=+$/, ''), `${good.sig.slice(0, 8)}*${good.sig.slice(8)}`];
    if (urlSig !== good.sig) variants.push(urlSig);
    // (A 72-byte DER signature has no padding to strip: only spellings that differ count.)
    for (const sig of variants.filter((v) => v !== good.sig)) {
      expect(await verifier([a.key]).verifyCommand(...inEnvelope({ ...good, sig }))).toEqual({ ok: false, code: 'bad_signature' });
    }
    expect(strictBase64('AA==')).toEqual(Buffer.from([0]));
    expect(strictBase64('AB==')).toBeNull(); // non-zero pad bits
    expect(strictBase64('-_8=')).toBeNull();
    expect(strictBase64('')).toBeNull();
    const urlKey = { ...a.key, publicKey: a.key.publicKey.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
    if (urlKey.publicKey !== a.key.publicKey) {
      expect(await verifier([urlKey]).verifyCommand(...inEnvelope(signed(a.priv, bodyFor(a.key.kid))))).toEqual({ ok: false, code: 'unknown_kid' });
    }
  });
});

describe('key refresh on unknown_kid', () => {
  it('a rotated-in key verifies after one refresh; a second unknown kid inside 10 minutes makes no second refresh', async () => {
    const old = newKey();
    const rotated = newKey();
    const other = newKey();
    let calls = 0;
    const v = verifier([old.key], { refreshKeys: async () => { calls++; v.setKeys([rotated.key]); return true; } });
    expect((await v.verifyCommand(...inEnvelope(signed(rotated.priv, bodyFor(rotated.key.kid))))).ok).toBe(true);
    expect(calls).toBe(1);
    expect(await v.verifyCommand(...inEnvelope(signed(other.priv, bodyFor(other.key.kid))))).toEqual({ ok: false, code: 'unknown_kid' });
    expect(calls).toBe(1);
  });

  it('refreshes again once 10 minutes have passed; a failed refresh stays unknown_kid', async () => {
    const a = newKey();
    const other = newKey();
    let t = NOW;
    let calls = 0;
    const v = createCommandVerifier({
      keys: () => [a.key], workspaceId: WS, deviceId: DEV, supervised: () => ({ [PROJ]: 3 }), now: () => t,
      nonces: new MemNonces(), commands: COMMANDS,
      refreshKeys: async () => { calls++; if (calls === 2) throw new Error('down'); return false; },
    });
    const cmd = () => signed(other.priv, bodyFor(other.key.kid, { issuedAt: t, expiresAt: t + 60_000 }));
    expect(await v.verifyCommand(...inEnvelope(cmd()))).toEqual({ ok: false, code: 'unknown_kid' });
    t += KEY_REFRESH_INTERVAL_MS - 1;
    expect(await v.verifyCommand(...inEnvelope(cmd()))).toEqual({ ok: false, code: 'unknown_kid' });
    expect(calls).toBe(1);
    t += 1;
    expect(await v.verifyCommand(...inEnvelope(cmd()))).toEqual({ ok: false, code: 'unknown_kid' });
    expect(calls).toBe(2);
  });

  it('a flood of concurrent unknown kids at one verifier makes one refresh', async () => {
    const a = newKey();
    let calls = 0;
    const v = verifier([a.key], { refreshKeys: async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return true; } });
    const results = await Promise.all(Array.from({ length: 20 }, () => { const k = newKey(); return v.verifyCommand(...inEnvelope(signed(k.priv, bodyFor(k.key.kid)))); }));
    expect(calls).toBe(1);
    expect(results.every((r) => !r.ok && r.code === 'unknown_kid')).toBe(true);
  });

  it('no refresh for a malformed payload or a body kid that differs from the payload kid', async () => {
    const a = newKey();
    const other = newKey();
    let calls = 0;
    const v = verifier([a.key], { refreshKeys: async () => { calls++; return true; } });
    expect(await v.verifyCommand(...inEnvelope(signed(other.priv, bodyFor(other.key.kid, { requestId: '' }))))).toEqual({ ok: false, code: 'malformed' });
    const good = signed(a.priv, bodyFor(a.key.kid));
    expect(await v.verifyCommand(...inEnvelope({ ...good, kid: other.key.kid }))).toEqual({ ok: false, code: 'unknown_kid' });
    expect(calls).toBe(0);
  });

  describe('the device verifier re-reads bootstrap itself', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cmd-refresh-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('GETs bootstrap with the device credential (no redirects), stores the keys, verifies; once per 10 minutes process-wide', async () => {
      const old = newKey();
      const rotated = newKey();
      const dc = { server: 'https://cloud.example', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'cred-1' };
      captureCommandKeys('join', [old.key], dc, { syncOn: () => true, file: commandKeysPath(dir) });
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ members: [], commandKeys: [rotated.key, old.key] }), { status: 200 }));
      const mk = () => createDeviceCommandVerifier({ syncOn: () => true, readCredentials: () => dc, dir, now: () => NOW, supervised: () => ({ [PROJ]: 3 }), commands: COMMANDS, fetch: fetchMock as unknown as typeof fetch })!;
      expect((await mk().verifyCommand(...inEnvelope(signed(rotated.priv, bodyFor(rotated.key.kid))))).ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(`https://cloud.example/v1/ws/${WS}/bootstrap`);
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cred-1');
      expect(init.redirect).toBe('error');
      expect(readCommandKeys(dc, commandKeysPath(dir))).toEqual([rotated.key, old.key]);
      // A new verifier in the same process does not buy another read.
      const unknown = newKey();
      expect(await mk().verifyCommand(...inEnvelope(signed(unknown.priv, bodyFor(unknown.key.kid))))).toEqual({ ok: false, code: 'unknown_kid' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('a failed or keyless re-read keeps the stored keys and reports false', async () => {
      const a = newKey();
      const dc = { server: 'https://cloud.example', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'c' };
      const file = commandKeysPath(dir);
      captureCommandKeys('join', [a.key], dc, { syncOn: () => true, file });
      const replies = [new Response('x', { status: 503 }), new Response(JSON.stringify({ commandKeys: [] }), { status: 200 }), new Response('not json', { status: 200 })];
      for (const r of replies) {
        expect(await refreshCommandKeysFromBootstrap({ creds: dc, fetch: (async () => r) as unknown as typeof fetch, syncOn: () => true, file })).toBe(false);
        expect(readCommandKeys(dc, file)).toEqual([a.key]);
      }
      expect(await refreshCommandKeysFromBootstrap({ creds: dc, fetch: (async () => { throw new Error('net'); }) as unknown as typeof fetch, syncOn: () => true, file })).toBe(false);
    });
  });
});
