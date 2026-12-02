import net from 'node:net';
import readline from 'node:readline';
import { getSocketPath } from '../services/auth-socket.js';
import { collectSecret, NON_TTY_SET_MESSAGE } from '../utils/collect-secret.js';
import { credentialList, credentialDelete, credentialUpdate, credentialSetKeepingRestrictions, findCredentialInTier, type CredentialMeta, type CredentialUpdatePatch } from '../services/credential-store.js';

const NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export async function runSecret(args: string[]): Promise<void> {
  // Title the OOB credential-entry console the server opened on Windows
  // (env name = OOB_WINDOW_TITLE_ENV in services/auth-socket.ts).
  const oobTitle = process.env.APRA_FLEET_OOB_WINDOW_TITLE;
  if (oobTitle && process.platform === 'win32') {
    try { process.title = oobTitle; } catch { /* cosmetic only */ }
  }

  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    console.error('Usage:');
    console.error('  apra-fleet secret --set <name> [--persist] [-y]');
    console.error('  apra-fleet secret --list');
    console.error('  apra-fleet secret --update <name> [--members <list>] [--ttl <seconds>|0] [--allow|--deny|--confirm]');
    console.error('  apra-fleet secret --delete <name>');
    console.error('  apra-fleet secret --delete --all');
    console.error('  apra-fleet secret --confirm <credential-name>');
    process.exit(args.length === 0 ? 1 : 0);
  }

  if (args[0] === '--set') {
    await handleSet(args.slice(1));
  } else if (args[0] === '--list') {
    await handleList();
  } else if (args[0] === '--update') {
    await handleUpdate(args.slice(1));
  } else if (args[0] === '--delete') {
    await handleDelete(args.slice(1));
  } else if (args[0] === '--confirm') {
    await handleConfirm(args.slice(1));
  } else {
    console.error('Usage: apra-fleet secret --set <name> [--persist]');
    process.exit(1);
  }
}

async function handleConfirm(args: string[]): Promise<void> {
  const credentialName = args.find((a) => !a.startsWith('-'));

  if (!credentialName) {
    console.error('Usage: apra-fleet secret --confirm <credential-name>');
    process.exit(1);
  }

  const contextIdx = args.indexOf('--context');
  const commandContext = contextIdx !== -1 && contextIdx + 1 < args.length ? args[contextIdx + 1] : undefined;
  const onIdx = args.indexOf('--on');
  const memberContext = onIdx !== -1 && onIdx + 1 < args.length ? args[onIdx + 1] : undefined;

  console.error(`\napra-fleet - Network Egress Confirmation\n`);
  if (commandContext && memberContext) {
    console.error(`  This command on ${memberContext} will send credential "${credentialName}" over the network:`);
    console.error(`  ${commandContext}`);
  } else {
    console.error(`  Credential "${credentialName}" will be sent over the network.`);
    if (memberContext) console.error(`  Member:  ${memberContext}`);
    if (commandContext) console.error(`  Command: ${commandContext}`);
  }
  console.error('');

  let inputValue: string;
  try {
    inputValue = await new Promise<string>((resolve, reject) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      rl.question('  Type "yes" to allow network access: ', (answer) => {
        rl.close();
        resolve(answer);
      });
      rl.on('close', () => resolve(''));
      rl.on('error', reject);
    });
  } catch {
    console.error('Cancelled.');
    process.exit(1);
    return;
  }

  if (inputValue.toLowerCase() !== 'yes') {
    console.error('  x Confirmation not received. Aborting.');
    process.exit(1);
    return;
  }

  const sockPath = getSocketPath();

  await new Promise<void>((resolve, reject) => {
    const client = net.connect(sockPath, () => {
      const msg = JSON.stringify({ type: 'auth', member_name: credentialName, password: inputValue }) + '\n';
      inputValue = '';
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
          console.error('\n  + Confirmed. You can close this window.\n');
          resolve();
        } else {
          console.error(`\n  x Error: ${resp.error}\n`);
          reject(new Error(resp.error));
        }
      } catch {
        console.error('\n  x Invalid response from server.\n');
        reject(new Error('Invalid server response'));
      }
      client.end();
    });

    client.on('error', (err) => {
      console.error(`\n  x Could not connect to apra-fleet server.`);
      console.error(`    Is the MCP server running?\n`);
      reject(err);
    });
  }).catch(() => {
    process.exit(1);
  });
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
    rows.push([cred.name, cred.scope, cred.network_policy, membersStr, expiresStr]);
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
  const name = args[0];
  if (!name) {
    console.error('Usage: apra-fleet secret --update <name> [--members <list>] [--ttl <seconds>|0] [--allow|--deny|--confirm]');
    process.exit(1);
  }

  if (!NAME_REGEX.test(name)) {
    console.error(`✗ Invalid credential name: ${name}`);
    console.error('  Name must match [a-zA-Z0-9_-]{1,64}');
    process.exit(1);
  }

  const patch: CredentialUpdatePatch = {};

  // Parse --allow or --deny
  const policyFlags = ['--allow', '--deny', '--confirm'].filter((f) => args.includes(f));
  if (policyFlags.length > 1) {
    console.error(`[FAIL] Conflicting policy flags: ${policyFlags.join(' and ')} - pass only one`);
    process.exit(1);
  }
  if (policyFlags.length === 1) patch.network_policy = policyFlags[0].slice(2) as 'allow' | 'deny' | 'confirm';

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
    console.error('✗ No fields to update — specify at least one of: --allow, --deny, --confirm, --members, --ttl (0 clears the expiry)');
    process.exit(1);
  }

  const result = credentialUpdate(name, patch);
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

    // Delete all
    const allCreds = credentialList();
    let deletedCount = 0;
    for (const cred of allCreds) {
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

    if (!credentialDelete(name)) {
      console.error(`✗ Credential not found: ${name}`);
      process.exit(1);
    }

    console.log(`✓ Credential deleted: ${name}`);
  }
}

