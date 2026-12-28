# Secret Variables (`{{secret.NAME}}`)

## Terminology

- **Secret variable** - a named value in the credential store.
- **`{{secret.NAME}}`** - the only reference syntax for a secret variable.
- **Credential store** - the container holding secret variables (`credential_store_*` tools, `apra-fleet secret` CLI).
- **Out-of-band (OOB) entry** - how values get into the credential store.
- `{{secure.NAME}}` is the deprecated legacy spelling -- still accepted, prints a warning, never use it in new text.

`{{secret.NAME}}` tokens are resolved server-side before execution. The plaintext secret never appears in chat, logs, or LLM context. Only specific tool parameters support resolution - see the supported fields table below.

## Storing and re-setting a secret

The value is always entered out of band. These rules apply to the `credential_store_set` tool and to `apra-fleet secret --set NAME`, which stores persistently unless `--persist:false` is typed (`--persist` and `--persist:true` say persistent explicitly).

### A new secret

| Field | Default | Change it with |
|-------|---------|----------------|
| Tier | persistent | `persist: false` (tool only) |
| Network policy | `allow` | `network_policy: deny`, or `secret --update NAME --deny` |
| Members | all (`*`) | `members: alice,bob`, or `secret --update NAME --members alice,bob` |
| Expiry | none | `ttl_seconds: 3600`, or `secret --update NAME --ttl 3600` |

Example: `credential_store_set name=github_pat` stores a persistent secret, with policy `allow`, for all members.

### Re-setting an existing secret

Re-setting changes only the value. Anything you leave out stays as stored. An explicit argument changes that field and nothing else.

| Call on a persistent secret stored as `deny`, member `alice` | Value | Policy | Members |
|---------------------------------------------------|-------|--------|---------|
| `credential_store_set name=X` | new | `deny` | `alice` |
| `credential_store_set name=X network_policy=allow` | new | `allow` | `alice` |
| `credential_store_set name=X members=*` | new | `deny` | all |
| `apra-fleet secret --set X` | new | `deny` | `alice` |

To change the policy or members without entering a new value, use `credential_store_update` or `secret --update`. `secret --set` also takes `--allow` or `--deny` and `--members <list>` (or `*`); like the tool arguments, each one given replaces that field and nothing else. They are refused with `--persist:false`.

### Expiry on a re-set

| Stored expiry | `ttl_seconds` omitted | `ttl_seconds` given |
|---------------|-----------------------|---------------------|
| None | stays none | expires after `ttl_seconds` |
| Not yet passed | stays as stored | expires after `ttl_seconds` |
| Already passed | no expiry | expires after `ttl_seconds` |

Example: re-setting a secret that expires tomorrow keeps tomorrow's expiry. Re-setting one that expired yesterday gives a value with no expiry, because keeping the old date would make the new value expired at once.

`apra-fleet secret --set NAME --expires-at <time> -y` sets an absolute expiry instead, whatever was stored: an ISO 8601 time with a zone (`Z` or `+hh:mm`), in the future. `--expires-at none` clears it. `provision_kb_auth` stores a token on a remote member this way, with `--allow --members '*'`.

An expired secret is kept, unusable, with its policy and members, until `apra-fleet secret --delete NAME` or a re-set; `secret --list` marks it `[expired]`. A re-set keeps the policy and members and drops the passed expiry; the result says so and points to `secret --update NAME --ttl`. `apra-fleet secret --update NAME --ttl N` (or `credential_store_update ttl_seconds`) extends it instead, and `--ttl 0` clears the expiry. `--ttl` takes digits only: `0abc`, `1.5`, `10s` or `-1` is refused and nothing changes.

Both report when existing restrictions were kept (`Kept existing restrictions: ...`).

### Network policy

`network_policy` is `allow` or `deny`.

