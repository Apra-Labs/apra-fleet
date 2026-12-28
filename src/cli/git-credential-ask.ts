/**
 * `apra-fleet git-credential --from-server get`: the credential helper of the
 * git commands that the fleet server runs for a member order. Hands git's
 * question to the server that started the command, over the pipe it named in
 * the environment, and its answer to git. Without that pipe, or for `store` and
 * `erase`, it says nothing. See src/services/cloud-member-git.ts.
 */
import net from 'node:net';
import { GIT_KEY_ENV, GIT_PIPE_ENV } from '../services/cloud-member-git.js';

export async function askServerForSignIn(verb: string | undefined, env: NodeJS.ProcessEnv = process.env, input: AsyncIterable<unknown> = process.stdin, write: (s: string) => void = (s) => { process.stdout.write(s); }): Promise<void> {
  const pipe = env[GIT_PIPE_ENV];
  const key = env[GIT_KEY_ENV];
  if (verb !== 'get' || !pipe || !key) return;
  let asked = '';
  for await (const d of input) asked += String(d);
  const answer = await new Promise<string>((resolve) => {
    let text = '';
    const socket = net.connect(pipe, () => { socket.write(`${key}\n${asked.trim()}\n\n`); });
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on('data', (d) => { text += d.toString('utf-8'); });
    socket.on('error', () => resolve(''));
    socket.on('close', () => resolve(text));
  });
  if (answer.trim()) write(answer);
}
