/** Resolving the Node and bd an auto-started supervisor is registered with (real files, real node). */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { missingSupervisorTools, nodeVersionSatisfies, resolveSupervisorNode, resolveSupervisorToolchain } from '../src/services/service-manager/supervisor-toolchain.js';

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'toolchain-'))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const bdName = process.platform === 'win32' ? 'bd.cmd' : 'bd';
/** A folder with nothing but node: the real one can also hold a bd (npm's global folder). */
const nodeOnly = () => {
  const d = path.join(dir, 'node-only'); fs.mkdirSync(d);
  const node = path.join(d, path.basename(process.execPath));
  if (process.platform === 'win32') { try { fs.linkSync(process.execPath, node); } catch { fs.copyFileSync(process.execPath, node); } } else fs.symlinkSync(process.execPath, node);
  return d;
};
const addBd = (d: string) => { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, bdName), '', { mode: 0o755 }); return path.join(d, bdName); };
const sh = process.platform === 'win32' ? it.skip : it;   // these need sh scripts as node
const fakeNode = (file: string, version: string, execPath: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\necho "${version}"\necho "${execPath}"\n`, { mode: 0o755 });
};

describe('resolveSupervisorToolchain', () => {
  it('gives the real absolute node and bd; bd is also found in the installer folder', () => {
    const bd = addBd(path.join(dir, 'a'));
    const nodeDir = nodeOnly();
    const t = resolveSupervisorToolchain({ envPath: [nodeDir, path.join(dir, 'a')].join(path.delimiter) });
    expect(t.nodePath.toLowerCase()).toBe(fs.realpathSync.native(path.join(nodeDir, path.basename(process.execPath))).toLowerCase());
    expect(t.bdPath.toLowerCase()).toBe(bd.toLowerCase());
    expect(resolveSupervisorToolchain({ envPath: nodeDir, binDir: path.join(dir, 'a') }).bdPath.toLowerCase()).toBe(bd.toLowerCase());
  });

  it('no node, or no bd: an error that says what to do', () => {
    addBd(dir);
    expect(() => resolveSupervisorToolchain({ envPath: dir })).toThrow(/Node\.js was not found on PATH.*Install Node\.js 22\.16\.0\+/);
    const empty = path.join(dir, 'empty'); fs.mkdirSync(empty);
    expect(() => resolveSupervisorToolchain({ envPath: nodeOnly(), binDir: empty })).toThrow(/bd was not found on PATH.*Install it with: .+ install /);
  });

  sh('follows a version manager shim to the node it runs, and refuses one that is too old', () => {
    fakeNode(path.join(dir, 'shims', 'node'), 'v22.16.0', process.execPath);
    expect(resolveSupervisorNode({ envPath: path.join(dir, 'shims') })).toBe(fs.realpathSync(process.execPath));
    fakeNode(path.join(dir, 'old', 'node'), 'v22.15.1', process.execPath);
    expect(() => resolveSupervisorNode({ envPath: path.join(dir, 'old') })).toThrow(/v22\.15\.1, too old/);
  });

  sh('uses the stable Homebrew path, not the versioned Cellar one', () => {
    const cellar = path.join(dir, 'Cellar', 'node@22', '22.19.0', 'bin', 'node');
    fakeNode(cellar, 'v22.19.0', cellar);
    expect(resolveSupervisorNode({ envPath: path.dirname(cellar) })).toBe(cellar);
    fs.mkdirSync(path.join(dir, 'opt'));
    fs.symlinkSync(path.join(dir, 'Cellar', 'node@22', '22.19.0'), path.join(dir, 'opt', 'node@22'));
    expect(resolveSupervisorNode({ envPath: path.dirname(cellar) })).toBe(path.join(dir, 'opt', 'node@22', 'bin', 'node'));
  });

  it('version bound and missing tools', () => {
    expect(['v22.16.0', '24.0.0', 'v22.15.9', 'junk'].map(nodeVersionSatisfies)).toEqual([true, true, false, false]);
    expect(missingSupervisorTools({ nodePath: process.execPath, bdPath: path.join(dir, 'gone') })).toEqual([path.join(dir, 'gone')]);
    expect(missingSupervisorTools({})).toEqual([]);
  });
});
