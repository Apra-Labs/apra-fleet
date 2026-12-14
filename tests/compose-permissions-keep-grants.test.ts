/**
 * compose_permissions keeps a member's grants:
 *  - a proactive compose under the same role unions the existing allow list
 *    (hand grants and rules from before the ledger survive a heal/recompose);
 *  - `reset: true` or a role/tag change replaces it, naming each removed rule;
 *  - a grant without project_folder lands in the member's default ledger and
 *    is restored by a later compose after the config file is lost;
 *  - dry_run reports the member's real allow list (current_allow);
 *  - stacks are detected one folder down, and can be declared (input,
 *    ledger, .fleet/stacks.json), with a loud failure for a missing tool.
 *
 * Driven through a mocked strategy whose execCommand simulates the member's
 * filesystem, so it runs on every host OS.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupAndResetRegistry, restoreRegistry, makeConfigAwareExec, makeTestAgent, FLEET_DIR } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { composePermissions } from '../src/tools/compose-permissions.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import type { SSHExecResult } from '../src/types.js';

const mockExecCommand = vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    transferFiles: async (paths: string[]) => ({ success: paths, failed: [] }),
    writeSecretFile: async (name: string) => `/home/testuser/${name}`,
    removeSecretFile: async () => undefined,
  }),
}));

const WORK = '/home/testuser/project';
const SETTINGS = `${WORK}/.claude/settings.local.json`;
const HAND = ['Bash(npm:*)', 'Bash(npx:*)', 'Bash(node:*)'];

interface MemberFs {
  /** Files at depth 2 under the work folder, e.g. 'backend/package.json'. */
  subfolderFiles?: string[];
  /** Content of <work>/.fleet/stacks.json (absent when undefined). */
  stacksFile?: string;
  /** Programs on the member's PATH. */
  tools?: string[];
}

let base: ReturnType<typeof makeConfigAwareExec>;

function installMember(member: MemberFs = {}): void {
  base = makeConfigAwareExec('');
  mockExecCommand.mockImplementation(async (cmd: string) => {
    if (cmd.includes('find . -mindepth 2 -maxdepth 2 -type f')) {
      return { stdout: (member.subfolderFiles ?? []).map(f => `./${f}`).join('\n'), stderr: '', code: 0 };
    }
    if (cmd.includes('-Directory -ErrorAction SilentlyContinue | ForEach-Object')) {
      return { stdout: (member.subfolderFiles ?? []).join('\r\n'), stderr: '', code: 0 };
    }
    if (cmd.includes('FLEET_STACKS_FILE')) {
      return { stdout: member.stacksFile === undefined ? '' : `FLEET_STACKS_FILE\n${member.stacksFile}`, stderr: '', code: 0 };
    }
    const probe = /command -v (\S+)/g;
    if (cmd.includes('command -v ')) {
      const hit = [...cmd.matchAll(probe)].map(m => m[1]).find(t => (member.tools ?? []).includes(t!));
      return { stdout: hit ? `/usr/bin/${hit}` : '', stderr: '', code: 0 };
    }
    if (cmd.startsWith('Get-Command -Name ')) {
      const hit = [...cmd.matchAll(/'([^']+)'/g)].map(m => m[1]).find(t => (member.tools ?? []).includes(t!));
      return { stdout: hit ?? '', stderr: '', code: 0 };
    }
    return base(cmd);
  });
}

async function seedSettings(allow: string[], file = SETTINGS): Promise<void> {
  await base(`cat > "${file}" << 'FLEET_PERMS_EOF'\n${JSON.stringify({ permissions: { allow } })}\nFLEET_PERMS_EOF`);
}

async function allowOnMember(file = SETTINGS): Promise<string[]> {
  const out = await base(`cat "${file}" 2>/dev/null`);
  return out.stdout ? JSON.parse(out.stdout).permissions.allow : [];
}

/** A doer-shaped allow list as an older release wrote it (base-dev core). */
const OLD_DOER_ALLOW = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash(git:*)', 'Bash(rm:*)', 'Bash(curl:*)'];

