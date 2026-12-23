// Preloaded with `node --import` into a server process under test. Every
// outbound request API is replaced by a recorder that appends one JSON line
// per call to $APRA_TEST_NET_LOG:
//  - fetch, http(s).request/get and WebSocket are refused after recording, so
//    the process under test never reaches the network;
//  - net/tls connects are recorded and passed through (loopback IPC uses them).
// The test then compares the recorded lines against an explicit allowlist.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';

const logPath = process.env.APRA_TEST_NET_LOG;
if (!logPath) throw new Error('network-recorder-preload: APRA_TEST_NET_LOG is not set');

function record(kind, target) {
  fs.appendFileSync(logPath, JSON.stringify({ kind, target }) + '\n');
}

function describeTarget(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === 'object') {
    if (typeof input.url === 'string') return input.url;
    const host = input.hostname ?? input.host ?? '';
    const port = input.port ?? '';
    const p = input.path ?? '';
    if (input.socketPath) return `socket:${input.socketPath}`;
    return `${host}:${port}${p}`;
  }
  return String(input);
}

globalThis.fetch = async function recordedFetch(input) {
  record('fetch', describeTarget(input));
  throw new TypeError('network disabled by test (network-recorder-preload)');
};

for (const [name, mod] of [['http', http], ['https', https]]) {
  for (const fn of ['request', 'get']) {
    mod[fn] = function recordedRequest(input) {
      record(`${name}.${fn}`, describeTarget(input));
      throw new Error('network disabled by test (network-recorder-preload)');
    };
  }
}

for (const [name, mod] of [['net', net], ['tls', tls]]) {
  for (const fn of name === 'net' ? ['connect', 'createConnection'] : ['connect']) {
    const original = mod[fn];
    mod[fn] = function recordedConnect(...args) {
      const a = args[0];
      record(`${name}.${fn}`, typeof a === 'object' && a !== null ? describeTarget(a) : `${a ?? ''}:${args[1] ?? ''}`);
      return original.apply(this, args);
    };
  }
}

globalThis.WebSocket = class RecordedWebSocket {
  constructor(url) {
    record('WebSocket', describeTarget(url));
    throw new Error('network disabled by test (network-recorder-preload)');
  }
};

syncBuiltinESMExports();
// Proof for the test that the recorder was loaded at all.
record('preload', 'loaded');
