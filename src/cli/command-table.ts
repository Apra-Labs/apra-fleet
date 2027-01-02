/**
 * The commands of the apra-fleet CLI: groups and texts, in one table that the
 * short help, `help --all`, the `kb` list and the "did you mean" text all use.
 * Pure data and text: importing it loads nothing else and touches no file, so
 * src/index.ts can answer a help request before any command module is loaded.
 *
 * tests/cli-help.test.ts fails when a command that src/index.ts handles is
 * neither in this table nor in HIDDEN_COMMANDS.
 */

/** One line of `help --all`: the usage and what it does. */
type Form = readonly [usage: string, text: string];

interface Command {
  name: string;
  /** The one line of the short help and of the `kb` list. */
  summary: string;
  /** Lines of `help --all`; default: the name and the summary. */
  forms?: readonly Form[];
  /** Set for a command whose --help is made from this table; the others print their own. */
  help?: {
    /** Options that take a value: a --help after one of them is that value. */
    valueFlags?: readonly string[];
    /** Every argument is a value: --help counts only as the first one. */
    firstOnly?: boolean;
    more?: string;
  };
}

interface Group { title: string; commands: readonly Command[]; }

export const KB_COMMANDS: readonly Command[] = [
  { name: 'directives', summary: 'List pending + active user-directives', help: {} },
  { name: 'approve-directive', summary: 'Activate a pending directive proposal (human-only)', forms: [['approve-directive <id>', 'Activate a pending directive proposal (human-only)']], help: {} },
  { name: 'reject-directive', summary: 'Reject a proposal or retire an active directive', forms: [['reject-directive <id>', 'Reject a proposal or retire an active directive']], help: {} },
  { name: 'add-directive', summary: 'Create an already-active directive (human-only)', forms: [['add-directive "<text>" [--symbols a,b]', 'Create an already-active directive (human-only)']], help: { valueFlags: ['--symbols'] } },
  { name: 'commit', summary: 'Re-export + auto-commit the canonical bible (manual/recovery)', forms: [['commit [--repo <path>] [--global]', 'Re-export + auto-commit the canonical bible (manual/recovery)']], help: { valueFlags: ['--repo'] } },
  { name: 'import', summary: 'Absorb a merged knowledge bible into the local KB', forms: [['import [--repo <path>] [--path <file>] [--ref <ref>] [--base-branch <branch>]', 'Absorb a merged knowledge bible into the local KB']] },
  { name: 'invalidate', summary: 'Mark the entries about changed files as stale', forms: [['invalidate <file1> [file2 ...]', 'Mark the entries about changed files as stale']], help: { firstOnly: true } },
  { name: 'profile', summary: 'Show or set the KB tool profile for interactive sessions', forms: [['profile [full|developer|custom <a,b>]', 'Show or set the KB tool profile for interactive sessions']] },
  { name: 'embedding', summary: 'Show or set the model of semantic search (none = off)', forms: [['embedding [none | <model>]', 'Show or set the model of semantic search (none = off)']] },
  { name: 'model', summary: 'Install the semantic search model from a folder or archive', forms: [['model import <folder | archive> [--model <name>]', 'Install the semantic search model from a folder or archive']] },
  { name: 'embed-check', summary: 'Test semantic search on this computer', forms: [['embed-check [--model-dir <folder>] [--text <text>]', 'Test semantic search on this computer']], help: { valueFlags: ['--model-dir', '--text'] } },
  { name: 'merge-driver', summary: 'Merge two versions of the bible (run by git)', forms: [['merge-driver <base> <ours> <theirs> [<path>]', 'Merge two versions of the bible (run by git)']], help: { firstOnly: true } },
];

