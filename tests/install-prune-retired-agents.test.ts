import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentInstallRecordPath, pruneRetiredAgentFiles } from '../src/cli/install.js';

// The provider's agents folder is shared with the user's own agents, so a
// retired agent can only be removed if an earlier install recorded writing it.
describe('pruneRetiredAgentFiles', () => {
  let agentsDir: string;
  const llm = 'prune-test';

  const write = (rel: string) => {
    const file = path.join(agentsDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
  };
  const exists = (rel: string) => fs.existsSync(path.join(agentsDir, rel));
  const record = (paths: string[]) => {
    fs.mkdirSync(path.dirname(agentInstallRecordPath(llm)), { recursive: true });
    fs.writeFileSync(agentInstallRecordPath(llm), JSON.stringify(paths));
  };

  beforeEach(() => {
    agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  });

  afterEach(() => {
    fs.rmSync(agentsDir, { recursive: true, force: true });
    fs.rmSync(agentInstallRecordPath(llm), { force: true });
  });

  it('removes files an earlier install wrote that this release no longer ships, and keeps the user\'s', () => {
    for (const rel of ['doer.md', 'old-role.md', '_shared/old-rules.md', 'my-own-agent.md']) write(rel);
    record(['doer.md', 'old-role.md', '_shared/old-rules.md']);

    const removed = pruneRetiredAgentFiles(agentsDir, llm, ['doer.md', '_shared/new-rules.md']);

    expect(removed.sort()).toEqual([
      path.join(agentsDir, '_shared', 'old-rules.md'),
      path.join(agentsDir, 'old-role.md'),
    ].sort());
    expect(exists('doer.md')).toBe(true);
    expect(exists('my-own-agent.md')).toBe(true);
    expect(JSON.parse(fs.readFileSync(agentInstallRecordPath(llm), 'utf-8')))
      .toEqual([path.normalize('_shared/new-rules.md'), 'doer.md'].sort());
  });

  it('removes nothing without a record, and records the shipped set for next time', () => {
    for (const rel of ['doer.md', 'my-own-agent.md']) write(rel);

    expect(pruneRetiredAgentFiles(agentsDir, llm, ['doer.md'])).toEqual([]);
    expect(exists('my-own-agent.md')).toBe(true);
    expect(JSON.parse(fs.readFileSync(agentInstallRecordPath(llm), 'utf-8'))).toEqual(['doer.md']);
  });

  it('ignores a recorded path outside the agents folder', () => {
    const outside = path.join(path.dirname(agentsDir), `outside-${path.basename(agentsDir)}.md`);
    fs.writeFileSync(outside, 'x');
    try {
      record([path.relative(agentsDir, outside), outside]);
      expect(pruneRetiredAgentFiles(agentsDir, llm, [])).toEqual([]);
      expect(fs.existsSync(outside)).toBe(true);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });
});
