import net from 'node:net';
import readline from 'node:readline';
import { getSocketPath } from '../services/auth-socket.js';
import { collectSecret, NON_TTY_SET_MESSAGE } from '../utils/collect-secret.js';
import {
  BoundSecretError,
  credentialSetValue,
  persistentRecordOwner,
  credentialList,
  credentialDelete,
  credentialUpdate,
  isLiveSecret,
  LiveRegistrationError,
  prepareLiveSecret,
  saveLiveSecret,
  SecretInUseError,
  type CredentialSetResult,
  type CredentialUpdatePatch,
  type NetworkPolicy,
  type LiveSecretSpec,
} from '../services/credential-store.js';
import { mintLiveSecret } from '../services/live-secret-cache.js';
import { helperScriptAclWarning, helperScriptFiles, LiveSecretError } from '../services/live-secret-runner.js';
import { hasMemberInstallMarker } from './install-guard.js';

const NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

const LIVE_USAGE_INLINE = "  apra-fleet secret --live <name> --inline '<script with {{secret.R}}>'|-";
const LIVE_USAGE_FILE = "  apra-fleet secret --live <name> [--env 'VAR={{secret.R}}']... <script file> [args]";

export async function runSecret(args: string[]): Promise<void> {
  // Title the OOB credential-entry console the server opened on Windows
  // (env name = OOB_WINDOW_TITLE_ENV in services/auth-socket.ts).
  const oobTitle = process.env.APRA_FLEET_OOB_WINDOW_TITLE;
  if (oobTitle && process.platform === 'win32') {
    try { process.title = oobTitle; } catch { /* cosmetic only */ }
  }

  // After `--live <name>` the args belong to the script, or are its inline text.
  const ownArgs = args[0] === '--live' ? args.slice(0, 2) : args;
  if (ownArgs.includes('--help') || ownArgs.includes('-h') || args.length === 0) {
    console.error('Usage:');
    console.error('  apra-fleet secret --set <name> [--expires-at <ISO 8601 time>|none] [--allow|--deny] [--members <list>|*] [-y]');
    console.error('  apra-fleet secret --set <name> --persist:false [-y]');
    console.error(LIVE_USAGE_INLINE);
    console.error(LIVE_USAGE_FILE);
    console.error('  apra-fleet secret --list');
    console.error('  apra-fleet secret --update <name> [--members <list>] [--ttl <seconds>|0] [--allow|--deny]');
    console.error('  apra-fleet secret --delete <name>');
    console.error('  apra-fleet secret --delete --all');
    process.exit(args.length === 0 ? 1 : 0);
  }

  if (args[0] === '--set') {
    await handleSet(args.slice(1));
  } else if (args[0] === '--live') {
    await handleLive(args.slice(1));
  } else if (args[0] === '--list') {
    await handleList();
  } else if (args[0] === '--update') {
    await handleUpdate(args.slice(1));
  } else if (args[0] === '--delete') {
    await handleDelete(args.slice(1));
  } else if (args[0] === '--confirm') {
    refuseRemovedConfirm();
  } else {
    console.error('Usage: apra-fleet secret --set <name> [--persist:false]');
    process.exit(1);
  }
}

/** Text for an inline script that arrived as more than one argument. Fixed: the arguments may hold a value. */
const INLINE_EXTRA_ARGS = 'FAILED: inline-extra-args: --inline takes one script and cannot be combined with a script path. If you did not add more arguments, your shell removed double quotes from the inline script and split it (Windows PowerShell 5.1 does): use single quotes inside the script, a script file, or --inline - with the script on stdin.';

/**
 * Windows shells can change an argument's double quotes and a trailing
 * backslash before a program sees them (Windows PowerShell 5.1 drops or adds
 * quotes), and argv cannot show it. So on Windows an `--inline` script given as
 * an argument may hold neither. Fixed text: the script may hold a value.
 */
export function inlineArgFailure(script: string, platform: NodeJS.Platform): string | null {
  if (platform !== 'win32' || !(script.includes('"') || script.endsWith('\\'))) return null;
  return 'FAILED: inline-quotes: on Windows an --inline script cannot hold a double quote or end with a backslash, because the shell can change them on the way in. Nothing was saved. Use single quotes inside the script, a script file, or --inline - with the script on stdin.';
}

const INLINE_STDIN_EMPTY = 'FAILED: inline-stdin: --inline - reads the script from stdin, and none arrived. Pipe it in or redirect a file. Nothing was saved.';

