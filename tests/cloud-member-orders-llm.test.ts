/** An ordered member with an LLM: the real registration and permissions, with a made-up program in place of the LLM. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRig, type Rig } from './helpers/member-orders-rig.js';

let rig: Rig;
let calls: string;
const env = { ...process.env };
beforeEach(async () => {
  rig = await createRig();
  // Every command of a member looks here first, whatever its PATH is (on Windows: in Git Bash).
  const home = path.join(rig.root, 'home');
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  calls = path.join(rig.root, 'calls.txt');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$*" >> '${calls.replace(/\\/g, '/')}'\necho "2.9.9 (Claude Code)"\n`, { mode: 0o755 });
  const name = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH')!;
  // Nor is a real one found by a program that this process starts itself.
  const rest = (process.env[name] ?? '').split(path.delimiter).filter((d) => d && !['claude', 'claude.exe', 'claude.cmd', 'claude.ps1'].some((f) => fs.existsSync(path.join(d, f))));
  process.env[name] = [bin, ...rest].join(path.delimiter);
});
afterEach(async () => { for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]; Object.assign(process.env, env); await rig.close(); });

const settings = { llmProvider: 'claude', unattended: 'auto', tags: ['doer'], ...(process.platform === 'win32' ? { shell: 'gitbash' } : {}) };
const permissions = () => path.join(rig.main, 'shop-builder', '.claude', 'settings.local.json');

it('is registered with its permissions, never "dangerous"; one that stopped after the registration gets them', async () => {
  const o = rig.give('addMember', { settings });
  await rig.list(rig.start());
  expect(rig.last(o)).toMatchObject({ state: 'applied', madeByOrder: true });
  expect(rig.member()).toMatchObject({ llmProvider: 'claude', unattended: 'auto' });
  expect(fs.readFileSync(calls, 'utf-8')).toContain('--version');
  expect(fs.existsSync(permissions())).toBe(true);
  fs.rmSync(permissions());
  const p = rig.give('addMember', { settings, orderNo: 2 });
  await rig.list(rig.start());
  expect(rig.last(p)).toMatchObject({ state: 'applied', madeByOrder: true });
  expect(fs.existsSync(permissions())).toBe(true);
}, 120_000);