| Policy | What it does |
|--------|--------------|
| `allow` | No restriction. |
| `deny` | A command that uses the secret is blocked and does not run if the text of `command` or `restart_command` contains one of the words below, or a git network subcommand. `send_email` refuses the secret. Any other command still runs. The KB refuses every call that would use it: see [Who can use a secret](#who-can-use-a-secret-deny-and-allowedmembers). |

`deny` looks for these whole words, in any case: `curl`, `wget`, `ssh`, `sftp`, `scp`, `rsync`, `nc`, `netcat`, `http`, `fetch`, `gh`, `iwr`, `irm`, `Invoke-WebRequest`, `Invoke-RestMethod`, `Start-BitsTransfer`. It also blocks the git network subcommands `push`, `pull`, `fetch`, `clone`, `ls-remote`, `remote update`, `submodule update`, `submodule sync`, `lfs push`, `lfs fetch` and `lfs pull`, also as `git.exe`, quoted, via `&`, or after global options such as `git -C dir push` or `git -c k="a b" fetch`. Local git (`status`, `log`, `commit`, `diff`, `add`) is not blocked. The check is best-effort, not a security boundary: a command can reach the network in ways no word list catches (a script file, an alias, a language runtime).

Example: with `deny` on `tok`, `curl -H {{secret.tok}} https://example.com` is blocked and `echo {{secret.tok}}` runs.

A blocked command, like every other `execute_command` refusal of a secret (missing, expired, not shared with the member, a failed live helper), is an MCP error whose text starts with `[FAIL] <code>: `, for example `[FAIL] E-SECRET-POLICY-DENY: Blocked: ...`. See [execute_command](mcp-tools.md) for the codes.

This is a word check, not a network firewall:

- A script that calls `curl` or `git push` inside itself is not blocked unless `command` or `restart_command` also has a listed word.

There is no `confirm` policy. Passing `network_policy: confirm` or `secret --confirm` is refused with a message saying so. A secret stored with `confirm` reads as `allow`, writes one log line naming it, and is marked `migratedFrom: "confirm"`. The marker is written to the credential file with the next save and stays there, so the record keeps the evidence that it once asked for confirmation:

- `secret --list` shows its policy as `allow (migrated from confirm)`, and `credential_store_list` adds `migrated_from: "confirm"`.
- The first `execute_command` in each server process that uses it adds a `[WARN]` line to the result and the fleet log, naming the secret and the two fixes below.
- A re-set that does not name a policy keeps the marker.

To block its network use, run `apra-fleet secret --update NAME --deny`. To keep `allow`, run `apra-fleet secret --update NAME --allow`. Either one (or `credential_store_update network_policy`, or a set that names the policy) clears the marker.

### Who can use a secret: deny and allowedMembers

The rules are the same for a remote and a local member, and for live and static secrets. A secret with allow and all members sees no check at all.

- **`allowedMembers`** names the members that may use the secret, by friendly name.
  - `execute_command`: another member is refused, before a live secret's helper runs.
  - The KB: on every KB call, in the fleet server that makes it. That is the orchestrator's for a local member and the member's own for a remote member, whose own store and registered name then apply. A member that server cannot name is refused. A session with no member identity, such as the operator's own, has no member to check.
- **`deny`** stops the value leaving. It covers commands, the KB and e-mail, not the sign-ins that a person sets up by naming the secret (`provision_vcs_auth`, `provision_llm_auth`, `setup_git_app`, a member's SSH password); cloud secrets behave the same.
  - `execute_command`: the word check in [Network policy](#network-policy), before a live secret's helper runs.
  - The KB: every KB call is refused, for every caller, because every KB call sends the token over the network. Nothing is sent. `kb_setup` refuses a `deny` secret, so a config cannot be set up that fails on every call.

The KB's refusal is `E-KB-HTTP-AUTH`, reason `policy-deny` or `member-not-allowed`. Nothing is queued: the caller retries once the policy allows it. See [Named credentials](knowledge-layer.md#named-credentials-and-refreshers).

### Session and persistent

| Tier | Where it lives | At server restart |
|------|----------------|-------------------|
| Persistent | encrypted in `credentials.json` | kept |
| Session | in the server's memory only | gone |

`persist: false` keeps the secret in memory only: nothing is written to disk. A session secret stays session when re-set, unless you pass `persist: true`. `persist: false` on a persistent secret is refused (an error result, nothing stored) before any value is asked for, because the persistent record would hide a session value. Either re-set it with `persist: true` (or omit `persist`; CLI: `apra-fleet secret --set NAME`), which keeps its policy and members, or delete the persistent record first (`credential_store_delete` or `apra-fleet secret --delete NAME`) and then set it again. Deleting also drops its policy and members.

Example: `credential_store_set name=one_off persist=false` stores a value that ends at the next server restart.

Two limits:

- A name bound to a live secret must be persistent, so `persist: false` on it is refused before any value is asked for.
- `apra-fleet secret --set` stores in the persistent tier, and the CLI reads only `credentials.json`. It cannot see a server's session secrets, so for a name that exists only as a session secret it uses the new-secret defaults. That persistent record then takes over from the session value.

## Supported Fields

| Tool | Parameter | Notes |
|------|-----------|-------|
| `register_member` | `password` | SSH password for remote member registration |
| `update_member` | `password` | SSH password update |
| `provision_llm_auth` | `api_key` | Provider API key |
| `provision_vcs_auth` | `token`, `api_token` | GitHub PAT / Azure DevOps PAT, Bitbucket API token |
| `setup_git_app` | `private_key_path` | If the resolved value starts with `-----BEGIN`, it is used as PEM content directly |
| `execute_command` | `command`, `restart_command` | Resolved server-side, then replaced by `[REDACTED]` in the output (the secret name is never shown) |

`execute_prompt` deliberately does NOT resolve these tokens: a prompt
containing `{{secret.NAME}}` is rejected outright, since secrets must never
reach an LLM prompt. Use `execute_command` instead.

> **WARNING**: `{{secret.NAME}}` only resolves in the fields listed above. Using it in any other parameter (e.g. a prompt, a path field) passes the literal string through - the secret is NOT injected.

---

## Behavior notes


- Without `-y`, `secret --set` needs a terminal: with no terminal it exits 1 before reading any value. Piped or headless runs must pass `-y`.
- A waiting request can refuse a delivered value, for example a session value for a name that has a persistent record. Nothing is stored; the CLI prints `[FAIL] <reason>` and exits 1, pausing for Enter only when the server launched it (`--launched-by-server`). If the terminal is then closed, the waiting tool reports the refusal rather than `cancelled`. Any other `ok:false` answer is a refusal too: the CLI does not fall back to storing locally. Only `no_pending` (nothing waiting for the name) lets it store locally.
- Delivery and storage: with no request waiting for NAME, `apra-fleet secret --set NAME` stores the value persistently. With one waiting, the value goes to that request; the CLI also stores it only when `--persist` is typed and the request does not store it itself, and otherwise says it was not stored. `--persist:false` only delivers: with nothing waiting it exits 1 and stores nothing. The `apra-fleet secret --set` window the server opens for a waiting request (`--launched-by-server`) never stores the value itself.
- `credential_store_set` **blocks** - when called, the tool opens an OOB terminal and waits synchronously for the user to enter the secret. It does not return a "Waiting..." intermediate status or require a second call. On success it returns `[OK] NAME stored [session/persistent]. Use {{secret.NAME}} in commands.`
- A value typed with `apra-fleet secret --set NAME` while `credential_store_set` waits for NAME goes to that call, which stores it with its own tier, policy, members and expiry. Flags typed on the command do not change them, and the command says so; `apra-fleet secret --update NAME` changes them afterwards. `register_member` stores a new secret with policy `deny`, persistently unless the command said `--persist:false`.
- Failed resolution is always explicit - the tool returns an error and aborts. No silent pass-through of the token string.
- The server and `secret` CLI processes change `credentials.json` one at a time: each change holds `credentials.json.lock` next to it. A writer waits up to 10 seconds for another, then fails naming the lock file. A lock left by a process that is gone, or older than 30 seconds, is taken over.

## CI / Non-Interactive Usage

For CI pipelines or scripts where interactive input is unavailable, use the `-y` flag with `apra-fleet secret --set` to read the value from stdin instead of opening an OOB terminal:

```bash
# Store a secret non-interactively (value from stdin)
echo "$TOKEN" | apra-fleet secret --set github_pat -y

# Pipe from a file or command substitution
cat ~/.token | apra-fleet secret --set deploy_key -y
```

The `-y` flag bypasses OOB terminal launch entirely - the value is read from stdin and stored directly. This is safe in CI because stdin is already a controlled, non-LLM channel. The same success message is returned: `[OK] github_pat stored [persistent]. Use {{secret.github_pat}} in commands.`

## Cloud secrets on a joined device

A device joined to the cloud (`apra-fleet join`) can also resolve `{{secret.NAME}}` from the
workspace secrets the cloud attaches to it. The switch for this is in the fleet `config.json`:

```json
{ "cloud": { "deviceSync": true } }
```

Both conditions are needed: joined AND `cloud.deviceSync` true. Otherwise the server gets no
secrets from the cloud and resolves them from the local store only.

- **`apra-fleet join` switches it on** when `config.json` does not say anything about it. `false` stays
  `false`: somebody switched it off here, and join says so. A `config.json` that is damaged, has comments or
  is write protected is not changed: the computer is joined, and join says that the sync is not on, and why.
- **`apra-fleet cloud sync on`, `off` and `status`** switch it and show it. A computer that joined with
  the switch absent stays without the sync until one of the two commands switches it on.
- **On needs no restart.** A running server starts the sync at its next accepted heartbeat, within
  about 2 minutes. Sprints go on: secrets are used as before until the server has the whole list from the
  cloud with every value and its members are linked, and only then do the cloud's rules apply. If
  that does not work, the server stays as it was without the sync, says so in the fleet log and to
  the console (`device_sync_failed` with the reason), and tries again at intervals that grow from 2 to 30 minutes.
  The same holds when a file that it needs cannot be read at that moment (the cloud credential, `config.json`, the member
  registry, the upload state or the list of detached secrets).
- **Off ends every upload at once:** no secret, member, repository, backlog or sprint goes up any more, and no
  local copy is removed. A start that is under way does not complete. A sync that runs already goes on in one
  direction until `apra-fleet restart` (do this when no sprint runs): the secrets of the workspace stay in use and
  up to date, and sprint and member orders from the console are still carried out and reported. That holds also after another
  `apra-fleet join`, then with the workspace joined last. Switched on again before the restart, what waited goes
  up within about 2 minutes.

If both conditions hold when the server starts but the sync cannot load or start, the server runs without it and refuses
every `{{secret.NAME}}`, local ones included, and every static secret used as the KB token: the
policy the cloud sets for a name is then unknown, so it is never guessed. (A live secret used as
the KB token, or to give a member its KB access with `provision_kb_auth`, still works: the cloud
never overrides those.) The refusal and one fleet log line say so. Fix the cause and restart, or turn
`cloud.deviceSync` off and restart to use the local secrets. A device that has not joined, or has
the switch off, is not affected by any failure in the cloud code.

- The heartbeat of a joined device (with or without `cloud.deviceSync`) carries facts about the
  computer, its health, the member orders that it takes and, with `cloud.deviceSync` on and a main folder
  set, the full path of that folder (see **Member orders** below), and `memberStatus`: for each member of this device that is linked to a cloud
  member, `busy`, `idle` or `unknown` under the cloud's member id. It is read from what the server
  already holds; no member is asked. `idle` is said only when this server saw a command or a file
  transfer of its own on the member end and nothing runs there; a member that it ran none on since
  it started, and one it started a `long_running` task on, is `unknown`. It does not see another
  program that uses the member, nor a task that an earlier server left running. A device that has
  not joined sends nothing.

- The cloud never pushes. It keeps a change marker for each device and moves it whenever what the
  device is given changes. The server reads it from its cloud heartbeat (every 2 minutes) and from
  the answer to a websocket ping (at every connect and every 5 minutes, or every `pingIntervalSec`
  from the heartbeat reply or a ping's answer when the cloud sends it, kept within 15 to 540 seconds), and pulls the list of
  attached secrets when the marker differs from the last one it handled, after a random wait of up
  to 30 seconds. It also pulls at start, and every 25 to 35 minutes whatever the marker says. A
  cloud that answers 429 is retried after a growing wait (5 seconds, doubling, at most 5 minutes).
  Each of these (a marker change, the periodic pull, a 429 wait) is one line in the fleet log.
- Which of these the server uses is what the cloud offers in its heartbeat reply (its channel
  list, or else its `wsUrl` and `pingIntervalSec`). The websocket address comes only from that
  reply, so the websocket opens after the first good heartbeat, and not at all when the cloud offers
  none (one fleet log line says so). The server keeps its choice until the cloud publishes a new
  revision of the list, the device credential changes, or the server restarts.
- `cloud.changeChannel` in `config.json` can only narrow what the cloud offers: `"ws"` (the
  websocket ping only), `"heartbeat"` (the cloud heartbeat only, no websocket) or `"both"` (the
  default). Any other value is reported in the fleet log and the default is used.
- Backlog snapshots for the cloud beads viewer ride on the same sync. The heartbeat reply and the
  websocket answer also carry a beads marker; when it moves, and with each periodic pull, the
  server asks which projects this device supervises (by cloud project id), runs `bd export` in the
  work folder of the local member linked to that project's supervisor member (through the member's
  own shell, after `bd dolt pull`), keeps only the project's prefix, replaces known secret values
  (also member passwords, provider keys and environment values; one that is an ordinary word of 8 letters or more, such as
  a database password `postgres`, hides that word everywhere) and token shapes with `[redacted]` on a best-effort basis, and uploads the gzipped snapshot
  through a short-lived upload link. Secrets do not belong in beads: the replacement can miss one
  (for example a value the server cannot read, a value under 8 characters, or one stored or
  changed around the time of the export), and what it misses is uploaded in clear text. It uploads only when the content changed AND at least `cloud.beadsMinUploadIntervalSec` seconds
  (default 60, kept within 15 to 3600) passed since the last upload; an unchanged backlog is never
  uploaded again. The upload link is never logged. Memories (`bd remember`) are never exported.
  The first export waits for the first complete pull of the cloud secrets. bd must match the
  pinned version. A request for a new backlog (seed) is not run by this version: it is reported
  as `unsupported`. When the workspace does not know the prefix of a project's backlog yet, the server
  reads it with `bd config get issue_prefix` in the same work folder and sends that prefix, nothing
  else bd prints; join and heartbeat facts say that this device does so
  (`attributes.beadsPrefix`). If another project already has the prefix, or bd has none that is
  usable, nothing uploads and it is tried again at each later pass. A backlog without any issue uploads as empty when bd's own
  prefix is exactly the project's. If the snapshot code cannot load, only the snapshots stop (one fleet log
  line); secrets still resolve.
- A project whose supervisor member works in the clone of this computer's running supervisor is
  read from the supervisor's backlog export instead, and the server runs no bd for it. While cloud
  device sync runs, the server keeps a switch file `cloud-outbox.on` and an owner-only folder
  `cloud-outbox/` in the supervisor's data folder (`FLEET_SE_DATA_DIR`, default
  `~/.apra-fleet-se`): the cloud outbox, through which the supervisor hands files to the server.
  The supervisor writes `cloud-outbox/backlog/<clone key>.jsonl`, a full `bd export` (issues only)
  with a first header line (clone folder, export time, when the clone was last confirmed current,
  remote tip, bd version, issue prefix), to a temporary name and then renamed. It writes it a few
  seconds after each sprint push (the release of the dolt push mutex) when the backlog changed, once
  more when a sprint ends, and when the server's normal pass asks for it; a round that finds the
  beads lock or its view busy is tried again with a backoff up to 5 minutes until it is written,
  and an export stopped at 60 seconds pauses the exports as described below. The server watches the
  folder (a few seconds of debounce) and uploads a new file at once, and also looks at it at each
  normal pass. Setup, version, prefix, remote tip and freshness come from the header. Without a
  running supervisor, or without a file of that clone, the project is read with bd as described
  here; so it is when the supervisor does not answer a normal pass's request or answers for another
  clone (a busy or paused supervisor still leaves a recent file in use), when the export was last confirmed more than 15 minutes ago or 15 minutes before the
  supervisor's own view, or when it holds no issue with the project's prefix (each logged once). When device sync ends (the computer left the workspace, or `cloud.deviceSync` is off) the
  switch and then the folder are removed, and the supervisor writes nothing; without the switch it
  never writes a file. A sprint's backlog commands wait for a running export (bd waits on its lock)
  and then go on; the export is stopped after 60 seconds, and a sprint launch or push check waits
  for it at most about 75 seconds. A changed bd version rewrites the export at the next requested
  round.
- No bd command of the cloud starts in a clone that a sprint uses, whatever asked for it: bd holds
  the beads lock while it runs, and a sprint fails when another process holds that lock for long.
  A clone is one work folder on one machine, with every member registered on it. A sprint is seen in
  a sprint lock of this computer (supervisor or command line), in a sprint that the supervisor does
  not list as over, or in a member reservation at this server. The clone is in use when one of them
  names one of its members. A sprint with a lock or a listing also counts when one of the clone's
  members is unreservable, and every clone counts for one that the supervisor does not list (its
  role map can name members that nothing else shows). The supervisor's backlog member, which no
  sprint lists, is in use during any sprint, also one seen by a reservation only. A clone is also
  left alone while this can not be told.
- For a project read with bd, a pass that a sprint held back is not made up for, and the end of a sprint starts none: the
  backlog moves at the next periodic pull (every 25 to 35 minutes) or change marker, and so does a
  setup or a refresh asked in the console meanwhile. After the last sprint ended the cloud's backlog
  is therefore usually up to about 35 minutes old. It gets older while every pull finds a sprint
  running or the clone's state can not be told (no limit), while a reservation or a listed sprint
  with nothing behind it still counts (one day), and after a stopped export (its pause, up to 6
  hours, during which the project's whole pass is left out).
- A lock does not count when its process is dead or runs another program by its command line, or
  when it is from before the last start of the computer; nor does a listed sprint whose process is
  gone. A reservation, or a listed sprint without a process id, with nothing else behind it counts
  for one day, counted again after a restart of the server. A sprint run from another computer is
  not seen, except by its reservation at this server. A command line run takes its lock only after
  its own start-up checks, and the supervisor lists a sprint only once it is launched: a cloud
  command can run beside those first beads commands. A launch from the dashboard pulls the
  supervisor's clone first and is refused when a cloud command holds that lock for longer than the
  launch waits; launch again.
- A command that already runs when a sprint starts goes on, and no further one starts. `bd export`
  is stopped after 60 seconds, so that a sprint's own `bd dolt pull` or push that waits for it goes
  on. A stopped export is reported as `upload_failed` and not run again for 5 minutes, then for
  pauses that double up to 6 hours (a refresh or a new request from the console ends the pause).
  `bd dolt pull` and `bd bootstrap` write, so they have no such limit (only the 10 minutes without
  output that stop any of them): on Linux and macOS a sprint that starts while one of them takes
  longer than about 70 seconds more can fail on the held lock; on Windows it waits.
- Sprint views show the fleet-sprint runs of this device in the cloud. The server reads them from this
  user's running supervisor over its local HTTP API (GET only, every 15 seconds, and only while a
  project this device supervises has a known prefix or a sprint already shown has not ended). It
  sends a sprint that it saw running and whose backlog is that of exactly one such project: the same
  prefix AND the same git repository. The sprint's beads `sync.remote` (else the git remote of its
  checkout) is compared with the project's backlog repository, in any of the ssh and https
  spellings. With no match, or when one of the two is not known, nothing of the sprint is sent and
  the fleet log says why once. A small state row goes on a change (at most every 15 seconds, and
  every 5 minutes without one) and the details at most every 60 seconds.
  - Sent: the state, step, cycle, times, cost, branch names, goal, result and pull request link; ids,
    titles, types, priorities, states, dependencies and order of the beads, and the ids the sprint
    was started with; per prompt its member, model tier, role, duration, tokens, cost, outcome and
    length of the reply; that a prompt or a command failed, when and on which member; open questions
    with their options, recommendation and recorded answer; member names (also of members on other
    machines), their LLM provider and what to fix on them; how often knowledge and code tools were
    used.
  - In the state row and the run details the final review is the one reply whose own texts are sent (sprint texts,
    below, hold every reply): the newest final review of a run,
    as `finalReview` in the run details (never in the state row or a push message). It holds
    `result` (approved or failed, by the engine's verdict only; null when the sprint ended before the
    engine decided, with `forced` saying so), `at`, the reviewer's `notes`, `reopened` (item id and reason),
    `newItems` (title and priority) and, when the reviewer gave one, `mergeAssessment`. When the
    engine failed a sprint that the reviewer passed, `forced` holds one fixed sentence that says
    why; when the engine made the verdict without any answer, `made` is `engine` and `notes` is
    null. The reviewer's `merge_assessment.recommendation` is left out when it does not fit the
    result. `reopened` and `newItems` are what the reviewer asked for: the engine leaves a reopen
    out (an item below the sprint's goal) or may fail to file a finding. `notes` is cut at 8000
    characters, other texts at 500, each list at 50 entries, and `truncated` says so.
  - **The final review's texts are free text and can quote commands, error messages, file contents
    and item descriptions.** What is replaced in them is best effort only. Local absolute paths
    become `[path]` for drive letters, network shares, `file:` URLs, home folders and common Unix,
    container and CI roots (`/home`, `/opt`, `/app`, `/__w`, `/nix` and the like); a path under
    another root stays, as do paths relative to a repository and, after a space in the last name of a
    Windows path, a word that starts in lower case.
  - A sprint that ended without a confirmed pull request says why with one fixed sentence. The publish
    step is `part_not_run` only where it is certain that none was opened, and has no result where one
    may exist. An aborted sprint gives no reason.
  - Titles, names, questions and the final review's texts go through the same best-effort replacement as a snapshot, and e-mail
    addresses, home folders, private network addresses and this OS user's name are replaced too. Of a
    text that was cut, the last word is left out, and so is an end that is the beginning of a known
    secret (from 6 characters on).
  - Never sent in the state row or the run details: prompts, any other reply or note, commands, logs,
    error texts, bead descriptions, file contents and work folders (apart from what the final review's
    own texts quote, above). Prompts, replies and the log go only as sprint texts, below. A streak is shown as given out as a whole, never which bead in it is being
    worked on.
  - The last state of an ended sprint is kept in `cloud-sprint-views.json` in the data dir until the
    cloud took it, for at most 30 days. It is sent also after a restart of the server and when no
    supervisor runs any more. A sprint and the supervisor never wait for this, and a failure of it
    costs the sprint views only.
- Sprint texts: the complete prompt of every fleet-sprint dispatch (of a text over 10 MB the beginning and the end; the task text and, filled in by
  the server, the text of the role and the sentence the member's agent is started with), its raw reply
  before it is parsed, and the sprint's own log (of a line over 4,000
  characters the beginning and the end). Recorded only while all three hold: this computer is
  joined, `cloud.deviceSync` is on, and the workspace's owner turned sprint texts on in the cloud
  (`sprintTexts` in the heartbeat answer; missing means off). Otherwise there is no switch file, no
  recorded text and no upload, and a sprint does no extra work but one cached file check a second.
  - The server keeps the cloud's word as `cloud-sprint-texts.on` in the data dir. While it exists, a
    sprint launched by the supervisor appends to `cloud-sprint-texts/<sprint>/`: one file per prompt
    (`<n>.jsonl`, a line when it is sent and one when it ended, also on a failure, stop or timeout),
    `log.jsonl` and `seq`, the last number given. Readable by this user only: the folder is
    0700 on Linux and macOS, and on Windows its ACL grants only this user (inherited by its files). When that can not be
    set, nothing is recorded. The file stays while the fleet server is stopped, so sprints go on recording then; the
    server sends or deletes that at its next start. A text that cannot be written is left out, and the sprint's output says so once. A direct command-line launch records nothing.
  - Each prompt has a number from 1, unique in its sprint; a retry or a schema repair is a new prompt.
    The numbers are in the run details (`prompts` of an activity row), with `logParts`, the count of
    log parts begun; one that was dropped (below) is counted but not in the cloud.
  - Before a text leaves, the secret values of 8 characters or more that this computer knows and the usual shapes of keys and tokens become
    `[removed]`. A value is found as it is and in any mix of backslash escapes (as in JSON, five deep),
    percent escapes and HTML entities (three deep each, at most six in all), broken over lines, quoted for a shell, and in base64 or hex.
    Known are: the secrets stored here, those of the cloud and the tokens of live secrets; SSH passwords,
    provider keys and access secrets kept for members; this computer's cloud credential, its own access
    secret, signing key and encryption key; the KB tokens kept in the data dir; the SSH keys and the GitHub App key in the
    data dir; the provider keys in `~/.apra-fleet/env`; and the server's environment variables of 8 characters or more
    with the name of a secret (`*TOKEN*`, `*API_KEY*`, `*SECRET*`, `*PASSWORD*` and the like). When they, or the key
    they are encrypted with, cannot be read, no text is sent until they can. A value that is replaced or deleted is still looked for while
    recorded texts wait. After a server restart it no longer can be, nor can a value that was only in
    memory (a session secret, a live token: with one, each restart during
    a sprint costs this): the texts of the sprints that waited while it was known are then deleted, with a log line
    for each sprint, and a reply that was still to come is not sent. Other sprints keep theirs. When `cloud-sprint-texts.json`, which
    records this, is missing or cannot be read at the start, all texts that waited are deleted. Environment
    values are never stored: `cloud-sprint-texts.json` holds a keyed one-way fingerprint of each, to tell after a
    restart whether it is still the same. Texts are recorded before
    secrets are filled in, so a prompt holds `{{secret.NAME}}`, not the value.
  - This is best effort. Sent in clear text, unless it has the shape of a known key or token: a value
    under 8 characters; a stored value of this computer other than a cloud secret that is damaged;
    one that another process stored and removed again within a minute; a value in another form (encrypted,
    compressed, reversed, octal escapes, or cut in pieces);
    and any secret this server does not keep: the sign-ins
    of provider command lines and of git on this computer or a member, tokens given to a tool as plain
    text, a KB token file outside the data dir, the gateway's own secrets, and what nobody declared.
    When a cloud secret goes before this computer could decrypt it, the texts that wait are deleted.
    A text that would take too much work to check (source code or HTML of more than about 2 MB, or many kinds of escapes in each other) is not
    sent: a short note stands in its place, and the server logs it once for each sprint. **Names, e-mail addresses, folder names and the
    project's source code that prompts and replies quote are sent as they are.**
  - The text of the role is the one the member has installed: the server compares the hash of the
    member's role file with its own (one look per member and version an hour, local members in this
    user's home, remote ones over their connection) and sends its own text when they match, the
    member's file when not, and none when it cannot tell. This never delays a dispatch.
  - When the cloud answers that the project's supervisor generation changed, the server reads the
    project list again and sends with the new one; when this computer no longer supervises the
    project, that sprint's recorded texts are deleted at once.
  - A prompt is uploaded when it is sent and again when it ended, then its file is deleted. The log
    goes in numbered parts: a part is closed at 5,000 lines or 2,000,000 bytes and never changes again;
    the open part is sent at most every 60 seconds and at the end; at most 100 parts. Lines written
    within a minute after the end still go. Upload
    state is kept in `cloud-sprint-texts.json`.
  - Failures never touch the sprint: a text that cannot be uploaded is tried again with growing waits
    and dropped, with one log line, 7 days after the sprint ended. Over the cloud's daily allowance a
    text is dropped (one log line a day). When the cloud turns texts off, or refuses texts of a sprint,
    the recorded texts are deleted (on every off word, and again before texts turn back on, so what a
    sprint wrote in the second before it saw the switch go is never sent), and so they are when this
    computer leaves the workspace, its
    credential is refused for good, or it is joined to another one (the switch file names the device and workspace it is for). When the server
    starts without cloud device sync, the switch and every recorded text are removed. Recorded files
    never stay longer than 7 days after a sprint's last write, uploaded or not: they are looked over
    when the server starts and every 10 minutes, also while no sprint is shown in the cloud. Only the
    number counter of a sprint stays up to 30 days.
- The cloud's policy applies only in a running HTTP server, and only after its first pull. The
  stdio server and the CLI never contact the cloud for secrets: a local secret resolves there with
  its own local policy, even where the cloud's is stricter, and a cloud-only secret is not found.
  After a restart the HTTP server uses the stored cloud secrets and their policies from the start;
  only a computer that has never had a list from its workspace resolves local secrets until the
  first pull.
- **Stored on the computer.** The cloud secrets of this computer, with their policy, member scope and
  expiry, are kept in `cloud-secrets.json` next to `credentials.json`: readable by this user only, the
  values encrypted with the same key. So they can be used after a restart and without a connection,
  until they expire. A secret that was given to this computer as **temporary** is kept in memory only:
  after a restart without a connection it cannot be used until the cloud is reached. Changing it from
  stored to temporary in the cloud deletes the stored value at the next pull; changing it back stores
  it. Neither ends the use that runs. The file is not made to be copied: on another computer, or
  after a join to another workspace, it is not used and is deleted.
- **Without a connection** the last known rules stay in force: policy, members, expiry (an expired
  secret is refused at once) and what was deleted here. What was withdrawn in the cloud meanwhile
  is learned at the next contact.
- **If the file cannot be stored** (the disk is full, or the folder takes no file permissions), the list
  is kept in it without the values: names, policy, members and expiry. After a restart without a
  connection the local secrets work within these limits, and a cloud secret says that its value
  could not be stored. Storing is tried again after a minute, then at growing intervals.
- **If the file is damaged**, no secret is used after a start, local ones included, until the cloud has
  sent its list again: the rules it held are unknown. The refusal, `credential_store_list` and the fleet
  log say so. Turning `cloud.deviceSync` off ends this too, but it also removes the git sign-ins made from cloud
  secrets from the members.
- **If the cloud credential of this computer cannot be read** when the server starts (`hub-credentials.json`
  is there but damaged or not readable), the sync cannot start and the cloud's rules are unknown: no secret
  is used, local ones included, until the file can be read and the sync has started with it, or until a restart
  with `cloud.deviceSync` off. `apra-fleet join` with a new key writes a new file; no restart is needed then. The
  fleet log names the file.
- **When the cloud refuses this computer** (its own 401, for example after the computer was revoked),
  the cloud secrets are held back at once and the cloud is asked again after 5 minutes. If it refuses
  again, they are deleted and the git sign-ins made from them are removed. When a heartbeat is accepted
  again after that, the secrets are pulled again without a restart (while the pulls are still refused, at
  intervals that grow to 30 minutes); removed git sign-ins stay removed until `provision_vcs_auth` sets
  them up again. A computer that was revoked or deleted must join again. Any other failure (403, 429, 5xx, the page of a proxy, no connection) deletes nothing.
  The heartbeat that keeps this computer online in the cloud goes on trying as well, at intervals that grow to
  30 minutes, and at once when the cloud accepts the computer again.
- **Leaving the workspace, or `cloud.deviceSync` off** (after the restart it needs), deletes the file and removes
  the git sign-ins made from cloud secrets. Off means that `config.json` can be read and does not turn it on: a
  missing or damaged `config.json` stops the sync, but deletes nothing.
- A name in both places resolves to the newer one (the cloud's last update against the time the
  local value was set). A newer cloud value never loosens a limit: its network policy is the
  stricter of the local secret's and the cloud's (deny over confirm over allow) and its allowed
  members are those in both. With no local secret the cloud's alone apply. The device runs allow
  or deny; an effective confirm runs as allow with the warning given for secrets stored with the
  removed confirm policy.
- The cloud's side comes with the list of attached secrets: the policy saved in the dashboard
  (none sent, or a value the device does not know: deny, reported in the fleet log), and the member
  scope. A secret linked to the device may be used by every member; one that reaches the device only
  through members may be used by those members only (none when the list is empty, and none when the
  cloud sends no scope). A dashboard edit takes effect at the next pull, without a restart.
- Output redaction covers cloud values the same as local ones.
- Cloud secrets work in every field listed under [Supported Fields](#supported-fields), in the KB
  provider and in `send_email`, like local ones. `credential_store_update` refuses them: change them in
  the cloud console.
- **Git sign-ins** made with `provision_vcs_auth` from a cloud secret follow it. The secret must be the
  whole value of the field. A new value is written on the member again. When the secret is withdrawn,
  deleted, expired or no longer shared with that member, the sign-in is no longer used from that
  moment, and its file on the member is removed. A member that cannot be reached is tried again until
  it worked, also after a restart; the fleet log and `member_detail` (`removalPending`) name it. A
  removal that has begun is finished even if the secret comes back: provision the member again then.
  A new value counts as written only once the member confirmed it. One that cannot be written (a line
  break in it, or on a Windows member a character that is no plain ASCII) is not sent: the old sign-in stays, the log names
  the secret, and the next version is tried.
  `remove_member` removes these sign-ins too, on a local member as well, and names those it could not
  remove. When `update_member` points a member at another host, port or user, they are taken off the old one
  first and must be provisioned again; one that could not be removed there is removed at the new address when
  its file is there (the same computer), else the answer names it. `revoke_vcs_auth` reports a failure and
  keeps the record while the file is still there. Only sign-ins made from that cloud secret are touched, never one made by hand, from a local
  secret or by the GitHub App. The `gh` command line is not logged in with a cloud secret, whatever `gh_login`
  says: that login is shared by the whole user account and could not be taken back for one member.
- **Other copies** made from a cloud secret (the SSH password of a member, a provisioned AI key or KB
  token, a GitHub App key) are not changed or removed with it. The fleet log names each one once
  when its secret gets a new value or is withdrawn. This is the exception to
  "in memory only": as with a local secret stored without `--persist`, the copy that `register_member`,
  `update_member`, `provision_llm_auth` or `setup_git_app` makes of a temporary secret is on a disk: a password encrypted in the registry, the AI key or KB token on the member, the GitHub App
  key as a file in the data folder.
- Only static cloud secrets are resolved on the device; pooled and live cloud secrets are listed, and
  using one says that it is not usable on this computer yet.
- Removal: a secret deleted or detached in the cloud stops resolving here. Deleting a cloud secret's
  name on the device (`credential_store_delete`, `apra-fleet secret --delete`) detaches it from this
  device only; the cloud copy stays. Deleting a local secret also detaches a cloud secret of the
  same name, so neither resolves here afterwards. `apra-fleet secret --delete` cannot see the cloud
  secrets: a name with no local secret is reported as not found; use `credential_store_delete`
  for a cloud-only name. The detached ids (no values) are kept in
  `cloud-detached-secrets.json` next to `credentials.json`.

### Upload to the workspace

With the same two conditions, the server also uploads this device's local secrets, members and
repositories to the workspace while it is unlocked in the cloud dashboard. The upload runs after each
pull. A secret, member or repository that is new or changed on this computer starts one within about a
minute (not while the workspace is locked: an unlock starts one).

**While the workspace is locked** no secret, no member, no new name of a member and no repository is
sent; they stay local until the unlock. Each pass that has something to send first reads from the
workspace whether it is unlocked and until when, and reads it again when the answer is older than 5
seconds. If the cloud does not say, or it cannot be read, a secret value stays local (the fleet log says so
once), while members, names and repositories are sent and the cloud decides. A lock set in those few
seconds is noticed by the cloud, which refuses the write and stores nothing. The lock holds back
nothing else: the heartbeat, the backlog, and the state, cost and results of sprints of a
project supervised from here go up all the same, with the names of the members, and links and renames made in the
workspace still arrive.

- Persistent static secrets upload with their network policy, allowed members and expiry. The
  local copy is then removed, but only after the cloud copy was read back by its id and matched,
  and only if the local secret was not changed meanwhile. Any failure keeps the local copy.
  Afterwards the secret resolves from the cloud with the policy and members it was uploaded with.
- These stay local and are reported once in the fleet log: session secrets, live secrets,
  secrets a live secret uses, secrets an orchestrator push stored, expired secrets, values over
  4096 bytes, and secrets whose allowed members include a member that is not in the workspace from
  this device (or more than 20 members).
- A cloud secret of the same name that this device did not upload wins: the local copy stays and
  nothing is written. A newer local value of a secret this device uploaded updates the cloud copy,
  unless the owner turned off device updates for it (reported in the fleet log).
- A same-named cloud secret found when uploading (the cloud answers that this device already holds
  one) wins and is never updated from this device; the local copy is removed only if that cloud
  copy reads back equal, and the local limits stay recorded for it.
- Members that run on this device (not SSH members) and repository URLs from members'
  `git_repos` upload once; both stay on the device. Only the location of a URL is sent: any user
  name, password, query or fragment is removed. Bare `owner/repo` entries do not upload.
- Members are matched by id, never by name. A member's cloud id is stored on its local record
  (from the cloud's answer when it is added) and cloud member scope follows that id, so renaming
  a member on this device keeps its cloud secrets. A removed member's id names nobody, and a new
  member that takes an old name is another member.
- Member renames go both ways, by cloud id. A local rename of a linked member renames it in the
  workspace too (while the workspace is locked it waits for the unlock). If the workspace refuses
  the name (another member has it, or the member is a project supervisor, holds a reservation or
  is named by an open workflow), the local name stays, the fleet log says why, and it is not sent
  again until the member is renamed again. A rename in the dashboard is applied to the local
  member at the next change, and is not sent back. Nothing changes here, and the fleet log says
  why, if another registered member already has that name, or if the old or the new name is in
  a local secret's `members` limit (local limits name members, so the rename would move that
  secret to another member; rename the member with `update_member` instead). If the workspace
  stores a renamed member under another spelling, that spelling is applied here too. When both sides change at once, the later
  write in the workspace wins.
- A member the workspace already has on this device is not added again: its cloud id is looked
  up in the workspace's member list among this device's members with the same work folder (never
  by name). The list is read again after a pull the change marker or the periodic pull started.
  If none matches, more than one does, the match is already linked to another local member, or
  several local members share that work folder, the member stays unlinked and cloud secrets scoped
  to members are denied to it (reported once in the fleet log). Members linked before ids were
  stored on the member get the link from `cloud-upload-state.json` at the next pull, with no
  request; a cloud id that several local members claim links none of them (reported).
- With `cloud.deviceSync` on and no server running, `apra-fleet join` links the workspace's default member to the one
  local member in the default member folder right away (several there: none, said at join). Otherwise
  it is linked at the sync: before a local member is sent, it is
  linked to this device's default member when that is the only cloud member of this device in its
  work folder and no other local member uses the folder. If the member list cannot be read, a
  member in the default member folder waits for the next pull instead of being sent.
- `cloud-upload-state.json` records the device and workspace it belongs to; after a re-join to
  another device or workspace the upload starts over from an empty state.
- A re-join while an upload is running stops it: nothing more is sent to the earlier workspace, no
  further local secret is removed, and the server pulls with the new credential right after.
- A secret is held by its cloud id; its name is only the alias a `{{secret.NAME}}` placeholder
  resolves. A rename in the dashboard changes only the alias here: the value and the limits
  recorded at upload stay. Two cloud secrets of one name for this device resolve neither and are
  reported in the fleet log.
- A repository is created or found by its URL once (the workspace answers with the existing one
  for a URL it has); its cloud id is kept, and another spelling of the same URL is not sent again.
- A migrated secret's policy and members can only get stricter on this device. When a local value
  is newer than the cloud copy, the local value is used with its own policy.
- Once migrated, a secret lives only in the cloud: turning `cloud.deviceSync` off or leaving the
  workspace stops it resolving here until it is set again locally.
- `credential_store_list` shows the cloud secrets of this device after the local ones, with `scope: "cloud"`,
  their policy, members and expiry, never the value. When a local secret has the same name, both have `wins`
  (`cloud` or `local`): the one a placeholder uses. `temporary: true` marks one that is kept in memory only.
  `unavailable` says why a secret cannot be used now.
- What was uploaded (ids, names and policies, never a value) is kept in `cloud-upload-state.json`
  next to `credentials.json`, so an interrupted upload resumes without a second copy. If that file
  exists but cannot be read, no cloud secret resolves and nothing is uploaded until it reads again.
  Fix or restore the file named in the fleet log; it is read again at the next pull (or restart
  the server). Removing it also recovers, but forgets the policies and
  members of migrated secrets, which then resolve with the cloud's policy and scope alone.

### Signed cloud commands

With `cloud.deviceSync` on, the device keeps the cloud's command-signing public keys so it can
verify signed cloud-to-device commands (`src/services/cloud-command-verify.ts`). No live command
is received. Sprint orders are: see the end of this section.

- The keys of the `apra-fleet join` reply are pinned in `cloud-command-keys.json` in the data dir,
  bound to the joined device and workspace (not in the secret store, not in the credential file).
  A bootstrap reply read with the device credential replaces them only when its list holds at least
  one valid key; a stored key that list omits is dropped. A reply without the list, or with an
  empty or all-invalid list, leaves the stored keys alone (there is no revoke-all). A key whose id
  does not match its public key, or that is not ES256 on P-256, is ignored.
- A command signed with a key the device does not hold makes the device re-read bootstrap once
  (with the device credential) and verify again; at most one such re-read per 10 minutes.
- A command is refused with one code, the first check that fails, in the cloud contract's order:
  `malformed`, `unknown_kid`, `bad_signature`, `wrong_command_id` (the message id is not the one
  computed from the signed command), `wrong_workspace`, `wrong_device`,
  `unknown_project`, `stale_generation`, `clock_skew` (more than 60 s ahead), `expired` (more
  than 60 s past), `expiry_too_long` (over 5 minutes), `replay_store_unavailable`, `replay`,
  `unknown_command`, `unsupported_version`, `bad_args`. A refused command is never run. The fleet log shows only the
  code, the request id and the command name.
- Accepted nonces are written to `cloud-command-nonces.json` before the command runs and kept
  until the command's expiry plus 60 s, so a restart does not reopen a replay window. If that file
  exists but cannot be read, or a nonce cannot be written, commands are refused as
  `replay_store_unavailable` (for 7 minutes after an unreadable file is found, after which no lost
  nonce can still be valid and the file is rewritten).
- With `cloud.deviceSync` off, no key is kept and nothing is written.

**Sprint orders.** An order to start or stop a sprint is signed like a command, waits in the cloud
until the device fetches it, and is valid for hours. A computer takes orders when it is joined,
`cloud.deviceSync` is on, and its supervisor runs with the supervisor member of a project of the
cloud as its backlog member. Its heartbeat says so. Sprints that are started, stopped or resumed on
the computer itself work the same with and without orders, and the cloud never ends one of them.

- **Start.** Every field is checked again on the device: the members must be registered here and
  linked to the cloud, their work folders must be clones of the ordered repository, and the branch
  must be a plain name (not `origin/x`, `heads/x` or `refs/...`) and not the default branch. Then the set-up check of the supervisor runs. The sprint is started
  through the supervisor and has the id `cloud-<order id>`. One order starts at most one sprint, also
  when the server, the supervisor or the connection fails in between.
- **A start waits** while something may pass, for example: `member_busy` (another sprint or prompt works on a
  member), `item_in_use`, `supervisor_off`, `supervisor_other` (it runs for another member),
  `member_offline`, `origin_missing`, or `run.blocked` from the cloud. It also waits with
  `repository_unreadable` while a member cannot ask the repository for the base branch and the sprint
  certainly cannot renew its access itself; an expired token for a GitHub address does not hold a
  start back when this server has a GitHub App. Whether the App may use that repository is not asked
  here: when it may not, the sprint ends early. A start on the computer itself only warns about that.
  It waits with `default_branch_unknown` when nothing says that the ordered branch is not the default
  one: the member of the supervisor cannot ask the repository, no GitHub App of this server answers
  for it, its clone has no `origin/HEAD`, and that clone has the ordered branch from an earlier fetch
  or does not fetch every branch. An answer that is not understood counts as none. That ends when the
  git access of this member works again. When only the clone can be asked, its answer may be old: a
  default branch that was renamed is not noticed when it was renamed after the last fetch, or when
  `origin/HEAD` still names the old one (`git fetch` does not change it; `git remote set-head origin -a`
  does). It is
  refused with a code when the reason stays. A waiting start is looked at in full more and more
  rarely, at least every 5 minutes, and at once when something it may wait for has changed. A sprint
  that is started on this computer in the meantime goes first.
- **The reason goes to the cloud** as a code, a text for people and the cloud ids of the members it is
  about; several problems are in one text of at most 500 characters. The text may name members, items, sprints,
  tools, versions, this computer and names of files, and a process number after a stop or with
  `leftover_not_ended`. An address, a folder, the output of a command or a secret stays here: a
  finding of the set-up check that may hold one is sent with a fixed text, and the fleet log has the
  whole of it. The same reason is told once.
- **The heartbeat says what stands in the way** before anybody starts something (`problems`, at most 8, only
  what holds now; a change is sent within 30 seconds after it was noticed): `device_sync_off` (the sync is
  switched off), `device_sync_failed` (it is switched on, but its start failed: the computer goes on without it and
  tries again by itself, or, when it failed at the server start, every secret is refused until the server is
  restarted or the computer is joined again; the text says which),
  `supervisor_off`, `supervisor_other`, `backlog_member_not_ready`, `clock_wrong`, `order_log_unusable`,
  `work_record_damaged`, `order_record_damaged`, `orders_unchecked`, `order_left_open` (another version
  of apra-fleet began the order) and `sprint_lost` (the supervisor has no trace of the sprint).
  For the members of a project whose supervisor is on this computer also `member_offline`,
  `origin_unreadable`, `origin_missing` and `origin_not_on_server`: git is asked for the address at most once an hour (every
  10 minutes while there is a problem) and after a change of the work folder, only on local members and over a connection that is open already, never on
  a cloud machine.
- **After a failed start** of an item, also one where no process could be created, an order is refused with `last_start_failed` until a person
  confirms the next start in the cloud. A failed start by an order never makes a start on this
  computer ask for anything.
- **Stop.** The sprint and its prompts on the members are ended. `applied` is reported only when the
  supervisor can tell that its process has ended; members whose work may still run are named with it.
  Until that can be told, the order stays open with `run_unknown`. Later starts of the same run are refused with `stopped`.
- **A member that does not answer** a stop is named in the cloud. The device tries again, also after a
  restart, and reports when its work has ended. It ends only the exact process it recorded
  (`cloud-order-work.json` in the data dir: member, process id, start of the process), never one found
  by a name or folder. Before an order starts a sprint, work that an earlier order left on a member is
  ended first; if it cannot be, or if it is not certain that the process is the recorded one, the
  start is refused with `leftover_not_ended`, and its text names the member and what to do. Anything
  else that works on a member is left alone, and the start waits.
- A running sprint of an order goes on when the cloud cannot be reached. The device ends it only when
  the cloud says that the run is over or not this device's any more.
- **An interactive session** on a member belongs to a person and is never ended from here. When it
  was asked to work for an order, the member is named as not ended after a stop, also after a restart,
  until the session answers or its process is gone; meanwhile the next start waits with `member_busy`.
  A member where such work, or work after a stop, may still run is reported as `unknown`, not `idle`.
  For a session that was connected by hand the process is not known: only its answer ends this.
- Only prompts are recorded, not what `execute_command` runs on a member. A server that is killed in
  the moment between the start of a prompt and the report of its process id has no record of it.
- **A damaged file** stops orders, never the sprints started here. A start waits with
  `work_record_damaged` (`cloud-order-work.json` here) or `order_record_damaged` (`cloud-orders.json`
  of the supervisor), and the fleet log names the file, the computer and what to do. Neither file is
  ever replaced.
- The device asks for its orders only when the cloud says that there is something new, after a
  restart, and while an order is open. After an error it waits longer each time, up to 5 minutes; as long
  as the cloud says when it asks for too many requests (at most 1 hour); and at least 5 minutes when
  the cloud refuses the credential of the device.
- Every order that was verified is written to `cloud-orders.json` in the data dir before the cloud
  is told about it. It stays there 30 days after its end, and as long as the end of its sprint is not
  reported. The file holds ids, the command, times and the result, with the reason of a refusal (which
  may name a member); no signature, no credential and no text of an item. If it cannot be read or written, no order is
  taken, and the fleet log says so once. A damaged file is set aside as `cloud-orders.json.damaged`.
- An order that does not prove genuine is written to the fleet log and not answered.
- Without a joined workspace, or with `cloud.deviceSync` off, no order is asked for and there are no
  such files. A joined computer with `cloud.deviceSync` off says so in its heartbeat.

**Member orders.** An owner or admin of the workspace can create a member on this computer from the
cloud console, and remove one that was created so. It takes three things, all set on this computer:

| Needed | How |
|---|---|
| The computer is joined and `cloud.deviceSync` is on | as for sprint orders |
| The main folder: every ordered member gets its folder directly below it | `apra-fleet cloud main-folder <path>`; without a path it shows it |
| The git server and account, unless another local member already has a checkout from it | `apra-fleet cloud allow-git <host>/<account>` |

- **Create.** Everything is checked first and nothing is written; what is wrong is reported in one
  answer. Then the repository is checked out beside its place, moved there when complete, the member
  is registered, gets its git sign-in from the cloud secret of the order, and its backlog when the
  project has one. A checkout of the same repository that is there already is used as it is.
- **Unattended.** The console can ask for `auto` at most, never for `dangerous`.
- **Git.** The check and the checkout use only the secret of the order: no other sign-in, helper,
  hook or prompt of this computer. The token is on no command line and in no log, report or address.
- **Failure.** What an order made is taken away again when it fails before the member is registered.
  After that the member stays, and a new order goes on with the step that is missing. A crash in
  between is finished or undone at the next start.
- **A secret deleted on this computer** (`apra-fleet secret --delete`) is not used by an order: it is
  refused. Take the secret away from this device and its members in the console and link it again, or
  choose another one.
- **Remove.** Only a member that an order created during the present join. Its folder is deleted only
  when the order says so, and never when it is not directly below the main folder, another member
  works in it, or a running sprint uses it. Links in it are deleted, not followed. A folder that was
  made anew under the same name is kept, and so is every folder on a file system that does not tell when
  a folder was made: delete it by hand. While a deletion still runs, no order for that folder, one in it
  or one above it begins.
  While something works on the member the order is refused; when that starts, or a program holds the file
  of its git sign-in, after the removal has begun, the removal waits, says what to close, and goes on by itself.
  It is tried again at least a minute later, when the computer next asks for its orders. Meanwhile orders for
  other members in other folders go on; one for the same member or folder waits for it. A folder that was
  deleted by hand is no problem. End `long_running` tasks of the member first: the server cannot see whether one still runs, and its
  folder can be deleted under it.
- Members that were registered on this computer are never changed or removed by an order.
- The orders are written to `cloud-member-orders.json`, and the highest order number of each member to
  `cloud-order-numbers.json`, both in the data dir and only once there was such an order. While one of
  them cannot be read, no member order is carried out. Sprint orders do not depend on them.

---

## Live secrets

A live secret is a static secret that knows its expiry and is generated on demand.
You register a small script, called a helper. When the token is needed, the
orchestrator runs the helper, keeps the token in memory, never in a file, and uses
it as `{{secret.NAME}}`. A restart empties the cache, and the next use mints again.
No command, tool or channel returns the value.

> **LIMITS.**
>
> 1. **Live secrets work only in `execute_command` and the KB.** Every other
>    `{{secret.NAME}}` field in the table above gives a clear error, because it
>    would keep the value in a file, where a short-lived token expires with no way to
>    renew it.
> 2. **`secret --live` is refused on a remote member's install,** because renewal comes
>    only from the orchestrator. The error points you there. A remote member's install
>    is one with `data/member-install.json`. A full install clears that marker, so if
>    this machine is your orchestrator and is still refused, rerun `apra-fleet install`.
>    `apra-fleet update` on a member keeps it.

### The two helper forms

From the CLI, on the orchestrator:

```bash
apra-fleet secret --live NAME --inline '<script with {{secret.R}}>'
apra-fleet secret --live NAME --inline -          # the script on stdin
apra-fleet secret --live NAME [--env 'VAR={{secret.R}}']... <script file> [args]
```

- **Inline** is a script run in the orchestrator's shell: bash, or PowerShell on Windows.
  Write `{{secret.R}}` bare, never inside your own quotes. It is rewritten to an env
  var reference (`"$FLEET_SECRET_R"` or `${env:FLEET_SECRET_R}`), so the value is
  never on a command line and needs no escaping. A `-` in the name becomes `_`, and
  two names that then collide, or differ only by case, are refused.
- **Script file** is for anything complex. Bound secrets arrive in the env vars you
  name with `--env`, never as arguments, and a placeholder in the arguments is
  refused. A name without a path separator is looked up on absolute PATH entries only;
  a name with one is taken as a file. The absolute path is stored.

The script's working folder is the fleet data folder, so give any file it needs as an
absolute path.

Options come first. Parsing stops at the first argument that is not an option: that is
the script path, and everything after it goes to the script untouched, including
arguments starting with `-`.

- `--` before the script path is optional. Write a file whose name starts with `-` as
  `./-name.sh`. `--` is needed only for a script found on PATH by a bare name starting
  with `-`.
- npm's PowerShell shim drops a bare `--`, so to give your script its own `--`, quote
  it: `'--'`.
- An unknown option before the path is an error, and so is an `--env` value not of the
  form `VAR={{secret.R}}`.
- `--inline` takes one script and no script path (`inline-extra-args`).
- On Windows an `--inline` script that arrives holding a double quote or ending with a
  backslash is refused (`inline-quotes`). The check sees only what arrives: Windows
  PowerShell 5.1 drops the quotes around a quoted word with no space in it, so that
  script is not refused and runs changed. On Windows, never put `"` in an `--inline`
  argument: use single quotes (doubled inside a PowerShell single-quoted string, as in
  the samples), `--inline -` or a script file.
- A `{{secret.R}}` inside single quotes in the script itself, in a quoted heredoc
  (`<<'EOF'`) or in a PowerShell `@' ... '@` here-string is never expanded by the
  shell, so the helper would get the placeholder text: it is refused
  (`placeholder-not-expanded`, naming the secret). Leave it bare or in double quotes.
- `--inline -` reads the script from stdin instead, on every OS, with the same rules
  otherwise. Quotes reach it unchanged. Windows PowerShell 5.1 pipes text as ASCII, so
  there keep the script ASCII: other characters arrive as `?`. For example:
  `Get-Content C:\kb\mint.txt -Raw | apra-fleet secret --live KB_TOKEN --inline -`,
  or `apra-fleet secret --live KB_TOKEN --inline - < mint.txt` in bash.

### Script types per OS

Every form gets the same input. Registration fails with the reason shown when a type
cannot run.

| Script | Windows | Linux and macOS |
|---|---|---|
| `.ps1` | `powershell.exe -File` | `pwsh -File`; no pwsh: `launcher-not-found` |
| `.sh` | Git for Windows' bash, never the WSL launcher in `System32`; no Git Bash: `launcher-not-found` | With the execute bit: run directly, so its shebang decides. Without it: `/bin/sh` |
| `.bat`, `.cmd` | `cmd.exe /d /v:off /s /c`, every piece quoted | `script-type-unsupported` |
| `.exe`, `.com` | Run directly | Run directly, like any other file |
| Anything else | `script-type-unsupported` | Run directly; no execute bit: `script-not-executable` |

`cmd`, `taskkill` and `powershell` come from `%SystemRoot%\System32` or an absolute PATH
entry, never from the current folder or a relative PATH entry.

### The helper contract

The helper gets `FLEET_CREDENTIAL` (its own name) and its bound secrets in env, and
nothing on stdin. It prints one JSON object on stdout and exits 0:

```json
{"token":"<token>","expires_at":"2026-01-01T12:00:00Z"}
```

- `token`: not empty, no whitespace.
- `expires_at`: ISO 8601 with an explicit zone (`Z` or `+hh:mm`), in the future.
- Limits: 64 KiB of stdout, and 30 seconds, after which the whole process tree is killed.
  A non-zero exit, a timeout, too much output, invalid JSON or a bad field is a failed run.
- Who can change a script file: it runs with the bound secrets in its environment. On
  Linux and macOS, before registration and every run, each absolute path argument
  that is a file (the script) is refused (`script-unsafe`) when other users can
  write it, when a group other than your own primary group can write it, when another
  user (not root) owns it, or when its folder is writable by others without the
  sticky bit. A symlink is resolved: the real file and its folder are checked, and
  the folder holding the link too. With no file argument the program itself is the
  script and is checked; a program followed by a script file is an interpreter
  (`node`, `python`, `bash`), system software that is not checked. On Windows the check is best-effort: `secret --live` prints a
  `WARNING:` and the fleet log records one when `icacls` shows Everyone, Users or
  Authenticated Users with write access.

### The test at registration

Registering runs in the CLI process:

1. Every bound secret must exist, be readable, and be persistent and static. Any other
   is named in the error.
2. The helper runs once, and is saved only if that worked. Otherwise nothing is written
   and any existing record is unchanged.
3. It prints only `OK: expires <time>`, or `FAILED: <reason code>` with the exit code
   when there is one.

**Nothing from the helper is ever shown.** The token is discarded, stderr is read and
thrown away, and neither stdout nor stderr reaches an error, a log line or `fleet_status`.

Known limit: the service's PATH or a CLI's login state can differ from your terminal's.
`fleet_status` shows `not run` until the first real mint, then the real state.

There is no approval step: any process running as the orchestrator's OS user can register
a helper, and a badly written script can expose its own secrets, as any `execute_command`
can. Secrets enter only by reference. Text that looks like a known token format is refused,
as a best-effort check: a value typed into a script cannot always be caught.

### Bindings are permanent

A secret a helper reads, through `{{secret.R}}` or `--env`, is bound to it.

- **It cannot be deleted while that helper exists.** `secret --delete` and
  `credential_store_delete` fail with `secret '<name>' is in use by: <live secrets>`. Delete the
  helper first. Registering a helper over a bound name is refused the same way.
  `secret --delete --all` removes helpers first, then secrets.
- **Its value can be updated,** for rotation, with `apra-fleet secret --set R`, which
  keeps its policy and members. That does not re-run the test, and a token minted with the old value stays cached until
  it is replaced.
- **An expired bound secret is kept:** the binding is to the name, not the value. Member
  commands get `expired` for it, and a helper run that uses it
  writes a warning to the fleet log. `secret --update` and `credential_store_update` refuse
  it until it has a new value, so neither can bring the old one back.
- **A bound name cannot have a session value.** Setting one is refused: store it with `apra-fleet secret --set R`.
- **A session secret cannot be bound,** because it disappears on restart. Store it with
  `apra-fleet secret --set` (see [Session and persistent](#session-and-persistent)).
- **A live secret cannot be bound** to another helper.
- **A helper is never looser than what it binds.** Its effective policy is the strictest
  of its own and every bound secret's: `deny` if any of them is `deny`, and only the
  members all of them are shared with. Registration stores it that way, and every use
  applies it again, so making a bound secret stricter restricts the helper at once,
  and `secret --update NAME --allow` on the helper cannot lift a bound secret's `deny`.
  A refusal caused by a bound secret (`E-SECRET-POLICY-DENY`,
  `E-SECRET-MEMBER-NOT-ALLOWED`) names that secret as the one to change.

### When a token is minted

On each use: while the remaining lifetime is at least T the current token is handed off;
below T, or once expired, a new one is minted first and replaces it. The cache has no
timer; the one timed push is fleet-sprint's, for a remote member's KB token during a
dispatch (see [Keeping it fresh during a sprint](knowledge-layer.md#keeping-it-fresh-during-a-sprint)).
Concurrent callers share one mint.

T is `min(refreshFraction x lifetime, refreshMaxSeconds)`, from `liveSecrets` in the fleet
`config.json`. These are the defaults:

```json
{ "liveSecrets": { "refreshFraction": 0.1, "refreshMaxSeconds": 600 } }
```

`refreshFraction` must be between 0 and 1 (both exclusive) and `refreshMaxSeconds` above 0;
an invalid value is reported on the server's stderr and the default is used.

After a failed run the helper is not run again until a backoff has passed: 10 seconds,
doubling with each consecutive failure, up to 5 minutes. Calls inside the window fail at
once and say when it will next run. If the failed run was a refresh and the previous token
has not expired, that token keeps being used. Registering again clears the backoff. A failed
run is the typed error `E-LIVE-SECRET`, naming the secret and the cause, such as `exit code 1`,
never a value or stderr.

The value of a long-running `execute_command` is fixed at launch, so it keeps a dead token
until restarted. `monitor_task` reports it `expired` once that token's expiry passes.

`credential_store_list` shows a live secret's expiry as `per token: <time remaining>` from its cached token, or `per token (none cached)` before the first mint. It never shows `none`, which would read as never expiring.

A long-running task's command files hold the resolved value, owner-only, while the task runs. On a POSIX member they are `main.cmd`, `restart.cmd` and the wrapper script under `~/.fleet-tasks/<id>/`; on a Windows member they are `run.ps1` (and, on a Git Bash member, `main.cmd` and `restart.cmd`) under `%USERPROFILE%\.fleet-tasks\<id>\`. The task's output reaches `task.log` with every form of each substituted value (raw, URL-encoded, base64, shell-escaped) replaced by `[REDACTED]`; a PowerShell parse error is logged as its positions and messages, without the command line. The wrapper deletes them when the task ends, and the stop step in the `monitor_task` warning deletes them after killing it. A task killed by other means (a crash, a power loss) leaves them until you delete the task directory.

### Managing a live secret

A live record has the same policy fields as a static one (see
[Who can use a secret](#who-can-use-a-secret-deny-and-allowedmembers)), with the defaults of
`secret --set`: allow, all members. `apra-fleet secret --update NAME` changes them
(`--ttl` does not apply: the expiry comes from the token). Output redaction also applies as
for a static secret.

`apra-fleet secret --set NAME` replaces it with a static one that keeps its policy
fields, `--delete` removes it, and `--list` marks it `live`. Registering again under the same name replaces the script,
starts a fresh cache entry, and keeps the policy fields of the record it replaces. The MCP tools
`credential_store_set`, `credential_store_update` and `credential_store_delete` refuse a live
name, and `register_member` refuses one in its password field.

`fleet_status` lists every live secret on one `live secret NAME` line each (the `liveSecrets`
array in JSON): the script or path, args and bindings with placeholders only, state (`not run`,
`refreshing`, `ok`, `failed`, `expired`), last minted, expiry, and any last failure with the
next run time. The state is this fleet server process's.

For a CLI's login state and other problems when a helper runs without a terminal, see the
[KB guide](knowledge-layer.md#live-secrets).

### Downgrading to a release without live secrets

A release before live secrets (0.4.6 and earlier) cannot read a live record: its server and
`secret --list` fail with a raw `TypeError`. While `credentials.json` holds a live secret
its `version` is `2.0`; with static secrets only it is `1.0`, which every release reads.
Before installing such a release:

1. `apra-fleet secret --list` and note every row marked `live`.
2. `apra-fleet secret --delete NAME` for each. The secrets bound to them stay.
3. Check `credentials.json` now says `"version": "1.0"`, then downgrade.

Static secrets, their policy, members and expiry survive the downgrade unchanged. A release
that finds a `credentials.json` version newer than it knows (`3.0` and up for this one)
refuses it with an error naming the file instead of reading it partly.

### Examples: inline helpers

An inline helper is one line, with no file to keep. On Windows it runs in Windows
PowerShell whatever shell you type it in; on Linux and macOS in bash.

**Sample: an identity provider's login CLI, bash (Linux, macOS).** `idp-cli` stands
for a CLI that prints its access token as JSON, with `expires_on` in Unix seconds;
put in your CLI's own command, flags and field names. `expires_on` becomes
`expires_at`. `jq` must be on the service's PATH.

<!-- live-secret-sample:cli-bash -->
```bash
apra-fleet secret --live KB_TOKEN --inline 'idp-cli get-token --resource https://kb.example.test --query "{t:accessToken,e:expires_on}" -o json | jq -c "{token:.t, expires_at:(.e|todate)}"'
```

**Sample: an identity provider's login CLI, PowerShell (Windows).**

<!-- live-secret-sample:cli-powershell -->
```powershell
apra-fleet secret --live KB_TOKEN --inline '$t = (idp-cli get-token --resource https://kb.example.test --query ''{t:accessToken,e:expires_on}'' -o json | Out-String) | ConvertFrom-Json; @{ token = $t.t; expires_at = [DateTimeOffset]::FromUnixTimeSeconds([long]$t.e).ToString(''o'') } | ConvertTo-Json -Compress'
```

**Sample: OAuth client credentials with a bound secret, bash (Linux, macOS).** The
`{{secret.client_secret}}` is bare, and reaches curl on stdin.

<!-- live-secret-sample:oauth-inline-bash -->
```bash
apra-fleet secret --live KB_TOKEN --inline 'printf %s {{secret.client_secret}} | curl -fsS https://idp.example.test/token --data-urlencode grant_type=client_credentials --data-urlencode client_id=my-client --data-urlencode client_secret@- | jq -c "{token:.access_token, expires_at:((now|floor) + .expires_in | todate)}"'
```

**Sample: OAuth client credentials with a bound secret, PowerShell (Windows).**

<!-- live-secret-sample:oauth-inline-powershell -->
```powershell
apra-fleet secret --live KB_TOKEN --inline '$b = @{ grant_type = ''client_credentials''; client_id = ''my-client''; client_secret = {{secret.client_secret}} }; $r = Invoke-RestMethod -UseBasicParsing -Method Post -Uri https://idp.example.test/token -Body $b; @{ token = $r.access_token; expires_at = [DateTimeOffset]::UtcNow.AddSeconds([long]$r.expires_in).ToString(''o'') } | ConvertTo-Json -Compress'
```

Store `client_secret` first, in both: `apra-fleet secret --set client_secret`.

### Examples: script-file helpers

**`.sh`.** On Windows it runs under Git for Windows' bash, and `jq` and `curl` must
be on the PATH there.

**Sample: generic OAuth client credentials, bash.** The same script for any token
endpoint, taking its URL as the first argument.

<!-- live-secret-sample:oauth-bash -->
```bash
#!/usr/bin/env bash
# Usage: mint-oauth.sh <token-url> <client-id> <scope>. The secret arrives in CLIENT_SECRET.
set -euo pipefail
printf '%s' "$CLIENT_SECRET" | curl -fsS "$1" \
  --data-urlencode 'grant_type=client_credentials' \
  --data-urlencode "client_id=$2" \
  --data-urlencode "scope=$3" \
  --data-urlencode 'client_secret@-' \
  | jq -c '{token:.access_token, expires_at:((now|floor) + .expires_in | todate)}'
```

<!-- live-secret-sample:oauth-bash-register -->
```bash
apra-fleet secret --live KB_TOKEN --env 'CLIENT_SECRET={{secret.client_secret}}' /opt/kb/mint-oauth.sh <token-url> <client-id> <scope>
```

**`.ps1`.** On Linux and macOS it runs under `pwsh`.

**Sample: generic OAuth client credentials, PowerShell** (the endpoint is passed
as its full token URL). The secret goes in the request body, never
on a command line. Save it as `C:\kb\mint-oauth.ps1`.

<!-- live-secret-sample:oauth-powershell -->
```powershell
param([string]$TokenUrl, [string]$ClientId, [string]$Scope)
$body = @{ grant_type = 'client_credentials'; client_id = $ClientId; scope = $Scope; client_secret = $env:CLIENT_SECRET }
$r = Invoke-RestMethod -UseBasicParsing -Method Post -Uri $TokenUrl -Body $body
@{ token = $r.access_token; expires_at = [DateTimeOffset]::UtcNow.AddSeconds([long]$r.expires_in).ToString('o') } | ConvertTo-Json -Compress
```

<!-- live-secret-sample:oauth-powershell-register -->
```powershell
apra-fleet secret --live KB_TOKEN --env 'CLIENT_SECRET={{secret.client_secret}}' C:\kb\mint-oauth.ps1 <token-url> <client-id> <scope>
```

Keep `--env` values in quotes: PowerShell reads unquoted braces as a script block.

**`.bat` (Windows).** The same request from a batch file. Batch has no safe way to
pass a value on to a program, so it hands the work to PowerShell, which reads the
secret from env. Never expand `%CLIENT_SECRET%` on a command line. Save it as
`C:\kb\mint-oauth.bat`.

<!-- live-secret-sample:oauth-bat -->
```bat
@echo off
rem Usage: mint-oauth.bat <token-url> <client-id> <scope>. The secret arrives in CLIENT_SECRET.
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$b = @{ grant_type = 'client_credentials'; client_id = '%~2'; scope = '%~3'; client_secret = $env:CLIENT_SECRET }; $r = Invoke-RestMethod -UseBasicParsing -Method Post -Uri '%~1' -Body $b; @{ token = $r.access_token; expires_at = [DateTimeOffset]::UtcNow.AddSeconds([long]$r.expires_in).ToString('o') } | ConvertTo-Json -Compress"
exit /b %errorlevel%
```

<!-- live-secret-sample:oauth-bat-register -->
```powershell
apra-fleet secret --live KB_TOKEN --env 'CLIENT_SECRET={{secret.client_secret}}' C:\kb\mint-oauth.bat <token-url> <client-id> <scope>
```