/** The script given as `--inline -`: stdin without a BOM or its final line break, or null when there is none. */
async function readInlineStdin(): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const script = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
  return script.trim() ? script : null;
}

/**
 * The script form of `--live`, or a usage failure. Options come first; parsing
 * stops at the first argument that is not one, which is the script path, and the
 * rest goes to the script untouched. `--` is optional, because npm's PowerShell
 * shim drops a bare `--`; it is how a script path starting with `-` is passed.
 */
function parseLiveArgs(args: string[]): LiveSecretSpec | { failure: string | null } {
  if (args[0] === '--inline') {
    if (!args[1]) return { failure: null };
    return args.length === 2 ? { inline: args[1] } : { failure: INLINE_EXTRA_ARGS };
  }
  const env: Array<{ env: string; value: string }> = [];
  let i = 0;
  for (; args[i] === '--env'; i += 2) {
    const pair = args[i + 1];
    const eq = pair?.indexOf('=') ?? -1;
    if (eq <= 0) return { failure: null };
    env.push({ env: pair.slice(0, eq), value: pair.slice(eq + 1) });
  }
  if (args[i] === '--') i++;
  else if (args[i]?.startsWith('-')) return { failure: null };
  if (!args[i]) return { failure: null };
  return { program: args[i], args: args.slice(i + 1), env };
}

/**
 * Register a live secret: check the bindings, run the script once in this
 * process, and save it only if that worked. The token is discarded and the
 * script's output is never shown. No failure path echoes the script text.
 */
async function handleLive(args: string[]): Promise<void> {
  // Limit: renewal comes only from the orchestrator, so fleet would not manage
  // a live secret registered on a remote member. The marker is in the data dir this command would write to.
  if (hasMemberInstallMarker()) {
    console.error("FAILED: member-install: this is a remote member's install (data/member-install.json), where a live secret cannot be registered. Register it on the orchestrator, which is the only place fleet renews live secrets. If this machine is your orchestrator, rerun apra-fleet install: a full install clears that marker.");
    process.exit(1);
  }
  const name = args[0];
  const spec = parseLiveArgs(args.slice(1));
  if (!name || name.startsWith('-') || 'failure' in spec) {
    const failure = name && !name.startsWith('-') && 'failure' in spec ? spec.failure : null;
    if (failure) {
      console.error(failure);
    } else {
      console.error('Usage:');
      console.error(LIVE_USAGE_INLINE);
      console.error(LIVE_USAGE_FILE);
    }
    process.exit(1);
  }
  if (!NAME_REGEX.test(name)) {
    console.error(`x Invalid credential name: ${name}`);
    console.error('  Name must match [a-zA-Z0-9_-]{1,64}');
    process.exit(1);
  }
  if ('inline' in spec && spec.inline === '-') {
    const script = await readInlineStdin();
    if (script === null) {
      console.error(INLINE_STDIN_EMPTY);
      process.exit(1);
      return;
    }
    spec.inline = script;
  } else if ('inline' in spec) {
    const failure = inlineArgFailure(spec.inline, process.platform);
    if (failure) {
      console.error(failure);
      process.exit(1);
    }
  }
  try {
    const record = prepareLiveSecret(name, spec);
    // Windows: the helper script's ACL is checked best-effort; say so loudly.
    if (process.platform === 'win32' && record.program) {
      for (const file of helperScriptFiles(record.program, record.args ?? [])) {
        const warning = helperScriptAclWarning(file);
        if (warning) console.error(warning);
      }
    }
    const minted = await mintLiveSecret(record);
    saveLiveSecret(record);
    console.log(`OK: expires ${minted.expiresAt}`);
  } catch (err) {
    if (err instanceof LiveRegistrationError) {
      console.error(`FAILED: ${err.reasonCode}: ${err.message}`);
    } else if (err instanceof LiveSecretError) {
      const exit = err.exitCode === null ? '' : ` exit=${err.exitCode}`;
      console.error(`FAILED: ${err.reasonCode}${exit}`);
    } else {
      console.error('FAILED: unexpected');
    }
    process.exit(1);
  }
}

/** `--confirm` went with the confirm network policy; a stale script gets the reason, not a usage line. */
function refuseRemovedConfirm(): void {
  console.error('x --confirm is not an option: network_policy is allow or deny.');
  console.error('  Choose a policy instead: apra-fleet secret --update <name> --allow, or --deny.');
  process.exit(1);
}