const scratch: string[] = [];
function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(d);
  return d;
}

beforeEach(() => {
  backupAndResetRegistry();
  mockExecCommand.mockReset();
  // Never touch a real ~/.claude.json (see compose-permissions-persist.test.ts).
  vi.spyOn(ClaudeProvider.prototype, 'ensureWorkspaceTrusted').mockResolvedValue({ seeded: false, detail: 'stubbed' });
});

afterEach(() => {
  restoreRegistry();
  vi.restoreAllMocks();
  for (const d of scratch.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function member(name: string, extra: Record<string, unknown> = {}) {
  const m = makeTestAgent({ friendlyName: name, llmProvider: 'claude', os: 'linux', ...extra });
  addAgent(m);
  return m;
}

describe('compose_permissions keeps existing grants', () => {
  it('a proactive compose under the same role keeps hand grants outside the composed policy (heal/recompose replay)', async () => {
    installMember();
    const m = member('keep-hand');
    await composePermissions({ member_id: m.id, role: 'doer' });
    await seedSettings([...(await allowOnMember()), ...HAND]);

    // The heal's first-heal recompose: same role, the sprint's ledger folder.
    const ledgerDir = tmpDir('fleet-keep-ledger-');
    const out = await composePermissions({ member_id: m.id, role: 'doer', project_folder: ledgerDir });

    const allow = await allowOnMember();
    for (const r of HAND) expect(allow).toContain(r);
    expect(out).toContain('Kept 3 existing rules outside the composed policy: Bash(npm:*), Bash(npx:*), Bash(node:*)');
  });

  it('upgrade: a member configured by an older release keeps every rule, including its project_folder ledger grants', async () => {
    installMember();
    const m = member('keep-upgrade');
    // Older-release state: settings.local.json with hand grants, a ledger with
    // only stacks + granted (no composed_as, no declared_stacks).
    await seedSettings([...OLD_DOER_ALLOW, ...HAND, 'Bash(docker:*)']);
    const ledgerDir = tmpDir('fleet-keep-old-ledger-');
    fs.writeFileSync(path.join(ledgerDir, 'permissions.json'), JSON.stringify({
      stacks: [],
      granted: [{ permission: 'Bash(docker:*)', reason: 'mid-sprint', date: '2026-11-30' }],
    }, null, 2));

    // Both upgrade paths: a sprint compose (project_folder) and a
    // register/update compose (no project_folder).
    await composePermissions({ member_id: m.id, role: 'doer', project_folder: ledgerDir });
    await composePermissions({ member_id: m.id, role: 'doer' });

    const allow = await allowOnMember();
    for (const r of [...OLD_DOER_ALLOW, ...HAND, 'Bash(docker:*)']) expect(allow).toContain(r);
    const ledger = JSON.parse(fs.readFileSync(path.join(ledgerDir, 'permissions.json'), 'utf-8'));
    expect(ledger.granted.map((g: any) => g.permission)).toEqual(['Bash(docker:*)']);
    expect(ledger.composed_as).toEqual({ mode: 'doer', tags: [] });
  });

  it('reset:true replaces the allow list and names each removed rule', async () => {
    installMember();
    const m = member('keep-reset');
    await composePermissions({ member_id: m.id, role: 'doer' });
    await seedSettings([...(await allowOnMember()), ...HAND]);

    const out = await composePermissions({ member_id: m.id, role: 'doer', reset: true });

    const allow = await allowOnMember();
    for (const r of HAND) expect(allow).not.toContain(r);
    expect(out).toContain('Removed 3 rules (reset requested): Bash(npm:*), Bash(npx:*), Bash(node:*)');
  });

  it('a role change (doer -> reviewer) drops doer rules and names them, but keeps a grant made without project_folder', async () => {
    installMember();
    const m = member('keep-role-change');
    await composePermissions({ member_id: m.id, role: 'doer' });
    await composePermissions({ member_id: m.id, role: 'doer', grant: ['Bash(docker:*)'] });

    const out = await composePermissions({ member_id: m.id, role: 'reviewer' });

    const allow = await allowOnMember();
    expect(allow).not.toContain('Bash(rm:*)');
    expect(allow).not.toContain('Write');
    expect(allow).toContain('Bash(docker:*)');
    expect(out).toMatch(/Removed \d+ rules \(role changed from doer to reviewer\): .*Bash\(rm:\*\)/);
  });

  it('upgrade: a doer-shaped member with no recorded role composed as reviewer is reset, not unioned', async () => {
    installMember();
    const m = member('keep-upgrade-reviewer');
    await seedSettings([...OLD_DOER_ALLOW, ...HAND]);

    const out = await composePermissions({ member_id: m.id, role: 'reviewer' });

    const allow = await allowOnMember();
    expect(allow).not.toContain('Bash(rm:*)');
    expect(allow).not.toContain('Bash(curl:*)');
    expect(out).toContain('role changed from doer to reviewer');
  });

  it('a process-killing rule in the existing list is not kept by the union', async () => {
    installMember();
    const m = member('keep-no-kill');
    await composePermissions({ member_id: m.id, role: 'doer' });
    await seedSettings([...(await allowOnMember()), 'Bash(pkill:*)', 'Bash(npm:*)']);

    await composePermissions({ member_id: m.id, role: 'doer' });

    const allow = await allowOnMember();
    expect(allow).toContain('Bash(npm:*)');
    expect(allow).not.toContain('Bash(pkill:*)');
  });
});

describe('compose_permissions default ledger', () => {
  it('a grant without project_folder lands in the default ledger, and a recompose after the config file is lost restores it', async () => {
    installMember();
    const m = member('ledger-default');
    await composePermissions({ member_id: m.id, role: 'doer' });
    await composePermissions({ member_id: m.id, role: 'doer', grant: ['Bash(docker:*)'], grant_reason: 'operator' });

    const ledgerRoot = path.join(FLEET_DIR, 'permission-ledgers');
    const folders = fs.readdirSync(ledgerRoot).filter(f => f.startsWith('ledger-default-'));
    expect(folders).toHaveLength(1);
    const ledger = JSON.parse(fs.readFileSync(path.join(ledgerRoot, folders[0]!, 'permissions.json'), 'utf-8'));
    expect(ledger.granted.map((g: any) => g.permission)).toContain('Bash(docker:*)');

    // Re-clone / git clean -xdf: the member's config file is gone.
    installMember();
    await composePermissions({ member_id: m.id, role: 'doer' });
    expect(await allowOnMember()).toContain('Bash(docker:*)');
  });
});

describe('compose_permissions dry_run current_allow', () => {
  it('reports the member\'s real allow list, and null when settings.local.json is missing', async () => {
    installMember();
    const m = member('dry-current');
    const missing = JSON.parse(await composePermissions({ member_id: m.id, role: 'doer', dry_run: true }));
    expect(missing).toHaveProperty('current_allow', null);

    await seedSettings(['Read', 'Bash(npm:*)']);
    const present = JSON.parse(await composePermissions({ member_id: m.id, role: 'doer', dry_run: true }));
    expect(present.current_allow).toEqual(['Read', 'Bash(npm:*)']);
    expect(present.allow).not.toContain('Bash(npm:*)');
  });
});

describe('compose_permissions stack detection one folder down', () => {
  it('remote POSIX member: backend/package.json composes npm/npx/node; node_modules and dot-folders are skipped', async () => {
    installMember({ subfolderFiles: ['backend/package.json', 'node_modules/package.json', '.cache/Cargo.toml'] });
    const m = member('stack-posix');
    const out = await composePermissions({ member_id: m.id, role: 'doer' });
    const allow = await allowOnMember();
    for (const r of HAND) expect(allow).toContain(r);
    expect(allow).not.toContain('Bash(cargo:*)');
    expect(out).toContain('Stacks: node (backend/)');
  });

  it('a Makefile or requirements.txt in a subfolder grants no stack', async () => {
    installMember({ subfolderFiles: ['docs/Makefile', 'tools/requirements.txt', 'docs/CMakeLists.txt'] });
    const m = member('stack-subset');
    const out = await composePermissions({ member_id: m.id, role: 'doer' });
    expect(out).toContain('Stacks: none detected');
    expect(await allowOnMember()).not.toContain('Bash(python3:*)');
  });

  it('PowerShell member: a subfolder package.json is detected', async () => {
    installMember({ subfolderFiles: ['frontend/package.json', 'node_modules/package.json'] });
    const m = member('stack-pwsh', { os: 'windows', workFolder: 'C:\\work\\repo', shell: 'powershell5' });
    const dry = JSON.parse(await composePermissions({ member_id: m.id, role: 'doer', dry_run: true }));
    expect(dry.stacks).toEqual(['node']);
    expect(dry.allow).toContain('Bash(npm:*)');
  });

  it('local member: backend/package.json only composes npm/npx/node', async () => {
    installMember();
    const work = tmpDir('fleet-stack-local-');
    fs.mkdirSync(path.join(work, 'backend'));
    fs.writeFileSync(path.join(work, 'backend', 'package.json'), '{}');
    fs.mkdirSync(path.join(work, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(work, 'node_modules', 'x', 'Cargo.toml'), '');
    const m = member('stack-local', { agentType: 'local', workFolder: work, host: undefined });
    const dry = JSON.parse(await composePermissions({ member_id: m.id, role: 'doer', dry_run: true }));
    expect(dry.stacks).toEqual(['node']);
    for (const r of HAND) expect(dry.allow).toContain(r);
  });
});

describe('compose_permissions declared stacks', () => {
  it('stacks:["python"] composes python3 and persists; a later compose without stacks keeps it', async () => {
    installMember({ tools: ['python3'] });
    const m = member('declared-python');
    const out = await composePermissions({ member_id: m.id, role: 'doer', stacks: ['python'] });
    expect(out).toContain('Stacks: python (declared)');
    expect(await allowOnMember()).toContain('Bash(python3:*)');

    await composePermissions({ member_id: m.id, role: 'doer', reset: true });
    expect(await allowOnMember()).toContain('Bash(python3:*)');
    const dry = JSON.parse(await composePermissions({ member_id: m.id, role: 'doer', dry_run: true }));
    expect(dry.stacks).toContain('python');
  });

  it('a declared stack whose tool is absent fails, naming the tool', async () => {
    installMember({ tools: [] });
    const m = member('declared-missing');
    const out = await composePermissions({ member_id: m.id, role: 'doer', stacks: ['python'] });
    expect(out).toContain("[FAIL] declared stack 'python' needs 'python3' or 'python' on member 'declared-missing'; none found.");
    expect(await allowOnMember()).toEqual([]);
  });

  it('an unknown stack name fails and lists the known ones', async () => {
    installMember();
    const m = member('declared-unknown');
    const out = await composePermissions({ member_id: m.id, role: 'doer', stacks: ['cobol'] });
    expect(out).toMatch(/\[FAIL\] unknown stack 'cobol' in the stacks input; known: .*node.*python/);
  });

  it('.fleet/stacks.json declares python', async () => {
    installMember({ stacksFile: '{"stacks":["python"]}', tools: ['python'] });
    const m = member('declared-file');
    await composePermissions({ member_id: m.id, role: 'doer' });
    expect(await allowOnMember()).toContain('Bash(python3:*)');
  });

  it('an unparseable .fleet/stacks.json fails loudly', async () => {
    installMember({ stacksFile: '{"stacks": python}' });
    const m = member('declared-bad-file');
    const out = await composePermissions({ member_id: m.id, role: 'doer' });
    expect(out).toContain(".fleet/stacks.json in '/home/testuser/project' is not valid JSON");
  });
});
