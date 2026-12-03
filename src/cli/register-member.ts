/**
 * `apra-fleet register-member` (stabilization Issue 26): a shell-drivable
 * wrapper around the same registration logic the `register_member` MCP tool
 * uses. The integ-test-playbook Part 2 "Test scenario" needs to register a
 * member, but the integ-test-runner agent role only has [Read, Bash, Grep,
 * Glob] tools and cannot call MCP tools -- so Part 2 could never complete.
 *
 * This does NOT fork the registration logic. It parses CLI flags into the raw
 * shape accepted by `registerMemberSchema`, runs them through that schema
 * (exactly as the MCP framework validates tool input before dispatch -- same
 * defaults, same validation), then calls the shared `registerMember(params)`
 * function in src/tools/register-member.ts. Both entry points converge on that
 * one function.
 */
import { registerMemberSchema, registerMember } from '../tools/register-member.js';
import { ZodError } from 'zod';

const USAGE = `apra-fleet register-member -- add a machine to the fleet from the shell

Usage:
  apra-fleet register-member --name <name> --path <work-folder> [options]

Required:
  --name <name>            Friendly name (letters, numbers, dots, dashes, underscores)
  --path <folder>          Working directory on the target machine

Common:
  --type <local|remote>    Member type (default: remote)
  --llm <provider>         LLM provider: claude|codex|copilot|agy|opencode|none (default: claude)
  --id <uuid>              Register under this member id (idempotent: the same id again
                           updates that entry; a folder owned by another id fails with
                           E-FOLDER-TAKEN). This is the member self-registration
                           form: permissions are NOT composed (the orchestrator
                           composes them), so run compose_permissions yourself
                           when using --id by hand.
  --category <label>       Optional group label (e.g. "doers")
  --tags <a,b,c>           Comma-separated free-form tags (max 10)
  --unattended <mode>      Permission mode: false|auto|dangerous

Remote members:
  --host <host>            IP or hostname (required for remote)
  --port <n>               SSH port (default: 22)
  --username <user>        SSH username (required for remote)
  --auth <password|key>    Authentication method (required for remote)
  --password <pw>          SSH password (supports {{secret.NAME}} tokens)
  --key-path <path>        Path to SSH private key

Git access:
  --git-access <level>     read|push|admin|issues|full
  --git-repos <a,b>        Comma-separated repos (e.g. "Apra-Labs/ApraPipes")
  --vcs-provider <p>       github|bitbucket|azure-devops|none. Omit to auto-detect
                           from the member's git "origin" remote; "none" declares
                           the member deliberately has no VCS provider.

Models:
  --model-cheap <id>       Curated cheap model
  --model-standard <id>    Curated standard model
  --model-premium <id>     Curated premium model
  --model-tier <k=v>       Per-member tier (k = cheap|standard|premium); repeatable

  --help, -h               Show this help`;

