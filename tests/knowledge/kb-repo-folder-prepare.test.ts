import { describe, it, expect } from 'vitest';
import { prepareRepoFolderCall } from '../../src/services/tool-registry.js';

describe('prepareRepoFolderCall', () => {
  it('kb tool: returns repo_folder and a handler input without it, original untouched', () => {
    const input = { query: 'x', repo_folder: 'widgets' };
    const { repoFolder, handlerInput } = prepareRepoFolderCall('kb_query', input, false);
    expect(repoFolder).toBe('widgets');
    expect(handlerInput).toEqual({ query: 'x' });
    expect('repo_folder' in handlerInput).toBe(false);
    expect(input).toEqual({ query: 'x', repo_folder: 'widgets' });
  });

  it('code tool: same', () => {
    const input = { repo_folder: 'gadgets' };
    const { repoFolder, handlerInput } = prepareRepoFolderCall('code_status', input, false);
    expect(repoFolder).toBe('gadgets');
    expect(handlerInput).toEqual({});
    expect(input).toEqual({ repo_folder: 'gadgets' });
  });

  it('kb tool without repo_folder: undefined folder, input passed through', () => {
    const input = { query: 'x' };
    const { repoFolder, handlerInput } = prepareRepoFolderCall('kb_query', input, false);
    expect(repoFolder).toBeUndefined();
    expect(handlerInput).toBe(input);
  });

  it('tool outside both families: input untouched, folder undefined', () => {
    const input = { repo_folder: 'widgets', format: 'json' };
    const { repoFolder, handlerInput } = prepareRepoFolderCall('list_members', input, false);
    expect(repoFolder).toBeUndefined();
    expect(handlerInput).toBe(input);
  });

  it('unsupported kb tool with repo_folder throws E-REPO-FOLDER-UNSUPPORTED', () => {
    expect(() => prepareRepoFolderCall('kb_stats', { repo_folder: 'widgets' }, false))
      .toThrow(/E-REPO-FOLDER-UNSUPPORTED/);
  });

  it('member session with repo_folder throws', () => {
    expect(() => prepareRepoFolderCall('kb_query', { repo_folder: 'w' }, true)).toThrow(/E-REPO-FOLDER-UNSUPPORTED.*member session/);
  });

  it('non-string repo_folder throws invalid', () => {
    expect(() => prepareRepoFolderCall('kb_query', { repo_folder: 5 }, false)).toThrow(/E-REPO-FOLDER-INVALID/);
  });
});