async function handleList(): Promise<void> {
  const credentials = credentialList();

  if (credentials.length === 0) {
    console.log('No secrets stored.');
    return;
  }

  const rows: string[][] = [];
  const headers = ['NAME', 'SCOPE', 'POLICY', 'MEMBERS', 'EXPIRES'];
  rows.push(headers);

  for (const cred of credentials) {
    const membersStr = Array.isArray(cred.allowedMembers) ? cred.allowedMembers.join(',') : cred.allowedMembers;
    let expiresStr = cred.expiresAt ? new Date(cred.expiresAt).toLocaleString() : '—';
    if (cred.expiresAt && Date.now() > new Date(cred.expiresAt).getTime()) expiresStr += ' [expired]';
    const policyStr = cred.migratedFrom ? `${cred.network_policy} (migrated from ${cred.migratedFrom})` : cred.network_policy;
    rows.push([cred.name, cred.kind ?? cred.scope, policyStr, membersStr, expiresStr]);
  }

  // Calculate column widths
  const colWidths = headers.map((_, i) => Math.max(...rows.map(r => r[i].length)));

  // Print header
  console.log(rows[0].map((h, i) => h.padEnd(colWidths[i])).join('  '));
  console.log(colWidths.map(w => '—'.repeat(w)).join('  '));

  // Print rows
  for (let i = 1; i < rows.length; i++) {
    console.log(rows[i].map((cell, j) => cell.padEnd(colWidths[j])).join('  '));
  }
}

async function handleUpdate(args: string[]): Promise<void> {
  if (args.includes('--confirm')) refuseRemovedConfirm();

  const name = args[0];
  if (!name) {
    console.error('Usage: apra-fleet secret --update <name> [--members <list>] [--ttl <seconds>|0] [--allow|--deny]');
    process.exit(1);
  }

  if (!NAME_REGEX.test(name)) {
    console.error(`✗ Invalid credential name: ${name}`);
    console.error('  Name must match [a-zA-Z0-9_-]{1,64}');
    process.exit(1);
  }

  const patch: CredentialUpdatePatch = {};

  // Parse --allow or --deny
  const policyFlags = ['--allow', '--deny'].filter((f) => args.includes(f));
  if (policyFlags.length > 1) {
    console.error(`[FAIL] Conflicting policy flags: ${policyFlags.join(' and ')} - pass only one`);
    process.exit(1);
  }
  if (policyFlags.length === 1) patch.network_policy = policyFlags[0].slice(2) as NetworkPolicy;

  // Parse --members
  const membersIdx = args.indexOf('--members');
  if (membersIdx !== -1 && membersIdx + 1 < args.length) {
    patch.members = args[membersIdx + 1];
  }

  // Parse --ttl
  const ttlIdx = args.indexOf('--ttl');
  if (ttlIdx !== -1 && ttlIdx + 1 < args.length) {
    const ttlRaw = args[ttlIdx + 1];
    const ttlSeconds = /^[0-9]+$/.test(ttlRaw) ? Number(ttlRaw) : NaN;
    if (!Number.isSafeInteger(ttlSeconds)) {
      console.error(`[FAIL] Invalid TTL '${ttlRaw}': must be a whole number of seconds, or 0 to clear the expiry`);
      process.exit(1);
    }
    patch.expiresAt = ttlSeconds === 0 ? null : Date.now() + ttlSeconds * 1000;
  }

  if (Object.keys(patch).length === 0) {
    console.error('[FAIL] No fields to update -- specify at least one of: --allow, --deny, --members, --ttl (0 clears the expiry)');
    process.exit(1);
  }

  if (patch.expiresAt !== undefined && isLiveSecret(name)) {
    console.error(`x --ttl does not apply to live secret ${name}: its expiry comes from its token`);
    process.exit(1);
  }

  let result: ReturnType<typeof credentialUpdate>;
  try {
    result = credentialUpdate(name, patch);
  } catch (err) {
    if (!(err instanceof BoundSecretError)) throw err;
    console.error(`x ${err.message}`);
    process.exit(1);
    return;
  }
  if (!result) {
    console.error(`✗ Credential not found: ${name}`);
    process.exit(1);
  }

  console.log(`✓ Credential updated: ${name}`);
}