// Flags that take a value (everything else is treated as an error).
const VALUE_FLAGS = new Set([
  '--name', '--path', '--id', '--type', '--llm', '--category', '--tags', '--unattended',
  '--host', '--port', '--username', '--auth', '--password', '--key-path',
  '--git-access', '--git-repos', '--vcs-provider',
  '--model-cheap', '--model-standard', '--model-premium', '--model-tier',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ParsedFlags {
  values: Record<string, string>;
  modelTier: string[]; // repeatable --model-tier entries
}

function parseFlags(args: string[]): ParsedFlags {
  const values: Record<string, string> = {};
  const modelTier: string[] = [];
  for (let i = 0; i < args.length; i++) {
    let flag = args[i];
    let inlineValue: string | undefined;
    const eq = flag.indexOf('=');
    if (flag.startsWith('--') && eq !== -1) {
      inlineValue = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new Error(`Unknown or unexpected argument "${args[i]}". Run 'apra-fleet register-member --help'.`);
    }
    const value = inlineValue !== undefined ? inlineValue : args[++i];
    if (value === undefined) {
      throw new Error(`Flag "${flag}" requires a value.`);
    }
    if (flag === '--model-tier') {
      modelTier.push(value);
    } else {
      values[flag] = value;
    }
  }
  return { values, modelTier };
}

/** Build the raw (pre-schema) object registerMemberSchema expects. */
function buildRawInput(parsed: ParsedFlags): Record<string, unknown> {
  const { values, modelTier } = parsed;
  const raw: Record<string, unknown> = {};

  const map: Record<string, string> = {
    '--name': 'friendly_name',
    '--path': 'work_folder',
    '--type': 'member_type',
    '--llm': 'llm_provider',
    '--category': 'category',
    '--unattended': 'unattended',
    '--host': 'host',
    '--username': 'username',
    '--auth': 'auth_type',
    '--password': 'password',
    '--key-path': 'key_path',
    '--git-access': 'git_access',
    '--vcs-provider': 'vcs_provider',
    '--model-cheap': 'model_cheap',
    '--model-standard': 'model_standard',
    '--model-premium': 'model_premium',
  };
  for (const [flag, key] of Object.entries(map)) {
    if (values[flag] !== undefined) raw[key] = values[flag];
  }

  if (values['--port'] !== undefined) {
    const port = Number(values['--port']);
    if (!Number.isFinite(port)) throw new Error(`--port must be a number (got "${values['--port']}").`);
    raw.port = port;
  }
  if (values['--tags'] !== undefined) {
    raw.tags = values['--tags'].split(',').map(s => s.trim()).filter(Boolean);
  }
  if (values['--git-repos'] !== undefined) {
    raw.git_repos = values['--git-repos'].split(',').map(s => s.trim()).filter(Boolean);
  }
  if (modelTier.length > 0) {
    const tiers: Record<string, string> = {};
    for (const entry of modelTier) {
      const eq = entry.indexOf('=');
      if (eq === -1) throw new Error(`--model-tier expects "key=value" (got "${entry}").`);
      const key = entry.slice(0, eq).trim();
      const val = entry.slice(eq + 1).trim();
      if (!['cheap', 'standard', 'premium'].includes(key)) {
        throw new Error(`--model-tier key must be cheap|standard|premium (got "${key}").`);
      }
      tiers[key] = val;
    }
    raw.model_tiers = tiers;
  }

  return raw;
}

export async function runRegisterMember(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return;
  }

  let raw: Record<string, unknown>;
  let memberId: string | undefined;
  try {
    const flags = parseFlags(args);
    raw = buildRawInput(flags);
    memberId = flags.values['--id'];
    if (memberId !== undefined && !UUID_RE.test(memberId)) {
      throw new Error(`--id must be a UUID (got "${memberId}").`);
    }
  } catch (err: any) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  if (raw.friendly_name === undefined || raw.work_folder === undefined) {
    console.error('Error: --name and --path are required.');
    console.error("Run 'apra-fleet register-member --help' for usage.");
    process.exitCode = 1;
    return;
  }

  // Validate + apply schema defaults exactly as the MCP framework does before
  // dispatching to the same handler.
  let parsed;
  try {
    parsed = registerMemberSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      console.error('Error: invalid arguments:');
      for (const issue of err.issues) {
        const where = issue.path.length ? issue.path.join('.') + ': ' : '';
        console.error(`  - ${where}${issue.message}`);
      }
    } else {
      console.error(`Error: ${(err as Error).message}`);
    }
    process.exitCode = 1;
    return;
  }

  // --id marks a member SELF-registration (the orchestrator runs it on the
  // member's own install): permissions were already composed by the
  // orchestrating server, and a member install has no skill profiles to compose
  // from, so compose_permissions is skipped (RegisterMemberOptions.skipCompose).
  const result = await registerMember(
    parsed,
    memberId ? { id: memberId, skipFleetMcp: true, skipCompose: true } : { skipFleetMcp: true },
  );
  // registerMember returns a human-readable string. The success path always
  // contains "registered successfully"; every failure path returns a message
  // stating the member was NOT registered. Mirror that into an exit code.
  const text = typeof result === 'string' ? result : result.text;
  const ok = typeof result === 'string' && /registered successfully/i.test(text);
  if (ok) {
    // Fixed status plus the member name only. registerMember's text is built after the
    // password is resolved, so it is never printed on the success path.
    console.log(`Member "${parsed.friendly_name}" registered successfully.`);
  } else {
    console.error(text);
    process.exitCode = 1;
  }
}
