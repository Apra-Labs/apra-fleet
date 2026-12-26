import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The paths are fixed when the modules load, so the home folder has to be set before that.
const home = vi.hoisted(() => {
  const dir = `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/pr-names-${process.pid}-${Date.now()}`;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.APRA_FLEET_DATA_DIR = `${dir}/.apra-fleet/data`;
  return dir;
});

import { WORKFLOWS_DIR } from '../src/cli/config.js';
import { agentInstallRecordPath, loadAgentAssets, pruneRetiredAgentFiles } from '../src/cli/install.js';
import { installedAgentRelPath } from '../src/cli/agent-transform.js';
import { isRetiredPrAgent } from '../src/cli/retired-pr-reviewer.js';
import { cleanupWorkflows, removeShippedAgentFiles } from '../src/cli/uninstall.js';
import { BUILTIN_WORKFLOW_NAMES, extractWorkflowSubsystemAssets } from '../src/cli/workflow-assets.js';
import { checkRoleAgentMemberTools, loadCanonicalAgentSet } from '../src/services/agent-provisioner.js';
import { makeTestLocalAgent } from './test-helpers.js';

const OLD = ['pr-reviewer', 'pr-checker', 'pr-file-grouper', 'pr-merge-checker', 'pr-part-reviewer'];
const agents = path.join(home, '.claude', 'agents');
const oldWorkflow = path.join(WORKFLOWS_DIR, 'pr-reviewer');
const shipped = (file: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'retired-pr-reviewer', file), 'utf-8').replace(/\r\n/g, '\n');
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const own = (name: string) => `---\nname: ${name}\ndescription: my own\ntools: [Read]\n---\nMine.\n`;
const names = () => loadAgentAssets().map(a => installedAgentRelPath('claude', a.relPath));
const record = (files: string[]) => write(agentInstallRecordPath('claude'), JSON.stringify(files));
const listBuiltin = (builtin: string[]) => write(path.join(WORKFLOWS_DIR, '.installed.json'), JSON.stringify({ version: 'x', builtin }));
const installWorkflows = () => extractWorkflowSubsystemAssets({
  manifest: { workflowRuntime: {}, agentSchemas: {}, builtinWorkflows: Object.fromEntries(BUILTIN_WORKFLOW_NAMES.map(n => [`${n}/main.mjs`, n])) },
  extractAssetBuffer: key => Buffer.from(key), version: 'x', warn: () => {},
});

beforeEach(() => {
  expect(WORKFLOWS_DIR.startsWith(path.resolve(home)), 'never the real home folder').toBe(true);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  fs.mkdirSync(agents, { recursive: true });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });

describe('a user\'s own files with the names that the reviewer had before', () => {
  it('no file is shipped under an old name, for any provider', () => {
    for (const provider of ['claude', 'opencode', 'agy', 'codex'] as const) {
      const files = loadCanonicalAgentSet(provider).map(f => f.relPath.replace(/\\/g, '/'));
      expect(files.filter(isRetiredPrAgent)).toEqual([]);
      expect(files.filter(f => /^apra-pr-/.test(f))).toHaveLength(OLD.length);
    }
    expect(BUILTIN_WORKFLOW_NAMES).not.toContain('pr-reviewer');
  });

  it.each([['with', true], ['without', false]])('agents survive install, member check and uninstall, %s a record that lists them', async (_label, recorded) => {
    for (const n of OLD) write(path.join(agents, `${n}.md`), own(n));
    if (recorded) record(OLD.map(n => `${n}.md`));

    expect(pruneRetiredAgentFiles(agents, 'claude', names())).toEqual([]);
    expect(await checkRoleAgentMemberTools(makeTestLocalAgent({ llmProvider: 'claude' }), home)).toEqual({ ok: true });
    removeShippedAgentFiles(agents, 'claude', false);

    for (const n of OLD) expect(fs.readFileSync(path.join(agents, `${n}.md`), 'utf-8')).toBe(own(n));
  });

  it.each([['with', true], ['without', false]])('our old agent file goes, but not one that the user changed, %s a record', (_label, recorded) => {
    const file = path.join(agents, 'pr-file-grouper.md');
    const text = shipped('pr-file-grouper.md');
    if (recorded) record(['pr-file-grouper.md']);
    for (const same of [text, text.replace(/\n/g, '\r\n')]) {
      write(file, same);
      expect(pruneRetiredAgentFiles(agents, 'claude', names())).toEqual([file]);
      expect(fs.existsSync(file)).toBe(false);
    }
    write(file, `${text}My own line.\n`);
    if (recorded) record(['pr-file-grouper.md']);
    expect(pruneRetiredAgentFiles(agents, 'claude', names())).toEqual([]);
    expect(removeShippedAgentFiles(agents, 'claude', false)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it.each([[['fleet-sprint', 'hello-world']], [['fleet-sprint', 'hello-world', 'pr-reviewer']]])('a workflow survives install and uninstall when %j are listed', (builtin) => {
    listBuiltin(builtin);
    write(path.join(oldWorkflow, 'main.mjs'), 'mine');
    write(path.join(oldWorkflow, 'notes.txt'), 'notes');
    installWorkflows();
    expect(cleanupWorkflows(false).keptUserWorkflows).toEqual(['pr-reviewer']);
    expect(fs.readFileSync(path.join(oldWorkflow, 'main.mjs'), 'utf-8')).toBe('mine');
    expect(fs.readFileSync(path.join(oldWorkflow, 'notes.txt'), 'utf-8')).toBe('notes');
  });

  it('a link to another folder is left alone, and so is what it points to', () => {
    const target = path.join(home, 'checkout');
    for (const f of ['main.mjs', 'workflow.json']) write(path.join(target, f), shipped(f));
    listBuiltin([...BUILTIN_WORKFLOW_NAMES, 'pr-reviewer']);
    fs.symlinkSync(target, oldWorkflow, 'junction');
    installWorkflows();
    listBuiltin([...BUILTIN_WORKFLOW_NAMES, 'pr-reviewer']);
    cleanupWorkflows(false);
    expect(fs.readdirSync(target).sort()).toEqual(['main.mjs', 'workflow.json']);
  });

  it('our old workflow goes at install and at uninstall, but what the user added to it stays', () => {
    const put = () => { listBuiltin([...BUILTIN_WORKFLOW_NAMES, 'pr-reviewer']); for (const f of ['main.mjs', 'workflow.json']) write(path.join(oldWorkflow, f), shipped(f)); };
    put();
    expect(cleanupWorkflows(true).keptUserWorkflows).toEqual([]);
    expect(fs.existsSync(path.join(oldWorkflow, 'main.mjs')), 'a dry run removes nothing').toBe(true);
    installWorkflows();
    expect(fs.existsSync(oldWorkflow)).toBe(false);
    expect(fs.readdirSync(WORKFLOWS_DIR).sort()).toEqual(['.installed.json', ...BUILTIN_WORKFLOW_NAMES].sort());

    put();
    write(path.join(oldWorkflow, 'notes.txt'), 'notes');
    expect(cleanupWorkflows(true).keptUserWorkflows).toEqual(['pr-reviewer']);
    cleanupWorkflows(false);
    expect(fs.readdirSync(oldWorkflow)).toEqual(['notes.txt']);
  });
});