async function handleDelete(args: string[]): Promise<void> {
  const deleteAll = args.includes('--all');
  const name = deleteAll ? undefined : args[0];

  if (deleteAll) {
    // Prompt for confirmation
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });

    const answer = await new Promise<string>((resolve) => {
      rl.question('Delete all secrets? Type yes to confirm: ', (ans) => {
        rl.close();
        resolve(ans);
      });
    });

    if (answer !== 'yes') {
      console.log('Cancelled.');
      return;
    }

    // Live secrets first: they hold the bindings that keep the other secrets from being deleted.
    const allCreds = credentialList();
    const liveFirst = [...allCreds.filter((c) => c.kind === 'live'), ...allCreds.filter((c) => c.kind !== 'live')];
    let deletedCount = 0;
    for (const cred of liveFirst) {
      if (credentialDelete(cred.name)) {
        deletedCount++;
      }
    }
    console.log(`✓ Deleted ${deletedCount} credential(s).`);
  } else {
    if (!name) {
      console.error('Usage: apra-fleet secret --delete <name> | apra-fleet secret --delete --all');
      process.exit(1);
    }

    if (!NAME_REGEX.test(name)) {
      console.error(`✗ Invalid credential name: ${name}`);
      console.error('  Name must match [a-zA-Z0-9_-]{1,64}');
      process.exit(1);
    }

    let deleted: boolean;
    try {
      deleted = credentialDelete(name);
    } catch (err) {
      if (!(err instanceof SecretInUseError)) throw err;
      console.error(`x ${err.message}`);
      console.error('  Delete the live secret that uses it first: apra-fleet secret --delete <live secret>');
      process.exit(1);
      return;
    }
    if (!deleted) {
      const { cloudDeviceSyncEnabled } = await import('../services/cloud-secret-store.js');
      if (cloudDeviceSyncEnabled()) {
        // The detach was recorded by credentialDelete; the server binds it to the cloud secret.
        console.log(`No local secret ${name}. Cloud device sync is on: a cloud secret of that name attached to this device is detached here; the cloud copy stays.`);
        return;
      }
      console.error(`✗ Credential not found: ${name}`);
      process.exit(1);
    }

    console.log(`✓ Credential deleted: ${name}`);
  }
}

/**
 * The value of --expires-at: an ISO 8601 time with an explicit zone, in the future,
 * or `none` for no expiry. Returned as the same instant in UTC (toISOString), so
 * the stored expiry does not depend on this host's time zone.
 */
export function parseExpiresAt(raw: string | undefined): string | null | { error: string } {
  if (raw === 'none') return null;
  if (!raw || raw.startsWith('-')) return { error: 'needs a value: an ISO 8601 time with a zone (Z or +hh:mm), or none' };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw) || Number.isNaN(Date.parse(raw))) {
    return { error: 'must be an ISO 8601 time with a zone (Z or +hh:mm), or none' };
  }
  if (Date.parse(raw) <= Date.now()) return { error: 'is not in the future' };
  return new Date(Date.parse(raw)).toISOString();
}

/**
 * The tier `--set` stores in: persistent unless `--persist:false` is typed.
 * `--persist` and `--persist:true` say persistent explicitly. `explicit` is the
 * typed value, unset when no persist flag was typed. Exported for tests.
 */
export function parsePersistFlag(args: string[]): { persist: boolean; explicit?: boolean } | { error: string } {
  const values = new Set<boolean>();
  for (const a of args) {
    if (a === '--persist' || a === '--persist:true') values.add(true);
    else if (a === '--persist:false') values.add(false);
    else if (a.startsWith('--persist:')) return { error: `Unknown option "${a}". Use --persist:true or --persist:false.` };
  }
  if (values.size > 1) return { error: '--persist:true and --persist:false cannot be combined.' };
  if (values.size === 0) return { persist: true };
  const persist = values.has(true);
  return { persist, explicit: persist };
}

function policyNote(name: string, policy: NetworkPolicy): string {
  return policy === 'allow'
    ? `  i Network policy: allow. Use 'apra-fleet secret --update ${name} --deny' to restrict.`
    : `  i Network policy: ${policy}.`;
}