/** The groups of the short help. */
export const COMMAND_GROUPS: readonly Group[] = [
  {
    title: 'Everyday',
    commands: [
      { name: 'status', summary: 'Show server and service status', help: {} },
      { name: 'start', summary: 'Start the fleet server', help: {} },
      { name: 'stop', summary: 'Stop the fleet server', help: { more: 'The server stays stopped, also after a new login, until: apra-fleet start' } },
      { name: 'restart', summary: 'Restart the fleet server', help: {} },
      { name: 'update', summary: 'Check for and install the latest release', forms: [['update', 'Check for and install the latest release'], ['update --check', 'Check for an update without installing']] },
      { name: 'watch', summary: 'Stream live member activity', forms: [['watch [<name>...]', "Stream live member activity (see 'watch --help')"]] },
    ],
  },
  {
    title: 'Set up',
    commands: [
      {
        name: 'install', summary: 'Install or repair apra-fleet for your LLM tools',
        forms: [
          ['install', 'Install binary + hooks + statusline + MCP + fleet & PM skills'],
          ['install --skill all', 'Same as bare install (all skills)'],
          ['install --skill fleet', 'Install fleet skill only'],
          ['install --skill pm', 'Install PM skill (also installs fleet -- PM depends on fleet)'],
          ['install --skill none', 'Skip skill installation'],
          ['install --no-skill', 'Same as --skill none'],
          ['install --supervisor-autostart --beads-dir <dir> [--supervisor-port <n>]', 'Also start the sprint supervisor of a project at every login/boot'],
        ],
      },
      { name: 'uninstall', summary: 'Remove binary, hooks, and MCP registration' },
      { name: 'register-member', summary: 'Register a fleet member', forms: [['register-member --name <name> --path <folder> [options]', "Register a fleet member from the shell (see 'register-member --help')"]] },
      { name: 'remove-member', summary: 'Remove a member registration', forms: [['remove-member --id <uuid> [--force]', "Remove a member registration from this install (see 'remove-member --help')"]] },
      {
        name: 'secret', summary: 'Store, list, update and delete secrets',
        forms: [
          ['secret --set <name> [--expires-at <time>|none] [--allow|--deny] [--members <list>|*] [-y]', 'Store a secret (-y: value from stdin)'],
          ['secret --set <name> --persist:false', 'Keep the value in the memory of the running fleet server only, until it restarts; with no server running nothing is stored'],
          ["secret --live <name> [--env 'VAR={{secret.R}}']... <script file> [args]", 'Store a secret whose value a script fetches when it is needed'],
          ["secret --live <name> --inline '<script>'|-", 'The same with the script given as text or on stdin'],
          ['secret --list', 'List secrets'],
          ['secret --update <name> [--members <list>] [--ttl <seconds>|0] [--allow|--deny]', 'Change who may use a secret, for how long and where'],
          ['secret --delete <name> | --all', 'Delete a secret, or all of them'],
        ],
      },
      {
        name: 'operator-auth', summary: 'Give git and gh on this computer a GitHub sign-in',
        forms: [
          ['operator-auth github [--label <l>] [--access <level>] [--repos o/n,...]', "Give host git a self-refreshing GitHub App token (see 'operator-auth --help')"],
          ['operator-auth github --remove [--label <l>]', 'Undo operator-auth github'],
          ['operator-auth exec [--label <l>] -- <cmd> [args]', 'Run <cmd> (e.g. gh) with a fresh GH_TOKEN in its env only'],
        ],
      },
    ],
  },
  {
    title: 'Sprints',
    commands: [
      {
        name: 'workflow', summary: 'Run an installed workflow, such as fleet-sprint',
        forms: [['workflow <name> [args...]', "Run an installed workflow (see 'workflow --help')"], ['workflow --list', 'List installed workflows']],
      },
      { name: 'supervisor', summary: 'Run the installed sprint supervisor in the foreground', forms: [['supervisor [--beads-dir <dir>] [--port <n>]', "Run the installed fleet-sprint supervisor; arguments go to it"]], help: { firstOnly: true } },
      { name: 'gateway', summary: 'Run the sign-in front for the sprint supervisor', forms: [['gateway <run|keys|check> --config <file>', "Run the installed fleet-gateway, the sign-in front for the supervisor (see 'gateway --help')"]] },
    ],
  },
  {
    title: 'Knowledge bank',
    commands: [
      { name: 'kb', summary: "Manage the knowledge bank (list: 'apra-fleet kb')", forms: KB_COMMANDS.flatMap(c => formsOf(c).map(([u, t]) => [`kb ${u}`, t] as const)) },
      { name: 'kb-setup', summary: 'Use a shared knowledge bank server', forms: [['kb-setup --remote <url> --token-ref <name> [--project-dir <path>] [--check]', "Point this install's KB at a remote server, token from a secret, and check it for the project of --project-dir (default: current folder); --check only checks (see 'kb-setup --help')"]] },
      { name: 'kb-server', summary: 'Run a shared knowledge bank server', forms: [['kb-server [--port <n>] [--generate-token] [--db <path>] [--token-file <path>]', "Run the shared KB HTTP server (see 'kb-server --help')"]] },
    ],
  },
];

