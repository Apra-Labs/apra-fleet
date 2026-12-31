/** A git server on this computer: made-up repositories over http, with or without a sign-in. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A bare repository with these files. */
export function bareRepo(dir: string, files: Record<string, string>): string {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-'));
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'config', 'core.autocrlf', 'false');
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
    fs.writeFileSync(path.join(work, f), text);
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'first');
  git(work, 'clone', '-q', '--bare', work, dir);
  git(dir, 'update-server-info');
  return dir;
}

export interface GitHttp { url: string; host: string; /** Every Authorization header that came. */ auth: string[]; /** Every other header value that came, by name. */ headers: http.IncomingHttpHeaders[]; hold: Promise<void> | null; close(): Promise<void> }

/** Serves `root` as it is. `basic`: user:password that it asks for. `moved`: every request is sent elsewhere. */
export async function gitHttp(root: string, o: { basic?: string; moved?: string; status?: number } = {}): Promise<GitHttp> {
  const g: GitHttp = { url: '', host: '', auth: [], headers: [], hold: null, close: async () => {} };
  const server = http.createServer((req, res) => void (async () => {
    g.headers.push(req.headers);
    if (req.headers.authorization) g.auth.push(req.headers.authorization);
    if (o.status) { res.writeHead(o.status).end(); return; }
    if (o.moved) { res.writeHead(301, { Location: `${o.moved}${req.url}` }).end(); return; }
    if (o.basic && req.headers.authorization !== `Basic ${Buffer.from(o.basic).toString('base64')}`) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="t"' }).end(); return; }
    if (g.hold && req.url!.includes('/objects/')) await g.hold;
    const file = path.join(root, decodeURIComponent(new URL(req.url!, 'http://x').pathname));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end(fs.readFileSync(file));
  })());
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok); });
  g.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  g.url = `http://${g.host}`;
  g.close = () => new Promise((ok) => { server.closeAllConnections(); server.close(() => ok()); });
  return g;
}

/** The real credential helper as a program: what `apra-fleet git-credential --from-server` runs. */
export async function helperProgram(dir: string): Promise<string[]> {
  const out = path.join(dir, 'helper with space.mjs');
  await build({
    stdin: { contents: "import { askServerForSignIn } from './src/cli/git-credential-ask.ts'; await askServerForSignIn(process.argv[4]);", resolveDir: path.join(__dirname, '..', '..'), loader: 'ts' },
    bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'silent',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  return [process.execPath, out];
}