async function handleSet(args: string[]): Promise<void> {
  const name = args[0];
  // Set when the fleet server opened this terminal for a waiting request
  // (SERVER_LAUNCHED_FLAG in services/auth-socket.ts). A refusal then waits for
  // Enter before exiting so the operator can read it; a manual run never pauses.
  // --ask-persist is what an older server passes when it opens the window.
  const askPersist = args.includes('--ask-persist');
  const serverLaunched = args.includes('--launched-by-server') || askPersist;
  const nonInteractive = args.includes('-y');
  const promptIdx = args.indexOf('--prompt');
  const customPrompt = promptIdx !== -1 ? args[promptIdx + 1] : undefined;
  const expiresIdx = args.indexOf('--expires-at');

  if (!name) {
    console.error('Usage: apra-fleet secret --set <name> [--persist:false] [-y]');
    process.exit(1);
  }

  if (!NAME_REGEX.test(name)) {
    console.error(`✗ Invalid credential name: ${name}`);
    console.error('  Name must match [a-zA-Z0-9_-]{1,64}');
    process.exit(1);
  }

  // Validate flags before prompting for user input
  // --ask-persist: an older server passes it when it opens this window, and
  // stores the value in the tier the delivery names (asked below).
  const knownFlagExact = new Set(['--launched-by-server', '--ask-persist', '-y', '--prompt', '--expires-at', '--allow', '--deny', '--members', '--provisioned', '--overwrite']);
  for (const a of args.slice(1)) {
    if (!a.startsWith('-')) continue; // positional value (e.g. value for --prompt)
    if (knownFlagExact.has(a) || a === '--persist' || a.startsWith('--persist:')) continue;
    console.error(`Error: Unknown option "${a}". Run 'apra-fleet secret --help' for usage.`);
    process.exit(1);
  }
  const tier = parsePersistFlag(args.slice(1));
  if ('error' in tier) {
    console.error(`Error: ${tier.error}`);
    process.exit(1);
    return;
  }
  const { explicit: explicitPersist } = tier;
  let persist = tier.persist;
  // Checked before the value is read, so a bad expiry stores nothing.
  let expiresAt: string | null | undefined;
  if (expiresIdx !== -1) {
    const parsed = parseExpiresAt(args[expiresIdx + 1]);
    if (typeof parsed === 'object' && parsed !== null) {
      console.error(`Error: --expires-at ${parsed.error}`);
      process.exit(1);
    }
    if (!persist) {
      console.error('Error: --expires-at cannot be combined with --persist:false: it is stored with the persistent record.');
      process.exit(1);
    }
    expiresAt = parsed;
  }
  // Explicit policy fields, as on --update: each one given replaces the stored one,
  // and anything left out stays as stored.
  const fields: { network_policy?: NetworkPolicy; allowedMembers?: string[] | '*' } = {};
  if (args.includes('--allow') && args.includes('--deny')) {
    console.error('Error: --allow and --deny cannot be combined.');
    process.exit(1);
  }
  if (args.includes('--allow')) fields.network_policy = 'allow';
  if (args.includes('--deny')) fields.network_policy = 'deny';
  const membersIdx = args.indexOf('--members');
  if (membersIdx !== -1) {
    const list = args[membersIdx + 1];
    if (!list || list.startsWith('-')) {
      console.error('Error: --members needs a value: a comma-separated list of member names, or *');
      process.exit(1);
    }
    fields.allowedMembers = list === '*' ? '*' : list.split(',').map((m) => m.trim()).filter(Boolean);
  }
  if ((fields.network_policy !== undefined || fields.allowedMembers !== undefined) && !persist) {
    console.error('Error: --allow, --deny and --members cannot be combined with --persist:false: they are stored with the persistent record.');
    process.exit(1);
  }

  // --provisioned: an orchestrator push (provision_kb_auth). It marks the record
  // as pushed, and never replaces a record of the same name the user stored
  // (or a live secret) unless --overwrite is given. Checked before the value is read.
  const provisioned = args.includes('--provisioned');
  if (args.includes('--overwrite') && !provisioned) {
    console.error('Error: --overwrite only applies with --provisioned.');
    process.exit(1);
  }
  if (provisioned) {
    if (!persist) {
      console.error('Error: --provisioned cannot be combined with --persist:false: it marks the persistent record.');
      process.exit(1);
    }
    if (!args.includes('--overwrite') && persistentRecordOwner(name) === 'user') {
      console.error(`[FAIL] secret ${name} already exists on this machine and was not stored by a provision push; nothing was changed. To replace it, provision again with overwrite_member_secret, or delete it here: apra-fleet secret --delete ${name}`);
      console.log(JSON.stringify({ error: 'member-secret-exists', secret: name }));
      process.exit(1);
    }
  }

  if (!nonInteractive && !process.stdin.isTTY) {
    console.error(NON_TTY_SET_MESSAGE);
    process.exit(1);
    return;
  }

  let secretValue: string;
  if (nonInteractive) {
    secretValue = await new Promise<string>((resolve, reject) => {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { data += chunk; });
      process.stdin.on('end', () => {
        const trimmed = data.trim();
        if (!trimmed) {
          console.error('✗ Empty value on stdin. Aborting.');
          process.exit(1);
        }
        resolve(trimmed);
      });
      process.stdin.on('error', reject);
      process.stdin.resume();
    });
  } else {
    const displayPrompt = customPrompt ?? `Enter value for ${name}`;
    secretValue = await collectSecret(displayPrompt);
  }

  // An older server's window: it keeps the value persistently only if asked to,
  // so ask, as it expects, instead of defaulting to persistent.
  if (askPersist && explicitPersist === undefined) {
    persist = nonInteractive ? false : await askYesNo('  Persist this secret? (y/n): ');
  }

  const sockPath = getSocketPath();
  // Captured before the socket handler below wipes secretValue, so the local
  // store (which runs after that wipe, once we know whether the OOB delivery
  // succeeded) still has a value to store instead of silently persisting an
  // empty string.
  let persistValue = secretValue;
  // Outcomes: 'delivered' (stored: the waiting tool stores the value itself,
  // with its own tier, policy and members); 'no_server' (nothing answered on
  // the socket); 'no_pending' (a live server has no request waiting for this
  // name -- the value is still stored locally below unless --persist:false);
  // 'refused' (a live server answered ok:false for any other reason, e.g. the
  // waiting request refused the value). A refusal is printed and never
  // reported as delivered.
  type ServerOutcome =
    | { kind: 'delivered'; stored?: boolean; tierFromDelivery?: true }
    | { kind: 'no_server' }
    | { kind: 'no_pending'; error: string }
    | { kind: 'refused'; error: string };
  const waitForServer = new Promise<ServerOutcome>((resolve) => {
    const client = net.connect(sockPath, () => {
      const msg = JSON.stringify({
        type: 'auth', member_name: name, password: secretValue, persist,
      }) + '\n';
      secretValue = '';
      client.write(msg);
    });

    let buffer = '';
    client.on('data', (chunk) => {
      buffer += chunk.toString();
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;

      const line = buffer.slice(0, nl);
      try {
        const resp = JSON.parse(line);
        if (resp.ok) {
          console.error(`✓ Secret delivered for ${name}. You can close this window.`);
          // No stored field (an older server): no claim either way about where the value went.
          resolve(resp.stored === true
            ? { kind: 'delivered', stored: true, ...(resp.tierFromDelivery === true ? { tierFromDelivery: true } : {}) }
            : resp.stored === false ? { kind: 'delivered', stored: false } : { kind: 'delivered' });
        } else {
          const error = typeof resp.error === 'string' && resp.error ? resp.error : 'The server refused the value.';
          // An older server sends no reason; its no-pending text is recognised.
          const noPending = resp.reason === 'no_pending'
            || (resp.reason === undefined && error.startsWith('No pending auth for '));
          resolve(noPending ? { kind: 'no_pending', error } : { kind: 'refused', error });
        }
      } catch {
        resolve({ kind: 'refused', error: 'Invalid response from server.' });
      }
      client.end();
    });

    client.on('error', () => {
      // No server listening: stored locally below unless --persist:false
      resolve({ kind: 'no_server' });
    });

    client.on('close', () => {
      // If we haven't resolved yet, the server wasn't listening
      resolve({ kind: 'no_server' });
    });
  });

  const outcome = await waitForServer;
  const delivered = outcome.kind === 'delivered';

  if (outcome.kind === 'refused') {
    persistValue = '';
    console.error(`[FAIL] ${outcome.error}`);
    // Pause only for an attended window: with no TTY on stdin there is nobody
    // to press Enter (readline on an ended stdin would never settle).
    if (serverLaunched && process.stdin.isTTY) await waitForEnterToClose();
    process.exit(1);
  }

  if (!delivered) {
    if (!persist) {
      const hint = 'A --persist:false value only goes to a waiting request; leave out --persist:false to store it.';
      if (outcome.kind === 'no_pending') {
        console.error(`[FAIL] ${outcome.error}. Nothing is waiting for this value. ${hint}`);
      } else {
        console.error(`[FAIL] No waiting request. ${hint}`);
      }
      process.exit(1);
    }

    // Nothing took the value: store it
    try {
      const result = credentialSetValue(name, persistValue, { persist: true, ...fields, ...(expiresAt !== undefined ? { expiresAt } : {}), ...(provisioned ? { provisioned: true } : {}) });
      console.error(`✓ Secret stored for ${name}.`);
      reportStored(name, result);
    } catch (err: any) {
      console.error(`✗ Failed to store secret: ${err.message}`);
      process.exit(1);
    }
  } else if (outcome.kind === 'delivered' && outcome.stored) {
    // The waiting tool stores it; a write here would race its own. It keeps its
    // own policy, members and expiry; a request that takes the tier from the
    // delivery (tierFromDelivery) uses this command's persistent/memory-only choice.
    if (outcome.tierFromDelivery && explicitPersist !== undefined) {
      console.error(`  Stored by the waiting request as ${persist ? 'persistent' : 'memory-only'}, as this command asked.`);
    }
    const notApplied = [
      ...(explicitPersist !== undefined && !outcome.tierFromDelivery ? [explicitPersist ? '--persist' : '--persist:false'] : []),
      ...(fields.network_policy !== undefined ? [`--${fields.network_policy}`] : []),
      ...(fields.allowedMembers !== undefined ? ['--members'] : []),
      ...(expiresAt !== undefined ? ['--expires-at'] : []),
    ];
    if (notApplied.length > 0) {
      console.error(`  Stored by the waiting request with its own settings; ${notApplied.join(', ')} on this command ${notApplied.length === 1 ? 'was' : 'were'} not applied. Change them with: apra-fleet secret --update ${name}`);
    }
  } else if (outcome.kind === 'delivered' && outcome.stored === false && explicitPersist === undefined && !serverLaunched) {
    // A hand-typed --set answered a request that said it only uses the value.
    console.error(`  Not kept as secret ${name}: the waiting request only uses this value. Add --persist to also keep it as secret ${name}.`);
  } else if (explicitPersist) {
    // Delivered to a request that does not store it. Only a typed --persist
    // also stores it here: a server-launched window (no flag) must not keep a
    // password or API key it was asked to deliver.
    try {
      const result = credentialSetValue(name, persistValue, { persist: true, ...fields, ...(expiresAt !== undefined ? { expiresAt } : {}), ...(provisioned ? { provisioned: true } : {}) });
      console.error(`✓ Secret also stored for future use.`);
      reportStored(name, result);
    } catch (err: any) {
      console.error(`✗ Failed to store secret: ${err.message}`);
      process.exit(1);
    }
  }
  persistValue = '';
}