async function handleSet(args: string[]): Promise<void> {
  const name = args[0];
  const persist = args.includes('--persist');
  const askPersist = args.includes('--ask-persist');
  // Set when the fleet server opened this terminal for a waiting request
  // (SERVER_LAUNCHED_FLAG in services/auth-socket.ts; --ask-persist is also
  // only passed by the server). A refusal then waits for Enter before exiting
  // so the operator can read it; a manual run never pauses.
  const serverLaunched = askPersist || args.includes('--launched-by-server');
  const nonInteractive = args.includes('-y');
  const promptIdx = args.indexOf('--prompt');
  const customPrompt = promptIdx !== -1 ? args[promptIdx + 1] : undefined;

  if (!name) {
    console.error('Usage: apra-fleet secret --set <name> [--persist] [-y]');
    process.exit(1);
  }

  if (!NAME_REGEX.test(name)) {
    console.error(`✗ Invalid credential name: ${name}`);
    console.error('  Name must match [a-zA-Z0-9_-]{1,64}');
    process.exit(1);
  }

  // Validate flags before prompting for user input
  const knownFlagExact = new Set(['--persist', '--ask-persist', '--launched-by-server', '-y', '--prompt']);
  for (const a of args.slice(1)) {
    if (!a.startsWith('-')) continue; // positional value (e.g. value for --prompt)
    if (knownFlagExact.has(a)) continue;
    console.error(`Error: Unknown option "${a}". Run 'apra-fleet secret --help' for usage.`);
    process.exit(1);
  }

  if (!nonInteractive && !process.stdin.isTTY) {
    console.error(NON_TTY_SET_MESSAGE);
    process.exit(1);
    return;
  }

  // Snapshot an existing persistent record's restrictions BEFORE contacting the
  // auth socket, so a record written during this invocation is not mistaken
  // for a pre-existing one.
  let existing: CredentialMeta | null = null;
  try {
    existing = findCredentialInTier(name, true) ?? null;
  } catch { /* unreadable store: treat as new */ }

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

  let finalPersist = persist;
  if (askPersist && !persist) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    const answer = await new Promise<string>((resolve) => {
      rl.question('  Persist this secret? (y/n): ', (ans) => {
        rl.close();
        resolve(ans);
      });
    });
    finalPersist = answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes';
  }

  const sockPath = getSocketPath();
  // Captured before the socket handler below wipes secretValue, so the
  // local --persist path (which runs after that wipe, once we know whether
  // the OOB delivery succeeded) still has a value to store instead of
  // silently persisting an empty string.
  let persistValue = secretValue;
  // Outcomes: 'delivered'; 'no_server' (nothing answered on the socket);
  // 'no_pending' (a live server has no request waiting for this name -- with
  // --persist the value is still stored locally below); 'refused' (a live
  // server answered ok:false for any other reason, e.g. the waiting request
  // refused the value). A refusal is printed and never reported as delivered.
  type ServerOutcome =
    | { kind: 'delivered' }
    | { kind: 'no_server' }
    | { kind: 'no_pending'; error: string }
    | { kind: 'refused'; error: string };
  const waitForServer = new Promise<ServerOutcome>((resolve) => {
    const client = net.connect(sockPath, () => {
      const msg = JSON.stringify({ type: 'auth', member_name: name, password: secretValue, persist: finalPersist }) + '\n';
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
          resolve({ kind: 'delivered' });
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
      // No server listening: handle based on persist flag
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
      if (outcome.kind === 'no_pending') {
        console.error(`[FAIL] ${outcome.error}. Nothing is waiting for this value; use --persist to store it.`);
      } else {
        console.error(`[INFO] No waiting request -- use --persist to store.`);
      }
      process.exit(1);
    }

    // Persist mode: store the secret
    try {
      const kept = storeSecret(name, persistValue, existing);
      console.error(`✓ Secret stored for ${name}.`);
      if (!kept) console.error(`  Stored as a new secret: Network policy: allow, members: all. Use 'apra-fleet secret --update ${name} --deny' to restrict.`);
    } catch (err: any) {
      console.error(`✗ Failed to store secret: ${err.message}`);
      process.exit(1);
    }
  } else if (persist) {
    // OOB delivery + persist: store the secret
    try {
      const kept = storeSecret(name, persistValue, existing);
      console.error(`✓ Secret also stored for future use.`);
      if (!kept) console.error(`  Stored as a new secret: Network policy: allow, members: all. Use 'apra-fleet secret --update ${name} --deny' to restrict.`);
    } catch (err: any) {
      console.error(`✗ Failed to store secret: ${err.message}`);
      process.exit(1);
    }
  }
  persistValue = '';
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
 * Store a persistent secret through the shared re-set rule
 * (credentialSetKeepingRestrictions): an existing persistent record keeps its
 * network policy, allowed members and (still-future) expiry; a new name gets
 * allow and all members. Returns true when existing restrictions were kept (so
 * the caller skips the default-policy hint).
 */
function storeSecret(
  name: string,
  value: string,
  existing: CredentialMeta | null,
): boolean {
  const { meta, kept, droppedExpiredAt } = credentialSetKeepingRestrictions(
    name, value, true, {}, { network_policy: 'allow', allowedMembers: '*' }, existing,
  );
  if (!kept && droppedExpiredAt === undefined) return false;
  const members = Array.isArray(meta.allowedMembers) ? meta.allowedMembers.join(',') : meta.allowedMembers;
  console.error(
    `  Kept existing restrictions: policy=${meta.network_policy}, members=${members}, expires=${meta.expiresAt ?? 'never'}. ` +
    `Use apra-fleet secret --update ${name} to change policy, members or TTL; --ttl 0 clears the expiry and --confirm sets the confirm policy.`,
  );
  if (droppedExpiredAt) {
    console.error(
      `  ! WARNING: the old expiry (${droppedExpiredAt}) had already passed and was not carried over; the secret now has no expiry. ` +
      `To set one: apra-fleet secret --update ${name} --ttl SECONDS`,
    );
  }
  return true;
}