/** Only in `help --all`. */
const MORE_GROUPS: readonly Group[] = [
  {
    title: 'LLM sign-in',
    commands: [
      {
        name: 'auth', summary: 'Store an LLM token or API key',
        forms: [
          ['auth --oauth [--llm <provider>] [<token> | secret.<name> | --secret <name>]', 'Write an OAuth token to the sign-in file of the AI client'],
          ['auth --oauth --member <name> [<token> | secret.<name> | --secret <name>]', 'Give an OAuth token to one member (no sign-in file)'],
          ['auth --api-key [--llm <provider>] [<token> | secret.<name> | --secret <name>]', 'Store an API key (0600 file/Win user env)'],
        ],
        help: { valueFlags: ['--llm', '--secret', '--secure', '--member'], more: "auth --oauth without --member writes the token into the AI client's own sign-in file on this computer." },
      },
    ],
  },
  {
    title: 'Run by LLM tools, git and apra-fleet itself',
    commands: [
      {
        name: 'run', summary: 'Start the MCP server in this process',
        forms: [
          ['run', 'Start MCP server (HTTP, default) -- used by LLM providers after install'],
          ['run --transport stdio', 'Start MCP server (stdio)'],
          ['--stdio', 'Alias for run --transport stdio (backward compat for existing MCP configs)'],
        ],
        help: {},
      },
      {
        name: 'call', summary: 'Call a tool as a member session',
        forms: [
          ['call --member <uuid> <tool> [--args-file <path>]', "Call a tool as a member session (see 'call --help')"],
          ['call --member <uuid> --list-tools', "List the member session's tools"],
        ],
      },
      { name: 'git-credential', summary: 'git credential helper', forms: [['git-credential [--label <l>] get', 'git credential helper registered by operator-auth github']] },
      { name: 'fleet-se-check', summary: 'Print the running sprint supervisor and sprints (read-only)', help: {} },
    ],
  },
];

/** They work and have their own --help, but no help text and no suggestion names them. */
export const HIDDEN_COMMANDS: readonly string[] = ['join', 'cloud'];

/** `secrets` is another spelling of `secret`. */
export function canonicalCommand(name: string): string {
  return name === 'secrets' ? 'secret' : name;
}

export const PUBLIC_COMMANDS: readonly Command[] = [...COMMAND_GROUPS, ...MORE_GROUPS].flatMap(g => g.commands);

function formsOf(c: Command): readonly Form[] {
  return c.forms ?? [[c.name, c.summary]];
}

function formLines(forms: readonly Form[], prefix: string): string[] {
  const width = Math.min(44, Math.max(...forms.map(([u]) => u.length)));
  return forms.map(([usage, text]) => `  ${prefix}${usage.padEnd(width)}  ${text}`);
}

/** `apra-fleet --help`, `apra-fleet help`, and the installed binary run with nothing after it. */
export function shortHelp(serverVersion: string): string {
  return [
    `apra-fleet ${serverVersion}`,
    ...COMMAND_GROUPS.flatMap(g => [`${g.title}:`, ...g.commands.map(c => `  ${c.name.padEnd(16)} ${c.summary}`)]),
    "More: 'apra-fleet help <command>' for one command, 'apra-fleet help --all' for everything",
  ].join('\n');
}

/** `apra-fleet help --all`. */
export function fullHelp(serverVersion: string): string {
  return [
    `apra-fleet ${serverVersion}`,
    ...[...COMMAND_GROUPS, ...MORE_GROUPS].flatMap(g => ['', `${g.title}:`, ...formLines(g.commands.flatMap(c => [...formsOf(c)]), 'apra-fleet ')]),
    '',
    'Help and version:',
    ...formLines([
      ['', 'The installed binary shows the short help; the downloaded installer installs'],
      ['--llm <provider> | --skill <s> | --no-skill | --force', 'Short for install with that option'],
      ['help', 'Show the short help (also --help, -h)'],
      ['help <command>', "Show the help of one command (also '<command> --help')"],
      ['help --all', 'Show this list'],
      ['--version', 'Print version (also -v)'],
    ], 'apra-fleet '),
  ].join('\n');
}

/** `apra-fleet kb` and `apra-fleet kb --help`. */
export function kbHelp(): string {
  return [
    'apra-fleet kb -- manage the knowledge bank', '',
    'Usage: apra-fleet kb <command> [options]', '',
    ...KB_COMMANDS.map(c => `  ${c.name.padEnd(18)} ${c.summary}`), '',
    "Run 'apra-fleet kb <command> --help' for one command.",
  ].join('\n');
}

function commandHelp(c: Command, prefix: string): string {
  return [`${prefix}${c.name} -- ${c.summary}`, '', 'Usage:', ...formLines(formsOf(c), prefix), ...(c.help?.more ? ['', c.help.more] : [])].join('\n');
}

const isHelpFlag = (a: string | undefined): boolean => a === '--help' || a === '-h';

/** True when `args` (after the command) ask for help and the --help is not the value of an option. */
export function wantsHelp(args: readonly string[], opts: { valueFlags?: readonly string[]; firstOnly?: boolean } = {}): boolean {
  if (opts.firstOnly) return isHelpFlag(args[0]);
  return args.some((a, i) => isHelpFlag(a) && !(i > 0 && opts.valueFlags?.includes(args[i - 1])));
}

