/**
 * hooks/post-register-member.sh must nudge onboarding only when register_member
 * succeeded. register_member returns failures as plain text, so the hook gates
 * on the positive marker "Member registered successfully".
 *
 * Runs the real script with bash and a PostToolUse JSON payload on stdin.
 * Skipped (reason: no bash on PATH) on a host without bash, e.g. Windows
 * without Git Bash.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const SCRIPT = path.resolve(__dirname, '..', 'hooks', 'post-register-member.sh');
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;

function runHook(toolResponse: string): { stdout: string; status: number | null } {
  const payload = JSON.stringify({
    tool_name: 'mcp__apra-fleet__register_member',
    tool_input: { friendly_name: 'm1' },
    tool_response: [{ type: 'text', text: toolResponse }],
  });
  const r = spawnSync('bash', [SCRIPT], { input: payload, encoding: 'utf8' });
  return { stdout: r.stdout, status: r.status };
}

describe('post-register-member hook', () => {
  it('script file contains only ASCII bytes', () => {
    const bytes = fs.readFileSync(SCRIPT);
    expect(bytes.every(b => b < 0x80)).toBe(true);
  });

  it.skipIf(!hasBash)('is silent when registration was rejected ("Member was NOT registered.")', () => {
    const r = runHook('[ERR] "key_path" is required when auth_type is "key". Member was NOT registered.');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it.skipIf(!hasBash)('is silent on an ERROR: result', () => {
    const r = runHook('ERROR: member not provisioned -- compose_permissions failed');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it.skipIf(!hasBash)('emits the onboarding decision JSON on success', () => {
    const r = runHook(String.fromCodePoint(0x2705) + ' Member registered successfully!\nID: abc');
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.decision).toBe('block');
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput.additionalContext).toContain('Onboarding checklist:');
  });
});