/** Ask a y/n question on stderr; only y or yes is a yes, and an ended stdin is a no. */
function askYesNo(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let answered = false;
    rl.on('close', () => { if (!answered) resolve(false); });
    rl.question(question, (ans) => {
      answered = true;
      rl.close();
      const a = ans.trim().toLowerCase();
      resolve(a === 'y' || a === 'yes');
    });
  });
}

/**
 * Hold a server-launched window open until the operator presses Enter (or
 * stdin ends), so a refusal printed just before exit can be read.
 */
function waitForEnterToClose(): Promise<void> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      rl.close();
      resolve();
    };
    rl.on('close', finish);
    rl.question('Press Enter to close', () => finish());
  });
}

/**
 * What a `--set` store kept from the existing record: its restrictions (and the
 * way to change them), a passed expiry that was dropped, or, for a new name,
 * the policy it got.
 */
function reportStored(name: string, result: CredentialSetResult): void {
  if (result.kept) {
    const members = Array.isArray(result.allowedMembers) ? result.allowedMembers.join(',') : result.allowedMembers;
    console.error(
      `  Kept existing restrictions: policy=${result.network_policy}, members=${members}, expires=${result.expiresAt ?? 'never'}. ` +
      `Use apra-fleet secret --update ${name} to change policy, members or TTL; --ttl 0 clears the expiry.`,
    );
  } else if (!result.existed) {
    console.error('  Stored as a new secret.');
    console.error(policyNote(name, result.network_policy));
  }
  if (result.droppedExpiredAt) {
    console.error(
      `  ! WARNING: the old expiry (${result.droppedExpiredAt}) had already passed and was not carried over; the secret now has no expiry. ` +
      `To set one: apra-fleet secret --update ${name} --ttl SECONDS`,
    );
  }
}