/**
 * The first argument that start, stop, restart or status does not know, or
 * null. None of them takes arguments. `start` ignores the transport options:
 * the documentation of releases 0.4.0 to 0.4.6 gives them.
 */
export function unknownServerArgument(command: string, args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    if (command === 'start' && args[i] === '--stdio') continue;
    if (command === 'start' && args[i] === '--transport' && (args[i + 1] === 'http' || args[i + 1] === 'stdio')) { i++; continue; }
    return args[i];
  }
  return null;
}

/** Edits between two words; two swapped neighbours count as one. */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_v, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** ", did you mean 'x'?" for the one name that is clearly closest to `word`, or ''. */
function didYouMean(word: string, names: readonly string[]): string {
  if (word.length > 40) return '';
  const limit = word.length <= 4 ? 1 : 2;
  const near = names.map(name => ({ name, d: editDistance(word.toLowerCase(), name) })).filter(n => n.d <= limit).sort((x, y) => x.d - y.d);
  return near.length > 0 && near[0].d !== near[1]?.d ? `, did you mean '${near[0].name}'?` : '';
}

/** The error for a first argument that is no command. */
export function unknownCommandText(word: string): string {
  const error = word.startsWith('-')
    ? `Error: unknown option '${word}'`
    : `Error: unknown command '${word}'${didYouMean(word, [...PUBLIC_COMMANDS.map(c => c.name), 'help'])}`;
  return `${error}\n\nRun 'apra-fleet --help' for usage.`;
}

export function unknownKbCommandText(word: string): string {
  return `Error: unknown kb subcommand '${word}'${didYouMean(word, KB_COMMANDS.map(c => c.name))}`;
}

/** What to do before any command runs: print and exit, or go on with other arguments. */
export type EarlyAnswer = { out: string; code: 0 } | { err: string; code: 1 } | { args: string[] };

/**
 * Answers the arguments (after `apra-fleet`) that need no command module: the
 * help requests, and an argument that start, stop, restart or status does not
 * know. Null: run the command as given. A command that prints its own help
 * gets its --help.
 */
export function earlyAnswer(args: readonly string[], serverVersion: string): EarlyAnswer | null {
  const [command, ...rest] = args;
  if (isHelpFlag(command)) return { out: shortHelp(serverVersion), code: 0 };
  if (command === 'help') {
    const topic = rest[0] === undefined ? undefined : canonicalCommand(rest[0]);
    if (topic === undefined || topic === 'help' || isHelpFlag(topic)) return { out: shortHelp(serverVersion), code: 0 };
    if (topic === '--all') return { out: fullHelp(serverVersion), code: 0 };
    if (!HIDDEN_COMMANDS.includes(topic) && !PUBLIC_COMMANDS.some(c => c.name === topic)) return { err: unknownCommandText(topic), code: 1 };
    // Only a kb subcommand is passed on: any other word could make the command act.
    const sub = topic === 'kb' && rest[1] !== undefined && !rest[1].startsWith('-') ? [rest[1]] : [];
    if (sub.length > 0 && !KB_COMMANDS.some(c => c.name === sub[0])) return { err: unknownKbCommandText(sub[0]), code: 1 };
    const asked = [topic, ...sub, '--help'];
    return earlyAnswer(asked, serverVersion) ?? { args: asked };
  }
  if (command === 'kb') {
    if (rest[0] === undefined) return { err: kbHelp(), code: 1 };
    if (isHelpFlag(rest[0])) return { out: kbHelp(), code: 0 };
    const sub = KB_COMMANDS.find(c => c.name === rest[0]);
    return sub?.help && wantsHelp(rest.slice(1), sub.help) ? { out: commandHelp(sub, 'apra-fleet kb '), code: 0 } : null;
  }
  // --stdio and --transport are the old spelling of `run`.
  const name = command === '--stdio' || command === '--transport' ? 'run' : command;
  const found = PUBLIC_COMMANDS.find(c => c.name === name);
  if (found?.help && wantsHelp(rest, found.help)) return { out: commandHelp(found, 'apra-fleet '), code: 0 };
  if (command === 'start' || command === 'stop' || command === 'restart' || command === 'status') {
    const unknown = unknownServerArgument(command, rest);
    if (unknown !== null) return { err: `Error: unknown argument '${unknown}'. 'apra-fleet ${command}' takes no arguments; nothing was done.\nRun 'apra-fleet ${command} --help' for usage.`, code: 1 };
  }
  return null;
}
