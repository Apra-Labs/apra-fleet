// Creates a throwaway self-signed TLS certificate for 127.0.0.1 in a temp folder, for the tests of
// the listen transport with transport.tls. Nothing is committed to the repo: a key
// file in git looks like a leaked credential to secret scanners, even when it protects nothing.
// Uses the openssl binary (bundled with Git for Windows; standard on macOS and Linux).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function findOpenssl() {
  const candidates = [process.env.OPENSSL || 'openssl'];
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base) candidates.push(path.join(base, 'Git', 'usr', 'bin', 'openssl.exe'));
    }
  }
  for (const c of candidates) {
    const r = spawnSync(c, ['version'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) return c;
  }
  throw new Error('tests need openssl to create a temporary TLS certificate; install it or set OPENSSL to its path');
}

export function createTestCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-test-cert-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const r = spawnSync(findOpenssl(), [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' } });
  if (r.status !== 0) throw new Error(`openssl failed to create the test certificate: ${r.stderr || r.error}`);
  return {
    keyPath,
    certPath,
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
