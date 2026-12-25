/**
 * Every dispatch writes the same prompt file, so a resumed session must be told
 * that the file changed. A fresh or forked dispatch keeps the plain sentence.
 */
import { describe, it, expect } from 'vitest';
import { getOsCommands } from '../src/os/index.js';
import { getProvider } from '../src/providers/index.js';
import { taskInstruction } from '../src/utils/task-instruction.js';

const PROVIDERS = ['claude', 'agy', 'codex', 'copilot', 'opencode'] as const;
const SHELLS = [
  ['linux', undefined, '/home/u/work'],
  ['macos', undefined, '/Users/u/work'],
  ['windows', 'gitbash', 'C:/work'],
  ['windows', 'powershell5', 'C:\\work'],
  ['windows', undefined, 'C:\\work'],
] as const;
const RESUME_FLAG = { claude: '--resume "sess-1"', agy: '--conversation "sess-1"', codex: ' resume', copilot: '--continue', opencode: '--session "sess-1"' };
const NEW_MESSAGE = 'The file now holds a new message, different from the one you read earlier in this session, so read it again before you answer.';

describe.each(PROVIDERS)('%s', (name) => {
  const provider = getProvider(name);
  describe.each(SHELLS)('on %s (%s)', (os, shell, folder) => {
    const build = (over: Record<string, unknown>) => getOsCommands(os, shell).buildAgentPromptCommand(provider, {
      folder, promptFile: '.fleet-task.md', unattended: false, projectId: 'p1', ...over,
    } as any);
    // agy is given the full path on POSIX shells; everyone else the name in the work folder.
    const where = name === 'agy' && !(os === 'windows' && shell !== 'gitbash')
      ? `${folder}/.fleet-task.md`
      : '.fleet-task.md in the current directory';
    const plain = `"Your task is described in ${where}. Read that file first, then execute the task."`;

    it('a fresh dispatch keeps the plain sentence, byte for byte', () => {
      expect(build({})).toContain(plain);
      if (name === 'claude') expect(build({ sessionId: 'sess-1', resuming: false })).toContain(plain);
    });

    it('a resumed dispatch says the file holds a new message', () => {
      const cmd = build({ sessionId: 'sess-1', resuming: true });
      expect(cmd).toContain(RESUME_FLAG[name]);
      expect(cmd).toContain(`${plain.slice(0, -1)} ${NEW_MESSAGE}"`);
    });

    if (provider.supportsFork?.()) {
      it('a fork keeps the plain sentence', () => {
        const cmd = build({ sessionId: 'sess-1', resuming: true, fork: { sourceSessionId: 'src-1', newSessionId: 'new-1' } });
        expect(cmd).toContain(plain);
      });
    }
  });
});

it('the sentence needs no shell quoting', () => {
  expect(taskInstruction('.fleet-task.md', true)).toMatch(/^[A-Za-z0-9 .,-]+$/);
});
