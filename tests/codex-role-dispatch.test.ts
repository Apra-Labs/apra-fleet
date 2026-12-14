import { describe, it, expect } from 'vitest';
import { CodexProvider } from '../src/providers/codex.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import { getOsCommands } from '../src/os/index.js';
import type { PromptOptions } from '../src/providers/provider.js';

const p = new CodexProvider();
const BASE: PromptOptions = { folder: '/work/repo', promptFile: '.fleet-task.md' } as PromptOptions;

describe('Codex role dispatch', () => {
  it('names the installed .toml role file in both places Codex keeps custom agents', () => {
    expect(p.agentDirectories('doer')).toEqual({
      project: '.codex/agents/doer.toml',
      home: '.codex/agents/doer.toml',
    });
  });

  it('tells the session to load the role before the task when an agent is named', () => {
    const cmd = p.buildPromptCommand({ ...BASE, agentName: 'planner' });
    expect(cmd).toMatch(/^cd "\/work\/repo" && codex exec "/);
    const role = cmd.indexOf('You are the planner agent');
    const task = cmd.indexOf('Your task is described in .fleet-task.md');
    expect(role).toBeGreaterThan(-1);
    expect(task).toBeGreaterThan(role);
    expect(cmd).toContain('.codex/agents/planner.toml in the current directory');
    expect(cmd).toContain('agents/planner.toml in your Codex home directory');
    expect(cmd).toContain('developer_instructions');
  });

  it('leaves a plain dispatch unchanged', () => {
    const cmd = p.buildPromptCommand({ ...BASE });
    expect(cmd).not.toContain('You are the');
    expect(cmd).toContain('codex exec "Your task is described in .fleet-task.md');
  });

  it('keeps the inv tag at the very front', () => {
    const cmd = p.buildPromptCommand({ ...BASE, agentName: 'doer', inv: 'abc123' });
    expect(cmd).toContain('codex exec "[abc123] You are the doer agent');
  });

  it('refuses a name that is not a plain role name instead of putting it in a shell argument', () => {
    for (const bad of ['doer"; rm -rf ~; "', '../doer', 'a b', '$(id)', '-x']) {
      expect(() => p.buildPromptCommand({ ...BASE, agentName: bad }), bad).toThrow(/not a plain name/);
    }
  });

  it('adds the role instruction on Windows members too', () => {
    const cmd = getOsCommands('windows').buildAgentPromptCommand(p, { ...BASE, folder: 'C:\\work\\repo', agentName: 'reviewer' });
    expect(cmd).toContain('You are the reviewer agent');
    expect(cmd.indexOf('You are the reviewer agent')).toBeLessThan(cmd.indexOf('Your task is described in'));
  });

  it('does not touch providers that start agents with a flag', () => {
    const claude = new ClaudeProvider();
    expect(claude.roleInstruction).toBeUndefined();
    const cmd = getOsCommands('windows').buildAgentPromptCommand(claude, { ...BASE, folder: 'C:\\work\\repo', agentName: 'reviewer' });
    expect(cmd).not.toContain('You are the reviewer agent');
  });
});
