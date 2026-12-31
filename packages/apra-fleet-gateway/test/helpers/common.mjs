// Shared test plumbing: free ports, polling, temp dirs, gateway child processes, raw HTTP.
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BIN = path.join(PKG_ROOT, 'bin', 'fleet-gateway.mjs');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

export const listen = (server, host = '127.0.0.1') => new Promise((r) => server.listen(0, host, () => r(server.address().port)));

export async function waitFor(fn, { timeout = 15_000, interval = 50, what = 'condition', isAlive } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    if (isAlive && !isAlive()) throw new Error(`${what}: process exited first`);
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(interval);
  }
}

export const mkTmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
export const rmTmp = (dir) => { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); };

const children = new Set();
process.on('exit', () => { for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } } });

/** Runs the fleet-gateway CLI as a child process; collects its output in child.log. */
export function spawnGateway(args, { env = {}, name = 'gateway', cwd = PKG_ROOT } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  children.add(child);
  child.log = [];
  child.exited = false;
  child.on('exit', () => { child.exited = true; children.delete(child); });
  for (const s of [child.stdout, child.stderr]) {
    s.on('data', (d) => { child.log.push(String(d)); if (process.env.GATEWAY_TEST_VERBOSE) process.stdout.write(`[${name}] ${d}`); });
  }
  child.text = () => child.log.join('');
  child.stop = () => new Promise((r) => { if (child.exited) return r(); child.once('exit', () => r()); child.kill(); });
  return child;
}

/** Runs the CLI to completion: { code, out }. */
export function runCli(args, { env = {}, cwd = PKG_ROOT, timeout = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawnGateway(args, { env, cwd });
    const t = setTimeout(() => child.kill(), timeout);
    child.on('exit', (code) => { clearTimeout(t); resolve({ code, out: child.text() }); });
  });
}

export function writeConfig(dir, config, name = 'gateway.json') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
}

/** HTTP request with the path sent exactly as given (fetch would normalise dot segments). */
export function rawRequest(port, rawPath, { method = 'GET', headers = {}, body, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
