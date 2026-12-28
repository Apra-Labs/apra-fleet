import { describe, it, expect } from 'vitest';
import { parse } from 'smol-toml';
import {
  transformAgentForCodex,
  installedAgentRelPath,
  ConditionalMarkerError,
} from '../src/cli/agent-transform.js';
import { loadAgentAssets } from '../src/cli/install.js';

const DOER_SOURCE = `---
name: doer
description: Executes plan tasks in order, commits after each.
tools: [Read, Edit, Write, Bash, Grep, Glob, Agent, ToolSearch]
---

# Plan Execution
Use "quotes", a backslash \\ and ''' or """ freely.
<!-- if-tool: ToolSearch -->
Load deferred tools with ToolSearch.
<!-- else-tool: ToolSearch -->
Every tool is already loaded.
<!-- end-tool: ToolSearch -->
<!-- if-tool: Bash -->
Run the tests with Bash.
<!-- end-tool: Bash -->
`;

describe('transformAgentForCodex', () => {
  it('turns a role into a Codex custom-agent TOML file', () => {
    const doc = parse(transformAgentForCodex(DOER_SOURCE, 'doer.md')) as Record<string, string>;
    expect(Object.keys(doc).sort()).toEqual(['description', 'developer_instructions', 'name']);
    expect(doc.name).toBe('doer');
    expect(doc.description).toBe('Executes plan tasks in order, commits after each.');
    expect(doc.developer_instructions.startsWith('# Plan Execution\n')).toBe(true);
    // The body survives TOML quoting byte for byte.
    expect(doc.developer_instructions).toContain(`Use "quotes", a backslash \\ and ''' or """ freely.`);
  });

  it('resolves tool conditionals for what a Codex agent can do', () => {
    const body = (parse(transformAgentForCodex(DOER_SOURCE, 'doer.md')) as Record<string, string>)
      .developer_instructions;
    expect(body).toContain('Every tool is already loaded.');
    expect(body).not.toContain('ToolSearch');
    expect(body).toContain('Run the tests with Bash.');
    expect(body).not.toContain('<!--');
  });

  it('uses the file name when the frontmatter has no name', () => {
    const doc = parse(transformAgentForCodex('---\ndescription: d\n---\nbody\n', 'planner.md')) as Record<string, string>;
    expect(doc.name).toBe('planner');
  });

  it('leaves support files as they are, apart from resolving markers', () => {
    const shared = 'Shared text.\n<!-- if-tool: Read -->\nRead it.\n<!-- end-tool: Read -->\n';
    expect(transformAgentForCodex(shared, '_shared/GRAPH-SEMANTICS.md')).toBe('Shared text.\nRead it.\n');
    const schema = '{"type":"object"}\n';
    expect(transformAgentForCodex(schema, 'schemas/doer-output.json')).toBe(schema);
  });

  it('fails loudly on a malformed conditional, like the other providers', () => {
    const broken = '---\nname: x\ndescription: d\n---\n<!-- if-tool: Bash -->\nno end\n';
    expect(() => transformAgentForCodex(broken, 'x.md')).toThrow(ConditionalMarkerError);
  });

  it('converts every shipped role into valid TOML that keeps its whole body', () => {
    const roles = loadAgentAssets().filter(a => !a.relPath.includes('/') && a.relPath.endsWith('.md'));
    expect(roles.length).toBeGreaterThan(0);
    for (const { relPath, content } of roles) {
      const doc = parse(transformAgentForCodex(content, relPath)) as Record<string, string>;
      expect(doc.name, relPath).toBe(relPath.replace(/\.md$/, ''));
      expect(doc.description, relPath).not.toBe('');
      expect(doc.developer_instructions.length, relPath).toBeGreaterThan(200);
      expect(doc.developer_instructions, relPath).not.toMatch(/<!--\s*(if|else|end)-tool:/);
    }
  });
});

describe('installedAgentRelPath', () => {
  it('installs Codex roles as .toml and keeps support file paths', () => {
    expect(installedAgentRelPath('codex', 'doer.md')).toBe('doer.toml');
    expect(installedAgentRelPath('codex', '_shared/GRAPH-SEMANTICS.md')).toBe('_shared/GRAPH-SEMANTICS.md');
    expect(installedAgentRelPath('codex', 'schemas/doer-output.json')).toBe('schemas/doer-output.json');
  });

  it('keeps the source path for every other provider', () => {
    for (const provider of ['claude', 'opencode', 'agy']) {
      expect(installedAgentRelPath(provider, 'doer.md')).toBe('doer.md');
    }
  });
});
