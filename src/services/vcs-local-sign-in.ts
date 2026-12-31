/**
 * Writes the git sign-in file of a member on this computer without a command:
 * the value goes from this process into the file, so it is on no command line
 * at any time. The file is the one gitCredentialHelperWrite() of the member's
 * OS and shell makes, at the same place, so every other step (the digest, the
 * removal, git itself) works with it as with any other sign-in.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '../types.js';
import { checkedSignIn } from '../os/git-sign-in-value.js';
import { GIT_HELPER_NO_PASSWORD, GIT_HELPER_SHA256, gitCredentialHelperStem } from '../os/os-commands.js';
import { getOsCommands } from '../os/index.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { sha256Hex } from '../utils/crypto.js';
import { restrictToOwner } from '../utils/owner-only-fs.js';
import { escapeBatchMetachars, escapeShellArg } from '../utils/shell-escape.js';
import { getStrategy } from './strategy.js';
import { BITBUCKET_TOKEN_USERNAME } from './vcs/bitbucket.js';
import { PROVIDER_HOSTS } from './vcs/constants.js';

export type GitProvider = 'github' | 'bitbucket' | 'azure-devops';

/** The user name that each server takes next to a token. */
export const TOKEN_USERNAMES: Readonly<Record<GitProvider, string>> = { github: 'x-access-token', bitbucket: BITBUCKET_TOKEN_USERNAME, 'azure-devops': 'pat' };
export const isGitProvider = (p: string): p is GitProvider => Object.hasOwn(TOKEN_USERNAMES, p);
export const gitHostOf = (provider: GitProvider): string => PROVIDER_HOSTS[provider];

/** Runs a command without a secret in it on the member. Throws when it failed; the text never quotes an answer. */
export function plainExec(agent: Agent): (cmd: string) => Promise<string> {
  return async (cmd) => {
    const r = await getStrategy(agent).execCommand(cmd, 15_000);
    if (r.code !== 0) throw new Error(r.stderr?.includes(GIT_HELPER_NO_PASSWORD) ? GIT_HELPER_NO_PASSWORD : 'the command failed on the member');
    return r.stdout;
  };
}

/** The home folder as the member's shell names it: Git Bash can have one of its own. */
async function shellHome(agent: Agent): Promise<string> {
  const windows = getAgentOS(agent) === 'windows';
  const out = (await plainExec(agent)(!windows ? 'printf \'%s\\n\' "$HOME"' : getAgentShell(agent) === 'gitbash' ? 'cygpath -w "$HOME"' : 'Write-Output $env:USERPROFILE')).trim();
  if (!path.isAbsolute(out)) throw new Error('the home folder of the member is not known');
  return out;
}

/** Where git finds the sign-in of a member. */
export async function signInFile(agent: Agent, label: string): Promise<string> {
  return path.join(await shellHome(agent), `${gitCredentialHelperStem(label, agent.id)}${getAgentOS(agent) === 'windows' ? '.bat' : ''}`);
}

/**
 * Writes the file and returns true when git gets the value from it. `false`:
 * it is not certain what is there. The caller keeps the record of the sign-in.
 */
export async function writeLocalSignIn(agent: Agent, provider: GitProvider, label: string, token: string): Promise<boolean> {
  if (agent.agentType !== 'local') throw new Error('not a member on this computer');
  const windows = getAgentOS(agent) === 'windows';
  const v = checkedSignIn({ host: gitHostOf(provider), username: TOKEN_USERNAMES[provider], token }, windows);
  const lines = ['protocol=https', `host=${v.host}`, `username=${v.username}`, `password=${v.token}`];
  const text = windows
    ? ['@echo off', 'setlocal DisableDelayedExpansion', ...lines.map((l) => `echo ${escapeBatchMetachars(l)}`), ''].join('\r\n')
    : ['#!/bin/sh', ...lines.map((l) => `printf '%s\\n' ${escapeShellArg(l)}`), ''].join('\n');
  const file = await signInFile(agent, label);
  const tmp = `${file}.tmp`;
  try {
    fs.rmSync(tmp, { force: true });
    // Restricted while it is empty.
    fs.writeFileSync(tmp, '', { flag: 'wx', mode: 0o600 });
    if (restrictToOwner(tmp, 'file') !== null) throw new Error('the git sign-in file could not be restricted to this user');
    fs.writeFileSync(tmp, text);
    if (!windows) fs.chmodSync(tmp, 0o700);
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); break; } catch (err: any) {
        // git can hold the old one for a moment.
        if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  } finally { fs.rmSync(tmp, { force: true }); }
  return holdsSignIn(agent, label, v.token);
}

/** Whether git gets exactly this value from the member's sign-in. */
export async function holdsSignIn(agent: Agent, label: string, token: string): Promise<boolean> {
  const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
  try {
    return (await plainExec(agent)(cmds.gitCredentialHelperDigest(label, agent.id))).includes(GIT_HELPER_SHA256 + sha256Hex(token));
  } catch { return false; }
}
