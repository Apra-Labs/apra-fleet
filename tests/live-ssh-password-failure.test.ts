// An SSH password from a live secret whose helper fails, through the real SSH
// strategy and the real pre-dispatch check. The password comes before the
// connection, so nothing is sent on the network.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
vi.unmock('../src/services/preflight-check.js');
import { clearPreflightCache } from '../src/services/preflight-check.js';
import { credentialDelete, prepareLiveSecret, saveLiveSecret } from '../src/services/credential-store.js';
import { resetLiveTokenCache } from '../src/services/live-secret-cache.js';
import { addAgent } from '../src/services/registry.js';
import { executeCommand } from '../src/tools/execute-command.js';
import { executePrompt } from '../src/tools/execute-prompt.js';
import { provisionAuth } from '../src/tools/provision-auth.js';
import { provisionVcsAuth } from '../src/tools/provision-vcs-auth.js';
import { revokeVcsAuth } from '../src/tools/revoke-vcs-auth.js';
import { backupAndResetRegistry, restoreRegistry, makeTestAgent, resultText } from './test-helpers.js';

const NAME = 'SSHPW_FAILS';
let tmp: string;
let id: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-sshpw-'));
  backupAndResetRegistry();
  clearPreflightCache();
  resetLiveTokenCache();
  const js = path.join(tmp, 'fail.js');
  fs.writeFileSync(js, 'process.exit(3);');
  saveLiveSecret(prepareLiveSecret(NAME, { program: process.execPath, args: [js], env: [] }));
  const member = makeTestAgent({ friendlyName: 'pw', host: '127.0.0.1', port: 1, os: 'linux', authType: 'password', encryptedPassword: undefined, passwordSecret: NAME } as never);
  addAgent(member);
  id = member.id;
});

afterEach(() => {
  credentialDelete(NAME);
  restoreRegistry();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const FAILURE = `No connection to member "pw" was tried, because its password is not available: E-LIVE-SECRET: live secret '${NAME}' failed: exit code 3. Fix the helper of live secret '${NAME}' on the fleet machine, or give the member another password with update_member, then try again.`;

describe('the helper of an SSH password fails', () => {
  it('execute_command and execute_prompt name the live secret and the fix, and keep the reason callers retry on', async () => {
    for (const r of [
      await executeCommand({ member_id: id, command: 'echo hi' } as never),
      await executePrompt({ member_id: id, prompt: 'hi', resume: false } as never),
    ] as { text: string; structuredContent: { reason: string } }[]) {
      // The second try comes within the backoff of the first, so its cause is longer.
      const text = r.text.replace(/the last run at \S+ failed \((.*?)\); not run again until [\d:.TZ-]+Z/, '$1');
      expect(text).toBe(`[FAIL] Pre-dispatch check failed for "pw": ${FAILURE}`);
      expect(r.structuredContent.reason).toBe('preflight_offline');
    }
  });

  it.each([
    ['provision_llm_auth', () => provisionAuth({ member_id: id } as never)],
    ['provision_vcs_auth', () => provisionVcsAuth({ member_id: id, provider: 'github', github_mode: 'pat', token: 'made-up-value' } as never)],
    ['revoke_vcs_auth', () => revokeVcsAuth({ member_id: id, provider: 'github' } as never)],
  ])('%s does not call the member offline', async (_tool, run) => {
    expect(resultText(await run() as never)).toBe(`[FAIL] ${FAILURE}`);
  });
});
