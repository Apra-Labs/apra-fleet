# Code index readiness, reindex and status

## Self-scoped code tools

Every `code_*` handler resolves its repository from the calling session
(`resolveCodeSelf()`): a member session maps to its registered work folder, any
other session to the server's folder. A repo key supplied in the input is
overwritten, so a caller can never point a code tool at another folder. The old
"single in-flight agent" guessing heuristic is gone.

**Multiple repositories from one parent folder:** when the client is opened in
a folder holding several repositories, the optional `repo_folder` input (see
[code-intelligence-providers.md](code-intelligence-providers.md)) lets a session
work with multiple repositories by specifying which one per call. Code calls in
each repository can start index builds in parallel. Each worktree has its own
index: a repository with multiple worktrees (created by `git worktree`) maintains
a separate index per worktree.

## Truthful readiness

An index counts as ready only when it has a non-empty `lastCommit`, no
incremental update in progress and no lock. Otherwise code tools throw (not
return) typed errors, so callers see an error result rather than an
empty-looking success:

- `E-CODE-INDEX-NOT-READY` -- missing or still building; the message carries a
  one-line remediation.
- `E-CODE-INTEL-DISABLED` -- code intelligence is switched off.

Errors are thrown because handlers wrap provider results in an ok envelope; a
returned error-shaped object would read as success.

## Not-ready answers are machine-readable

The `E-CODE-INDEX-NOT-READY` error result carries `structuredContent`:
`retry_after_ms` (how long to wait before one retry; 0 when no build is
running or requested), `retry_will_help` (false when waiting cannot change the
answer), `build` and, while an analyze runs, `progress`. The tool wrapper turns
this into an `isError` result and repeats the detail in its text, because a
client may pass its model only the text of an error result (Claude Code does).
While a build runs, `retry_after_ms` is what should remain of the folder's last
build time, or 180 s with no earlier build (a full rebuild took 126-261 s on a
repo of about 43000 graph nodes). Role prompts instruct callers to wait once,
retry once, then fall back to ordinary file reads -- never to poll
`code_status` in a loop.

## Corrupt incremental indexes

The analyzer's incremental update can leave an index that answers "not found"
for symbols that exist. To avoid this, every analyze is run as a full rebuild
(`--force`), and a not-found answer from an index judged corrupt is flagged as
such rather than presented as a genuine absence, so callers reindex instead of
concluding the symbol is missing. The check is that node ids are unique: a
healthy index has one row per id, and one incremental run on a repo of about
43000 nodes left 34011 distinct ids (generated repos of up to 9201 nodes did not
reproduce it). `tests/code-index-corrupt-real-gitnexus.test.ts` proves this
against a real index, nightly.

That test is opt-in and slow (several minutes). It pins one exact analyzer
version for both the CLI half and the MCP child (the child's package spec and
analyze args come from the same mocked constants), so the two halves cannot
drift. Because the corruption loses a random subset of ids, it does not assume
a fixed lost symbol: it asks the child about each lost candidate (capped at 50)
until one is reported not found, and fails listing how many it tried and what the
child answered. The CLI's `cypher` output is read from files rather than a pipe
and a run with no JSON fails with the captured output, since a truncated pipe
read had produced an opaque "Unexpected end of JSON input".

When the integrity check itself cannot run, a not-found answer is reported as
unverified rather than as genuinely absent: `index_integrity` carries
`checked: false` with reason `check_failed` (the query threw or returned an
error result) or `check_unreadable` (the output could not be parsed), the
confidence is LOW, and a warning is added. No rebuild is scheduled in this
case, and the behaviour for an index judged corrupt is unchanged.

## indexedCommit

Every `code_*` result carries `indexedCommit` (applied centrally by
`withIndexedCommit`), so a consumer can tell which commit the answer reflects
and compare it with the checkout. This holds on every outcome of
`code_reindex` and `code_status` too, and a parameterised test covers every
registered `code_*` tool.

## code_reindex and code_status

- `code_reindex` starts a reindex of the caller's folder (single-flight per
  repo, with a cooldown) and captures the analyzer output to `analyze.log`. It
  checks the first tick so an immediate failure is reported rather than lost.
- `code_status` reports readiness from `status.json` plus the log tail.

Both are gated on the member's provider before anything else runs (including
any filesystem or process work): when the provider has no code intelligence
(the null provider) they throw `E-CODE-INTEL-DISABLED`, the same typed refusal
as the query tools. The refusal is part of the memory-contract v1 fixtures and
the client package.

Both are member-allowed by the rule that every `code_*` tool is on the member
allowlist. Their schemas live in the memory-contract v1 spec, schemas,
fixtures and roster, and in the client package exports.
