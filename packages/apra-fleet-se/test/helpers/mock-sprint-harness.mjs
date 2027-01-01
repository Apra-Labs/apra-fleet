import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'os';
import crypto from 'node:crypto';
import { runCmd as bdRunCmd } from './bd-replay.mjs';
import { BEADS_RECOMPUTE_BLOCKED_MARKER } from '../../fleet-sprint/beads-identity-check.mjs';
import { FILE_PROBE_ABSENT } from '../../fleet-sprint/se-posix.mjs';
import { FleetWorkflow, AgentDispatchError, FleetTransportError } from '@apralabs/apra-fleet-workflow';
import { WorkflowEngine } from '@apralabs/apra-fleet-workflow/engine';
import { withKbOffNotice } from '../../fleet-sprint/kb-off.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Deterministic, CI-friendly mock of a full fleet-sprint cycle driven against
// packages/apra-fleet-se/fleet-sprint/runner.js. No live MCP server, no
// Math.random(), no fixed multi-second sleeps -- every branch below matches
// the EXACT lowercase `agentType` strings runner.js dispatches:
//   planner, plan-reviewer, doer, reviewer, deployer, integ-test-runner, harvester
//
// Set MOCK_SPRINT_DELAY_MS to simulate LLM latency locally; defaults to 0 for CI.
export const DELAY_MS = Number(process.env.MOCK_SPRINT_DELAY_MS || 0);

// apra-fleet-ot2z.22: buildMockFleetApi's executePrompt wrapper reports a
// session id (MOCK_SESSION_ID) on every reply by default, filling in
// whichever key a scenario's handler didn't set on its own
// `structuredContent`. That means a handler can no longer simulate "no
// resume capability was reported" simply by OMITTING sessionId (the natural
// way before that default existed) -- omission is always filled in now. A
// scenario that wants to exercise the workflow's DEGRADED fresh-session
// fallback (see packages/apra-fleet-workflow/src/workflow/index.mjs's
// "no session id was reported" log) must set `sessionId: NO_SESSION_ID_MARKER`
// EXPLICITLY on its returned structuredContent -- a present key beats the
// wrapper's fill-in-the-gap merge, so this reaches the workflow as a
// genuine `sessionId: null`.
export const NO_SESSION_ID_MARKER = null;

/** The commit SHA the mock answers `git merge-base origin/<base> <branch>` with (the review diff base). */
/** member name -> the commit `git rev-parse --verify HEAD` answers (default all zeros); a doer handler sets it to simulate a commit. */
export const MOCK_BRANCH_TIPS = new Map();
// When `.on` is true, every remote-moving git command (fetch/merge/reset/
// rebase/pull/push) run on a member advances that member's branch tip, the way
// another lane's push merged in by the pre-/post-dispatch sync does.
export const MOCK_TIP_DRIFT = { on: false, counters: new Map() };
export const MOCK_REVIEW_MERGE_BASE_SHA = 'c0ffee0000000000000000000000000000c0ffee';

// apra-fleet-1cb.1 AUDIT NOTE: grepped runner.js for every read of
// `result.isError` / `.isError` on an execute_command (bd/git/node shell)
// response. The ONLY hit is createMemberReservationClient()'s `callFor()`
// helper (member_reservation dispatch bookkeeping) -- that tool's isError is
// a genuine MCP-transport-level flag for a DIFFERENT tool, not the shell
// exit code of a bd/git invocation, so it is unaffected by this issue.
// runner.js's `command()` wrapper (packages/apra-fleet-workflow/src/workflow/
// index.mjs) already treats `result.isError` and
// `result.structuredContent.exitCode !== 0` as two DISTINCT failure signals
// (see its comment: "`result.isError` is an MCP-transport-level flag only --
// it does NOT reflect the exit code of the underlying process") -- so no
// runner.js code path depends on isError:true to detect a nonzero-exit bd/
// git command; exitCode already does that job. The mocks below (and in
// golden-transcript.test.mjs / golden-transcript-3bead.test.mjs /
// budget-live.test.mjs) previously conflated the two by returning
// `isError: true` for ordinary nonzero shell exits (a bd/git/node command
// that actually ran and failed) -- fixed here to only set isError on a
// genuine spawn failure (see isSpawnFailure() below), matching
// src/tools/execute-command.ts, which never sets isError for a nonzero exit.

// apra-fleet-eft.75.2: runner.js's main() now acquires a machine-local
// pidfile mutex keyed on (branch, members) BEFORE any dispatch (see
// fleet-sprint/sprint-lock.mjs) -- a REAL guard against two processes running
// the exact same sprint branch concurrently. Node's test runner spawns one
// process PER test FILE, and several helpers below (runOnce,
// runRejectedPlanScenario) used to pass a fixed, hardcoded literal branch
// string shared across MULTIPLE different test files -- harmless before this
// lock existed, but a genuine false-conflict risk now if two of those files'
// mock sprints happen to be in flight at the same moment under
// --test-concurrency. `uniqueMockBranch(tag)` appends this process's own pid
// to the tag-derived branch so every mock-sprint invocation gets a branch
// identity that can NEVER collide with a DIFFERENT test file's process
// (different pid), while staying stable and reproducible within a single
// call (a caller that needs to predict the exact string -- e.g.
// runner-sprint-id-token-flow.test.mjs asserting on its own dispatched
// sprint_id -- can compute the identical value with the same `tag` from
// inside its OWN process).
export function uniqueMockBranch(tag) {
    return `fleet-sprint/mock-sprint-${tag}-${process.pid}`;
}

// Helper to run shell commands in JS
// apra-fleet-7ll: replicate the real execute_command MCP tool's response
// shape (src/tools/execute-command.ts) -- "Exit code: N\n<output>" display
// text PLUS a structuredContent.stdout/stderr/exitCode machine-readable
// channel -- so this mock exercises the same contract FleetWorkflow.command()
// actually receives in production, instead of a cleaner-than-reality stand-in
// that silently masked the "Exit code: N\n" prefix bug for this suite's
// whole lifetime.
export function mockCmdResult(code, stdout, stderr) {
    const parts = [];
    if (stdout) parts.push(stdout);
    if (stderr) parts.push(`[stderr]\n${stderr}`);
    const output = parts.join('\n') || '(no output)';
    return {
        content: [{ text: `Exit code: ${code}\n${output}` }],
        structuredContent: { exitCode: code, stdout: stdout ?? '', stderr: stderr ?? '' },
    };
}

// apra-fleet-1cb.1: classifies a runCmd() `err` (Node's child_process exec()
// callback error) as a genuine spawn/transport failure -- the process never
// ran at all -- as opposed to the process running and exiting nonzero, which
// is normal data (see the comment on mockCmdResult above and
// src/tools/execute-command.ts, which never sets isError for a nonzero shell
// exit code). Node's exec() sets `err.code` to the numeric exit code for an
// ordinary nonzero exit; it is left `undefined`, or set to a string like
// 'ENOENT', only when the command itself never started (e.g. a bad cwd or a
// binary that truly cannot be found).
export function isSpawnFailure(err) {
    return err.code === undefined || err.code === 'ENOENT';
}

// apra-fleet-5co8.16: any curl/network-shaped command must be intercepted by
// a dedicated handler ABOVE the generic runCmd() fallback in executeCommand
// below -- this mock exists precisely so a sprint under test never touches
// the real network. A command matching this shape that reaches the fallback
// is therefore a harness bug (a missing/incomplete mock), not something to
// silently forward to runCmd(): that is exactly how the C4 regression
// manifested as a real `curl (6) Could not resolve host` error instead of a
// loud, clear "this is unmocked" failure. Mirrors vcs-module.mjs's
// `logSafeCommand` convention (see its module doc comment): the raw command
// is never surfaced, only a redacted copy.
//
// apra-fleet-5co8.32: the original anchored regex `/^(curl|wget)(?:\.exe)?\s/i`
// only ever matched curl/wget as the literal FIRST token of the whole command
// string, so any composed shape -- `cd /tmp && curl ...`, a `curl` wrapped
// inside `bash -c "..."`, or an `env VAR=1 curl ...` prefix -- slipped
// straight through to the real runCmd() fallback below undetected. A first
// replacement (isNetworkShapedTokens gated on an "at command start" cursor
// plus a wrapper allowlist for env-assignment/bash/sh) still missed further
// wrapper shapes it did not special-case (`env curl ...` with no assignment,
// `timeout 30 curl ...`, `nohup curl ... &`, `bash -lc "..."`) because it
// enumerated by WRAPPER, which just fails again on the next wrapper. This is
// inverted: isNetworkShapedTokens now matches an UNQUOTED curl/wget token at
// ANY position (dropping the position/wrapper allowlist entirely), plus a
// generalized recursion into a `bash`/`sh` invocation's script-flag argument
// (any flag token containing `c`, e.g. `-c`, `-lc`, so `bash -lc "curl ..."`
// is caught, not just the exact `-c` token). For a test-harness guard whose
// job is to keep sprint tests off the real network, a false positive costs a
// clear one-line error a developer fixes in a minute; a false negative costs
// a real network call, so the risk is deliberately pointed toward matching
// too much rather than too little. It still does not treat "curl" as
// network-shaped merely because the substring appears inside a QUOTED token
// (e.g. a `-d`/`-m` payload/message that just happens to mention "curl") --
// only an unquoted token counts, so a literal 'curl' mentioned inside
// another command's quoted payload/message text does not false-positive.
const CURL_WGET_TOKEN_RE = /^(curl|wget)(\.exe)?$/i;

// apra-fleet-5co8.40: CURL_WGET_TOKEN_RE above anchors the WHOLE token, so a
// path-prefixed invocation (`/usr/bin/curl`, `./curl`, a Windows
// `C:\...\curl.exe` path) never matches and walks past this guard to the
// real runCmd() fallback. Match on the command BASENAME instead: strip
// everything up to and including the last `/` or `\` before testing.
function isCurlOrWgetToken(text) {
    const lastSep = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
    const basename = lastSep === -1 ? text : text.slice(lastSep + 1);
    return CURL_WGET_TOKEN_RE.test(basename);
}

// Minimal shell-like tokenizer: quoted substrings ('...'/"...") become a
// single token with quotes stripped (quoted: true); &&, ||, ;, |, (, ) become
// operator tokens; everything else splits on whitespace. Good enough for
// scanning composed shell command STRINGS the way this harness receives them
// (opts.command) -- not a full shell grammar/parser.
export function tokenizeShellLikeCommand(command) {
    const str = String(command);
    const tokens = [];
    let i = 0;
    const n = str.length;
    while (i < n) {
        const c = str[i];
        if (/\s/.test(c)) { i += 1; continue; }
        if (c === '"' || c === "'") {
            const close = str.indexOf(c, i + 1);
            // apra-fleet-5co8.32: an UNBALANCED quote (no matching close, e.g.
            // the apostrophe in `echo it's fine && curl ...`) used to swallow
            // the rest of the command string into one quoted token, hiding
            // any curl/wget that followed. Treat an unclosed quote mark as a
            // single literal, unquoted character instead of a quote-open, so
            // scanning continues normally and a later curl/wget is still seen.
            if (close === -1) {
                tokens.push({ text: c, quoted: false, op: false });
                i += 1;
                continue;
            }
            tokens.push({ text: str.slice(i + 1, close), quoted: true, op: false });
            i = close + 1;
            continue;
        }
        const rest = str.slice(i);
        const opMatch = rest.match(/^(&&|\|\||;|\||\(|\))/);
        if (opMatch) {
            tokens.push({ text: opMatch[0], quoted: false, op: true });
            i += opMatch[0].length;
            continue;
        }
        let j = i;
        while (j < n && !/\s/.test(str[j]) && str[j] !== '"' && str[j] !== "'" && !str.slice(j).match(/^(&&|\|\||;|\|)/)) {
            j += 1;
        }
        tokens.push({ text: str.slice(i, j), quoted: false, op: false });
        i = j;
    }
    return tokens;
}

function isNetworkShapedTokens(tokens) {
    for (let idx = 0; idx < tokens.length; idx += 1) {
        const tok = tokens[idx];
        if (tok.op || tok.quoted) continue;
        if (isCurlOrWgetToken(tok.text)) return true;
        if (/^(bash|sh)(\.exe)?$/i.test(tok.text)) {
            for (let k = idx + 1; k < tokens.length && !tokens[k].op; k += 1) {
                const flag = tokens[k];
                // Accept any script-flag shape containing `c` (-c, -lc, -cx,
                // ...), not just the exact `-c` token, so `bash -lc "..."`
                // is recursed into the same as `bash -c "..."`.
                if (!flag.quoted && /^-\w*c\w*$/i.test(flag.text) && tokens[k + 1] && !tokens[k + 1].op) {
                    if (isNetworkShapedTokens(tokenizeShellLikeCommand(tokens[k + 1].text))) return true;
                    break;
                }
            }
        }
    }
    return false;
}

export function isNetworkShapedCommand(command) {
    return isNetworkShapedTokens(tokenizeShellLikeCommand(command));
}

// Same redaction marker vcs-providers/*.mjs uses for logSafeCommand, so a
// redacted command here reads the same way a production log line would.
const CREDENTIAL_REDACTION_MARKER = '***REDACTED***';

// Strips known credential shapes out of a command string for safe inclusion
// in an error message: HTTP Basic auth via `-u user:token` (Azure DevOps'
// `-u :PAT` form), `Authorization: Bearer <token>` / `Authorization: Basic
// <token>` headers (GitHub), userinfo embedded directly in a URL
// (`https://user:token@host/...`), a `token=`/`access_token=` query/body
// param, any OTHER `-H`/`--header '<name>: <value>'` whose header name looks
// credential-shaped (token/auth/key/secret -- e.g. GitLab's `PRIVATE-TOKEN`,
// a generic `X-Api-Key`, or a bespoke `X-...-Token` header a new provider's
// mock never anticipated), and a `"token"`/`"password"` JSON field carried
// in a `-d`/`--data` body. Defense-in-depth, not an allowlist: any of these
// shapes anywhere in the command text is redacted regardless of quoting
// style (apra-fleet-5co8.31 widened the last two shapes -- the guard fires
// precisely when an UNKNOWN provider/endpoint was added without a mock, so
// its credential shape is, by definition, exactly the kind not already on
// this list).
export function redactNetworkCommandForLog(command) {
    return String(command)
        .replace(/(-u\s+['"]?)([^\s'":]*):([^\s'"]+)/gi, `$1$2:${CREDENTIAL_REDACTION_MARKER}`)
        .replace(/(Authorization:\s*(?:Bearer|Basic)\s+)([^\s'"]+)/gi, `$1${CREDENTIAL_REDACTION_MARKER}`)
        .replace(/(:\/\/[^\s'"@/]+:)([^\s'"@/]+)(@)/gi, `$1${CREDENTIAL_REDACTION_MARKER}$3`)
        .replace(/((?:access_)?token=)([^\s&'"]+)/gi, `$1${CREDENTIAL_REDACTION_MARKER}`)
        .replace(/((?:-H|--header)\s+['"][^'":]*(?:token|auth|key|secret)[^'":]*:\s*)([^'"]+)(['"])/gi, `$1${CREDENTIAL_REDACTION_MARKER}$3`)
        .replace(/("(?:token|password)"\s*:\s*")([^"]+)(")/gi, `$1${CREDENTIAL_REDACTION_MARKER}$3`);
}

// apra-fleet-tfx.8: the Publish PR / finalizeAbort PR-raising call sites now
// mint a just-in-time push+pr credential via `args.callTool('provision_vcs_auth',
// ...)` (ApraFleet.provisionVcsAuth) immediately before building/dispatching
// VCSModule's create-pull-request command -- so every mock-sprint scenario
// that reaches PR creation needs a working `callTool`, not just the small
// subset that opted in for self-heal/preflight coverage (apra-fleet-eft.75.3).
// This default answers 'provision_vcs_auth' with the same shape the real
// production tool returns on success (a leading '[OK]' line plus an
// 'expiresAt:' metadata line, AND the structuredContent half the orchestrator
// actually reads the expiry from -- see src/tools/provision-vcs-auth.ts and
// vcs-auth.mjs's provisionVcsAuthForMember(), which reads
// `structuredContent.expiresAt` inline (deliberately not extracted into its
// own named helper, since test/vcs-auth-extraction-facade.test.mjs pins
// vcs-auth.mjs's top-level declarations symbol-for-symbol and would fail on
// an added name) and, for any other tool
// name, a generic success -- so it never masks a genuinely-unexpected tool
// call as a failure. A scenario that needs to observe a provisioning
// failure, or assert on the exact provision_vcs_auth call args, still passes
// its own `callTool` override (see vcs-auth-preflight.test.mjs /
// vcs-auth-self-heal.test.mjs for that pattern applied directly against the
// exported callback factories).
//
// apra-fleet-tfx.8.4 fix: wiring `callTool` by default here (previously only
// opt-in) also activates createMcpChildIdAllocatorClient/dolt_push_mutex's
// MCP client whenever a scenario mints a new child bead or acquires the push
// mutex -- BOTH of those, unlike provision_vcs_auth/member_reservation/
// stop_prompt, are read through parseCoordinationToolResult(), which
// JSON.parse()s the tool's text and THROWS on anything that isn't valid JSON
// (see runner.js). The old generic `[OK] mock <name>` text is plain prose, not
// JSON, so any scenario that reaches one of these two tools (e.g. a reviewer
// newTasks response gets id-allocated via `bd create`) would fail every
// allocate/acquire call with "returned a non-JSON response" -- a real
// regression this default callTool must not silently mask. Answer both with
// valid, minimal JSON so the allocator/mutex client's own null-token/
// null-childId fallback paths take over exactly as they did when callTool was
// unwired (id derivation still falls back to `bd create --parent` locally;
// the mutex is effectively a no-op grant).
//
// apra-fleet-3swo.7.18: `vcs_credential_exec` (src/tools/vcs-credential-
// exec.ts) is server-side-only -- grep across packages/apra-fleet-se/test,
// /src and /fleet-sprint turns up zero hits -- so before this bead every mock
// sprint that reaches it (once apra-fleet-3swo.7.6 lands and starts
// dispatching it for the create-PR call) fell through to the generic
// `[OK] mock <name>` branch below with NO structuredContent, and every
// PR-raising scenario that depends on it would report a dispatch failure.
// Rather than hand-write a second, parallel canned PR response here,
// mockVcsCredentialExec() SUBSTITUTES the caller's placeholder(s) with the
// same two hard-coded mock tokens the credential-helper-read intercepts in
// buildMockFleetApi's executeCommand already answer with (the
// `$HOME/.fleet-git-credential-github`/`-azure-devops` branches around
// :932-936 -- MOCK_VCS_CREDENTIAL_TOKENS below is the single source of truth
// both sides read from) and then DISPATCHES the substituted command through
// that SAME executeCommand path. That is what lets the curl-interception,
// commandLog/commandLogDetailed recording and prCurlResponseQueue/
// gitGhFailurePattern/prExistsState simulation already built for the
// create-PR curl call keep working completely unchanged for a
// vcs_credential_exec-routed dispatch too, instead of forcing an edit to
// every one of the roughly fifty harness-default scenarios that reach that
// call. `executeCommand`, when supplied, must be the SAME mock fleet api's
// executeCommand a scenario's engine.executeFile() call is about to use --
// see the two defaultMockCallTool() call sites below, both of which now
// thread `buildMockFleetApi(...).executeCommand` through. Called with no
// argument (the pre-existing zero-arg signature every other caller in this
// file relies on), `executeCommand` is simply undefined and a
// vcs_credential_exec call throws loudly instead of silently no-op'ing, since
// nothing in this file's production code dispatches that tool yet (this bead
// is deliberately additive and inert).

// Mirrors the two credential-helper-read intercepts in executeCommand above
// (around :932-936) label-for-label -- kept as one map so the two can never
// drift apart. An unrecognised label intentionally has NO entry here: the
// real tool fails hard on a missing/unreadable credential helper rather than
// substituting an empty token, and this mock must fail the same way (that is
// exactly the label-mismatch bug those two exact-match executeCommand
// branches exist to catch).
// Request bodies staged through send_files (VCS file-based transport, see
// fleet-sprint/vcs-payload.mjs), keyed by the staged file's base name. The
// engine names each staged body with a random file name, so concurrent
// scenarios in one process never collide.
export const MOCK_STAGED_FILES = new Map();

// The absolute work folder defaultMockCallTool's member_detail reports, so the
// engine can resolve a member-side request-body path (POSIX mock member).
export const MOCK_MEMBER_WORK_FOLDER = '/mock-member/work';

// The same, for a mock Windows member (PowerShell or gitbash shell).
export const MOCK_WINDOWS_MEMBER_WORK_FOLDER = 'C:\\mock-member\\work';

/** Record every local file a send_files call carries, by base name. */
function recordMockSendFiles(toolArgs) {
    const paths = (toolArgs && Array.isArray(toolArgs.local_paths)) ? toolArgs.local_paths : [];
    for (const p of paths) {
        try {
            MOCK_STAGED_FILES.set(path.basename(p), readFileSync(p, 'utf8'));
        } catch { /* a missing local file is the caller's bug; leave it unrecorded */ }
    }
}

/** The staged request body a `--data-binary '@<path>'` curl argument names,
 *  or null when the command carries none / it was never staged. */
export function stagedCurlBody(cmd) {
    const m = /--data-binary '@([^']+)'/.exec(String(cmd));
    if (!m) return null;
    const name = m[1].split(/[\\/]/).pop();
    return MOCK_STAGED_FILES.has(name) ? MOCK_STAGED_FILES.get(name) : null;
}

/** Whether `cmd` is one of the engine's own request-body staging commands
 *  (the git-exclude of the staging directory, or the post-call delete of a
 *  staged body) -- bookkeeping around a VCS call, not part of what a
 *  publish-sequence assertion pins. */
export function isVcsPayloadStagingCommand(cmd) {
    let c = String(cmd);
    // A PowerShell member's commands arrive as -EncodedCommand (UTF-16LE base64).
    const enc = /^powershell -EncodedCommand (\S+)$/.exec(c);
    if (enc) c = Buffer.from(enc[1], 'base64').toString('utf16le');
    return (c.includes("'.apra-call/'") && c.includes('info/exclude')) || (/\.apra-call[\\/]vcs-body-[0-9a-f]+\.json/.test(c) && !/--data-binary/.test(c));
}

/** A VCS curl command with its staged request body appended (for substring
 *  assertions that used to read the inline -d JSON off the command). */
export function withStagedBody(cmd) {
    const body = stagedCurlBody(cmd);
    return body === null ? String(cmd) : `${cmd}\n${body}`;
}

/** A command log with each VCS curl's staged request body appended (see
 *  withStagedBody) -- for assertions about PR title/body text. */
export function withStagedBodies(commandLog) {
    return commandLog.map(withStagedBody);
}

// Reads the JSON request body back out of a VCSModule curl command: the
// staged `--data-binary '@<path>'` file (the mock member is POSIX). Returns
// null when absent/unparseable.
function extractMockCurlJson(cmd) {
    const text = stagedCurlBody(cmd);
    if (text === null) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

const MOCK_VCS_CREDENTIAL_TOKENS = {
    github: 'mock-vcs-module-token',
    'azure-devops': 'mock-azure-devops-pat',
    bitbucket: 'mock-bitbucket-api-token',
};

// apra-fleet-qeq1.6.1: the basic-auth USERNAME half of a label's credential,
// mirroring the `username=` line src/tools/vcs-credential-exec.ts reads from
// the same credential-helper stdout the token comes from. Only a label whose
// builder actually references {{vcs_username}}/{{vcs_username_inline}} needs
// an entry here -- github/azure-devops never do (see mockVcsCredentialExec's
// needsUsername check below), so they intentionally have none.
const MOCK_VCS_CREDENTIAL_USERNAMES = {
    bitbucket: 'mock-bitbucket-username',
};

// Minimal reimplementation of src/utils/shell-escape.ts's
// escapeShellArgInner/escapeShellArg for this mock only. Not imported from
// src directly: this file runs under plain `node --test`, not a TS/vitest
// loader (see the mock-sprint harness's own kb note on how a missing export
// degrades very differently under vitest's SSR transform vs. Node ESM's
// link-time failure), and the mock only ever substitutes the two fixed,
// plain-ASCII tokens in MOCK_VCS_CREDENTIAL_TOKENS above, so there is no
// byte-identical-escaping requirement to keep this in lockstep with the
// production escaper the way vcs-credential-exec.ts itself must be.
function mockEscapeShellArgInner(s) {
    return s.replace(/'/g, "'\\''");
}
function mockEscapeShellArg(s) {
    return `'${mockEscapeShellArgInner(s)}'`;
}

const VCS_CREDENTIAL_EXEC_REDACTION = '[REDACTED]';
// Same plain marker for the username half, mirroring
// src/tools/vcs-credential-exec.ts USERNAME_REDACTION: the marker must
// not reveal which value or type was
// scrubbed out.
const VCS_USERNAME_EXEC_REDACTION = '[REDACTED]';

/** Replace every occurrence of `secret` in `output`, and report how many. */
function redactVcsCredentialToken(output, secret) {
    if (!secret) return { text: output, count: 0 };
    const parts = output.split(secret);
    return { text: parts.join(VCS_CREDENTIAL_EXEC_REDACTION), count: parts.length - 1 };
}

/** Same shape as redactVcsCredentialToken, under the same plain marker. */
function redactVcsCredentialUsername(output, secret) {
    if (!secret) return { text: output, count: 0 };
    const parts = output.split(secret);
    return { text: parts.join(VCS_USERNAME_EXEC_REDACTION), count: parts.length - 1 };
}

/**
 * Builds a vcs_credential_exec result with EXACTLY the nine
 * structuredContent fields execResult() emits in
 * src/tools/vcs-credential-exec.ts (ok, reason, exitCode, stdout, stderr,
 * tokenRedactions, credentialLabel, memberId, memberName) -- field for
 * field, so a scenario asserting on this mock's shape is asserting on the
 * real tool's contract.
 */
function vcsCredentialExecResult(text, fields) {
    return {
        content: [{ text }],
        structuredContent: {
            ok: fields.ok ?? fields.reason === 'ok',
            reason: fields.reason,
            exitCode: fields.exitCode ?? null,
            stdout: fields.stdout ?? '',
            stderr: fields.stderr ?? '',
            tokenRedactions: fields.tokenRedactions ?? 0,
            credentialLabel: fields.credentialLabel ?? null,
            credentialScopeUrl: fields.credentialScopeUrl ?? null,
            credentialProvider: fields.credentialProvider ?? null,
            credentialMemberScoped: fields.credentialMemberScoped ?? null,
            credentialExpiresAt: fields.credentialExpiresAt ?? null,
            credentialResolvedBy: fields.credentialResolvedBy ?? 'default',
            requestedUrl: fields.requestedUrl ?? null,
            credentialFix: fields.credentialFix ?? null,
            memberId: fields.memberId ?? null,
            memberName: fields.memberName ?? null,
        },
    };
}

const VCS_TOKEN_PLACEHOLDER = '{{vcs_token}}';
const VCS_TOKEN_INLINE_PLACEHOLDER = '{{vcs_token_inline}}';
// apra-fleet-qeq1.6.1: the basic-auth username pair (see MOCK_VCS_CREDENTIAL_
// USERNAMES above and src/tools/vcs-credential-exec.ts's
// VCS_USERNAME_PLACEHOLDER/VCS_USERNAME_INLINE_PLACEHOLDER doc comments).
const VCS_USERNAME_PLACEHOLDER = '{{vcs_username}}';
const VCS_USERNAME_INLINE_PLACEHOLDER = '{{vcs_username_inline}}';

// A url-selected call (the server resolves the member credential git uses for
// that URL) resolves here as a member holding only provider-named credentials
// would: the provider of the URL's host names the label.
function mockLabelForUrl(url) {
    const host = (/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(String(url)) || /^(?:[^@/]+@)?([^:/]+):/.exec(String(url)) || [])[1] || '';
    if (/(^|\.)github\.com$/i.test(host)) return 'github';
    if (/(^|\.)bitbucket\.org$/i.test(host)) return 'bitbucket';
    if (/^(?:ssh\.)?dev\.azure\.com$|\.visualstudio\.com$/i.test(host)) return 'azure-devops';
    return undefined;
}

async function mockVcsCredentialExec(toolArgs, executeCommand) {
    const label = toolArgs && (toolArgs.label ?? (toolArgs.url ? mockLabelForUrl(toolArgs.url) : undefined));
    const memberId = (toolArgs && toolArgs.member_id) ?? null;
    const memberName = (toolArgs && toolArgs.member_name) ?? null;
    const who = { credentialLabel: label ?? null, memberId, memberName, credentialResolvedBy: toolArgs && toolArgs.url ? 'url' : (toolArgs && toolArgs.label ? 'label' : 'default') };
    const command = (toolArgs && toolArgs.command) || '';

    const hasBare = command.includes(VCS_TOKEN_PLACEHOLDER);
    const hasInline = command.includes(VCS_TOKEN_INLINE_PLACEHOLDER);
    if (!hasBare && !hasInline) {
        return vcsCredentialExecResult(
            `[FAIL] command must contain ${VCS_TOKEN_PLACEHOLDER} or ${VCS_TOKEN_INLINE_PLACEHOLDER} -- use execute_command for a command that needs no credential.`,
            { ...who, reason: 'placeholder_missing' },
        );
    }

    const token = MOCK_VCS_CREDENTIAL_TOKENS[label];
    if (!token) {
        return vcsCredentialExecResult(
            `[FAIL] Cannot read a VCS credential for label "${label}" (no mock credential-helper file registered for this label in the mock-sprint harness).`,
            { ...who, reason: 'credential_read_failed' },
        );
    }

    // Only a command that actually references a username placeholder needs
    // one -- mirrors vcs-credential-exec.ts's needsUsername check so a
    // token-only label (github, azure-devops) is completely unaffected.
    const needsUsername = command.includes(VCS_USERNAME_PLACEHOLDER) || command.includes(VCS_USERNAME_INLINE_PLACEHOLDER);
    const username = needsUsername ? (MOCK_VCS_CREDENTIAL_USERNAMES[label] || '') : '';
    if (needsUsername && !username) {
        return vcsCredentialExecResult(
            `[FAIL] Cannot read a VCS username for label "${label}" (no mock credential-helper username registered for this label in the mock-sprint harness), but the command references ${VCS_USERNAME_PLACEHOLDER}.`,
            { ...who, reason: 'username_empty' },
        );
    }

    if (!executeCommand) {
        throw new Error(
            'mock-sprint-harness: vcs_credential_exec was called but no `executeCommand` was threaded into ' +
                'defaultMockCallTool({ executeCommand }) -- wire it from the same buildMockFleetApi(...).executeCommand ' +
                "the scenario's engine.executeFile() call uses (see the two call sites below).",
        );
    }

    const finalCommand = command
        .replaceAll(VCS_TOKEN_PLACEHOLDER, mockEscapeShellArg(token))
        .replaceAll(VCS_TOKEN_INLINE_PLACEHOLDER, mockEscapeShellArgInner(token))
        .replaceAll(VCS_USERNAME_PLACEHOLDER, mockEscapeShellArg(username))
        .replaceAll(VCS_USERNAME_INLINE_PLACEHOLDER, mockEscapeShellArgInner(username));

    const res = await executeCommand({ command: finalCommand, member_id: toolArgs && toolArgs.member_id, member_name: memberName });
    const structured = res.structuredContent || {};
    const exitCode = typeof structured.exitCode === 'number' ? structured.exitCode : null;
    let outRedacted = redactVcsCredentialToken(structured.stdout ?? '', token);
    let errRedacted = redactVcsCredentialToken(structured.stderr ?? '', token);
    // The username is only scrubbed when this command actually substituted
    // one -- a token-only command must not start redacting an unrelated
    // string out of its own output (mirrors vcs-credential-exec.ts's
    // redactCredentials()).
    if (needsUsername) {
        const outU = redactVcsCredentialUsername(outRedacted.text, username);
        const errU = redactVcsCredentialUsername(errRedacted.text, username);
        outRedacted = { text: outU.text, count: outRedacted.count + outU.count };
        errRedacted = { text: errU.text, count: errRedacted.count + errU.count };
    }

    return vcsCredentialExecResult(
        `[OK] Ran credential-requiring command on "${memberName ?? memberId ?? '(unknown)'}" (exit ${exitCode}).`,
        {
            ...who,
            reason: 'ok',
            exitCode,
            stdout: outRedacted.text,
            stderr: errRedacted.text,
            tokenRedactions: outRedacted.count + errRedacted.count,
        },
    );
}

/**
 * A callToolFactory (runDevelopLoopScenario option) whose member_detail also
 * reports an OS and shell, for a scenario that needs the member's shell
 * settled (deploy.md Teardown runs only for a known shell). Everything else is
 * defaultMockCallTool's.
 */
export function settledShellCallTool({ os: memberOs = 'linux', shell = 'bash' } = {}) {
    return (executeCommand) => {
        const base = defaultMockCallTool({ executeCommand });
        return async (name, toolArgs, opts) => (name === 'member_detail'
            ? { content: [{ text: JSON.stringify({ vcsProvider: 'github', folder: memberOs === 'windows' ? MOCK_WINDOWS_MEMBER_WORK_FOLDER : MOCK_MEMBER_WORK_FOLDER, os: memberOs, shell }) }] }
            : base(name, toolArgs, opts));
    };
}

export function defaultMockCallTool({ executeCommand } = {}) {
    return async (name, toolArgs) => {
        // apra-fleet-647.1.2.1: provisionVcsAuthForMember now resolves the
        // member's provider via VCSModule.resolveProvider() -- a
        // 'member_detail' call BEFORE every provision_vcs_auth call -- so
        // this default must answer it with a registered 'github' provider
        // (the only provider any mock-sprint scenario configures today) or
        // every self-heal/preflight/PR-raise call site would start throwing
        // a "no registered VCS provider" ERROR: for every scenario that
        // relies on this default rather than its own callTool override.
        if (name === 'member_detail') {
            return { content: [{ text: JSON.stringify({ vcsProvider: 'github', folder: MOCK_MEMBER_WORK_FOLDER }) }] };
        }
        // The launch-time tier eligibility read (tier-eligibility.mjs): no
        // member declares model_tiers, so every member serves every tier and
        // a mock sprint runs exactly as without tier routing.
        if (name === 'list_members') {
            return { content: [{ text: JSON.stringify({ members: [] }) }] };
        }
        if (name === 'send_files') {
            recordMockSendFiles(toolArgs);
            return { content: [{ text: `[OK] mock send_files (${(toolArgs && toolArgs.local_paths || []).length} file(s))` }] };
        }
        if (name === 'provision_vcs_auth') {
            const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
            // apra-fleet-3swo.7.5: the orchestrator reads the credential expiry
            // from structuredContent.expiresAt now, not from the prose's
            // 'expiresAt:' metadata line, so this default must carry the
            // STRUCTURED half too or every mock-sprint scenario's preflight
            // cache would silently start seeing "no expiry tracked". Both
            // halves are kept, exactly as the real tool emits them
            // (src/tools/provision-vcs-auth.ts).
            return {
                content: [{ text: `[OK] Mock ${toolArgs && toolArgs.provider} credentials deployed on "${toolArgs && toolArgs.member_name}"\n  expiresAt: ${expiresAt}\n` }],
                structuredContent: { ok: true, reason: 'ok', expiresAt },
            };
        }
        if (name === 'child_id_allocator') {
            const action = toolArgs && toolArgs.action;
            if (action === 'allocate') {
                return { content: [{ text: JSON.stringify({ childId: null, token: null }) }] };
            }
            return { content: [{ text: JSON.stringify({ confirmed: true, released: true }) }] };
        }
        if (name === 'dolt_push_mutex') {
            const action = toolArgs && toolArgs.action;
            if (action === 'acquire') {
                return { content: [{ text: JSON.stringify({ granted: true, token: `mock-dolt-mutex-${Date.now()}` }) }] };
            }
            return { content: [{ text: JSON.stringify({ released: true }) }] };
        }
        if (name === 'vcs_credential_exec') {
            return mockVcsCredentialExec(toolArgs, executeCommand);
        }
        // The launch-time decision-notify check (send_message probe mode):
        // answer as a working setup -- a channel-capable session holds the
        // target -- so a mock sprint's launch log carries no warning.
        if (name === 'send_message' && toolArgs && toolArgs.probe) {
            return { content: [{ text: JSON.stringify({ probe: true, member_id: toolArgs.member_id, connected: true, channel_capable: true }) }] };
        }
        return { content: [{ text: `[OK] mock ${name}` }] };
    };
}

// apra-fleet-3swo.7.19: several standalone finalizeAbort()-level test files
// (mock-sprint-abort-pr.test.mjs, mock-sprint-azure-devops-vcs-publish.
// test.mjs, and similar) predate buildMockFleetApi() entirely -- they drive
// finalizeAbort() directly against a hand-rolled `command(cmd, opts) =>
// Promise<{ ok, output, error } | string>` mock, never an executeCommand from
// this file. Adapts that legacy shape into the `executeCommand({ command,
// member_id, member_name }) => Promise<{ structuredContent: { exitCode,
// stdout, stderr } }>` shape defaultMockCallTool()'s vcs_credential_exec
// branch expects, so those files can delegate to the SAME shared simulator
// (reusing its placeholder substitution and redaction) instead of
// re-implementing it locally. Always dispatches with `failSoft: true` (every
// production vcs_credential_exec-eligible call site already does, and this
// mirrors it), so `command` never throws here.
export function legacyCommandExecuteCommandAdapter(command) {
    return async ({ command: cmd, member_id, member_name }) => {
        const res = await command(cmd, {
            member_id,
            member_name,
            silent: true,
            failSoft: true,
            label: 'vcs_credential_exec dispatch (legacy command mock)',
        });
        return {
            structuredContent: {
                exitCode: res && res.ok ? 0 : 1,
                stdout: (res && res.output) || '',
                stderr: res && !res.ok ? (res.error || '') : '',
            },
        };
    };
}

// Same (cmd, cwd) => Promise<{ err, stdout, stderr }> signature as always,
// but `bd ...` commands are now routed through the record/replay layer in
// ./bd-replay.mjs (APRA_FLEET_BD_MOCK: replay recorded real-bd responses by
// default; =0 to run the real bd CLI exactly as before; =record to run real
// bd AND capture fixtures). Non-bd commands always exec for real.
export const runCmd = (cmd, cwd) => bdRunCmd(cmd, cwd);

export const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

// ---------------------------------------------------------------------------
// shared scenario-clone bootstrap (apra-fleet-38o8)
// ---------------------------------------------------------------------------
// Diagnosis behind these three helpers: the recurring real-bd-lane failure
// "[advanced-mock-runner-test] setupMinimal(<scenario>): bd create --silent
// did not return an epic id" was never a `bd create` defect, and it is not a
// transient. It is the DOWNSTREAM symptom of the preceding `bd init` having
// FAILED -- a non-zero exit that both setup() and setupMinimal() issued and
// then discarded, carrying on to create beads in a directory that has no
// beads database at all.
//
// Captured against the real bd CLI (bd version 1.1.0, 8e4e59d39), the two
// halves of that chain:
//
//   $ bd init                      # into a dir an earlier init already claimed
//     exit=1  stdout=""  stderr="Error:\n  Found existing Dolt database:
//              <dir>/.beads/embeddeddolt/<db>\n\nThis workspace is already
//              initialized. ... Aborting."
//   $ bd create -t epic "Epic: x" -d "probe" --silent   # in that same dir
//     exit=1  stdout="" (0 bytes)  stderr="Error: no beads database found
//              Hint: run 'bd where' ... or 'bd init' to create a new database"
//
// which rules out every competing explanation for the empty id:
//   - the id is NOT misrouted to stderr or prefixed: stderr carries no id at
//     all, and stdout is 0 bytes, not "prefix + id";
//   - it is NOT a transient Dolt lock/timeout: exit=1 is immediate and
//     deterministic, and the failing file's reported wall clock was ~1s;
//   - `--silent` IS honoured by this bd (`bd create --help`: "--silent
//     Output only the issue ID (for scripting)"), and a healthy clone answers
//     with exactly "<id>\n" -- 13 bytes for a 12-char id;
//   - the create genuinely failed, for the stated reason: no database.
//
// So the remedy is to fail AT the real failure (`bd init`) with `bd init`'s
// own evidence, never to retry a create that cannot succeed -- a retry loop
// here would just spend N attempts re-deriving "no beads database found" and
// would risk masking a genuine create failure, which is exactly what the bug
// asks not to happen. Both setup() and setupMinimal() (and every bead either
// of them creates, not just the epic) now route through the same helpers, so
// the two guards can no longer diverge.

// Every bd result the harness reports on, rendered uniformly: exit code +
// error message + verbatim stdout/stderr. Strictly richer than the ad-hoc
// describe() this replaces, which omitted the exit code.
export const describeBdResult = (label, res) => {
    if (!res) return `${label}: (not run)`;
    const exitCode = res.err ? (typeof res.err.code === 'number' ? res.err.code : 'unknown') : 0;
    return (
        `${label}: exit=${exitCode} err=${res.err ? JSON.stringify(res.err.message) : 'null'} ` +
        `stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
};

/**
 * `bd init` for a scenario's scratch clone, with its exit status actually
 * checked. Returns the init result so later failures can still quote it.
 *
 * `runCmdFn` (apra-fleet-38o8.2) is the injection seam this guard's own test
 * suite uses to simulate a failing/malformed `bd init` or `bd create` without
 * requiring a contended real-bd run: it defaults to the real `runCmd` above,
 * so every production call site (setup()/setupMinimal()) is unaffected.
 */
/**
 * The `bd init` command for a scenario's scratch clone. By default this is the
 * bare `bd init`, whose recorded form every existing fixture already carries.
 *
 * A scenario's Dolt database name is derived from its tempdir basename
 * (hyphens -> underscores). Dolt (MySQL-compatible) caps identifier length at
 * 64 chars, so a scenario with a long tag whose tempdir also carries a wide
 * (7-digit) process id can push that derived name past the limit, making a
 * bare `bd init` fail with "produces an invalid database name" -- a
 * host-dependent flake that has nothing to do with the scenario under test.
 * When the derived name would exceed the limit, we pass an explicit short
 * `--database` (Dolt db name only -- the issue-id prefix still comes from the
 * directory, so recorded ids are unchanged). The short name is derived from
 * the STABLE scenario key (basename minus the trailing -<timestamp>-<pid>), so
 * the recorded command string is deterministic and matches on replay.
 */
export function bdInitCommandForClone(tempDir) {
    const base = path.basename(tempDir);
    // Decide from the STABLE scenario key ONLY (basename minus the trailing
    // -<timestamp>-<pid>), never the volatile suffix: the recorded command must
    // be byte-identical at record and replay time, and it must not depend on
    // whether this host's pids are 6 or 7 digits. Worst case a tempdir suffix
    // adds `_<13-digit ms timestamp>_<up to 7-digit pid>` = 22 chars; if the
    // stable db name plus that worst case still fits Dolt's 64-char identifier
    // cap, a bare `bd init` is always safe on any host.
    const stableKey = base.replace(/-\d+-\d+$/, '');
    const stableDbName = stableKey.replace(/[^A-Za-z0-9]/g, '_');
    const WORST_CASE_SUFFIX = 22;
    if (stableDbName.length + WORST_CASE_SUFFIX <= 64) return 'bd init';
    const shortHash = crypto.createHash('sha1').update(stableKey).digest('hex').slice(0, 16);
    return `bd init --database md${shortHash}`;
}

export async function initScenarioClone(label, tempDir, runCmdFn = runCmd) {
    let initRes;
    try {
        initRes = await runCmdFn(bdInitCommandForClone(tempDir), tempDir);
    } catch (err) {
        // Real mode serves `bd init` from the shared template copy in
        // bd-replay.mjs rather than spawning bd, so this path can also throw a
        // raw fs error (a template that vanished mid-copy). Label it instead of
        // letting an opaque ENOENT surface with no scenario attached.
        throw new Error(
            `[advanced-mock-runner-test] ${label}: 'bd init' threw before producing a result ` +
                `(real mode serves it from the shared bd-init template -- see test/helpers/bd-replay.mjs). ` +
                `tempDir=${tempDir}\n  ${err && err.stack ? err.stack : String(err)}`,
        );
    }
    if (initRes.err) {
        throw new Error(
            `[advanced-mock-runner-test] ${label}: 'bd init' FAILED, so this clone has no beads database. ` +
                `Every later bd command in this scenario would fail downstream -- classically as an empty ` +
                `'bd create --silent' id ("Error: no beads database found"), which is the SYMPTOM, not the cause. ` +
                `tempDir=${tempDir}\n  ${describeBdResult('bd init', initRes)}`,
        );
    }
    return initRes;
}

// `bd create --silent` prints exactly the new bead's id and nothing else, so a
// well-formed answer is a single whitespace-free token. Empty is the reported
// failure; multi-token output means bd printed prose (an error, a warning, a
// hint) where an id belongs, which would otherwise be fed into the next
// command as if it were an id. Verified against all 351 recorded `--silent`
// creates under test/fixtures/bd-recordings: every successful one is a single
// token, so this cannot false-reject a real id.
const isBeadId = (value) => value.length > 0 && !/\s/.test(value);

/**
 * Issue one `bd create ... --silent` and return the created id, or throw with
 * the full evidence chain (the clone's `bd init` result plus this create's own
 * exit code / stdout / stderr).
 *
 * `runCmdFn` (apra-fleet-38o8.2): same injection seam as initScenarioClone()
 * above, defaulting to the real `runCmd`.
 */
export async function createBeadOrThrow(label, tempDir, createCmd, initRes, runCmdFn = runCmd) {
    const res = await runCmdFn(createCmd, tempDir);
    const id = (res.stdout ?? '').trim();
    if (!res.err && isBeadId(id)) return id;
    throw new Error(
        `[advanced-mock-runner-test] ${label}: ${JSON.stringify(createCmd)} did not return a bead id ` +
            `(parsed ${JSON.stringify(id)}). tempDir=${tempDir}\n` +
            `  ${describeBdResult('bd init', initRes)}\n` +
            `  ${describeBdResult('bd create', res)}`,
    );
}

/**
 * `runCmdFn` (apra-fleet-38o8.2): optional injection seam threaded through to
 * initScenarioClone()/createBeadOrThrow() below, defaulting to the real
 * `runCmd`. Every production call site omits it and is unaffected; the
 * guard's own test suite uses it to simulate a failing `bd init`/`bd create`
 * without a contended real-bd run.
 */
export async function setup(tempDirSuffix, runCmdFn = runCmd) {
    const tempDir = path.join(os.tmpdir(), `apra-fleet-mock-sprint-${tempDirSuffix}-${Date.now()}-${process.pid}`);
    await fs.mkdir(tempDir, { recursive: true });

    const label = `setup(${tempDirSuffix})`;
    const initRes = await initScenarioClone(label, tempDir, runCmdFn);

    // `--silent` returns the created id directly on stdout, from the exact
    // write just performed -- unlike a separate `bd list --json` + title
    // match immediately afterward, which reads back through bd's embedded
    // Dolt store and can lag behind a just-completed write on a cold/fresh
    // environment (observed in CI: a fresh `bd` install with no warmed-up
    // Dolt state hits this every time, even though sequential `bd create`
    // calls each fully complete -- exec()'s callback only fires on process
    // exit -- before the next command starts).
    const epicId = await createBeadOrThrow(label, tempDir, 'bd create -t epic "Epic: Fleet Member Management APIs" -d "This epic covers the implementation of member management APIs for apra-fleet-client. It includes registerMember, listMembers, and ensuring they integrate securely using fetch across the MCP JSON-RPC boundary." --silent', initRes, runCmdFn);
    const task1Id = await createBeadOrThrow(label, tempDir, 'bd create "Task: Implement registerMember in client.js" -d "Implement a registerMember(config) function in the ApraFleet API class. It should accept an object with name, prompt, url, token, etc., and map to the register_member tool." --silent', initRes, runCmdFn);
    const task2Id = await createBeadOrThrow(label, tempDir, 'bd create "Task: Implement listMembers in client.js" -d "Implement a listMembers() function in the ApraFleet API class. It should call the list_members tool and return the parsed JSON array of active fleet members." --silent', initRes, runCmdFn);

    await runCmdFn(`bd update ${task1Id} --parent ${epicId}`, tempDir);
    await runCmdFn(`bd update ${task2Id} --parent ${epicId}`, tempDir);

    const finalList = JSON.parse((await runCmdFn('bd list --json', tempDir)).stdout || '[]');
    const epicBead = finalList.find((b) => b.id === epicId);
    const task1 = finalList.find((b) => b.id === task1Id);
    const task2 = finalList.find((b) => b.id === task2Id);
    if (!epicBead || !task1 || !task2) {
        throw new Error(`[advanced-mock-runner-test] setup(${tempDirSuffix}): bd list --json did not include one or more just-created beads (epicId=${epicId}, task1Id=${task1Id}, task2Id=${task2Id}). Found ${finalList.length} bead(s): ${JSON.stringify(finalList.map((b) => b.id))}. tempDir=${tempDir}`);
    }

    // deploy.md / integ-test-playbook.md let runner.js's fs.existsSync probes
    // (via `node -e "require('fs').existsSync(...)"`) resolve to "found",
    // enabling the Deploy and Integ Test phases deterministically.
    await fs.writeFile(path.join(tempDir, 'deploy.md'), '# Deploy Apra Fleet Client\nrun `npm publish`');
    await fs.writeFile(path.join(tempDir, 'integ-test-playbook.md'), '# Integ Test\nRun `vitest e2e`');

    return { tempDir, epicBead, task1, task2 };
}

/**
 * Minimal setup variant for the apra-fleet-unw.16 develop/review-loop
 * scenarios below: an epic + N plain tasks, NO deploy.md/integ-test-
 * playbook.md (so those phases are deterministically skipped and don't need
 * their own mock branches), and returns the created task bead objects in
 * creation order so scenario code can address them by id without re-parsing
 * `bd list` output itself.
 */
/**
 * `runCmdFn` (apra-fleet-38o8.2): same injection seam as setup() above.
 */
export async function setupMinimal(tempDirSuffix, taskSpecs, runCmdFn = runCmd) {
    const tempDir = path.join(os.tmpdir(), `apra-fleet-mock-sprint-${tempDirSuffix}-${Date.now()}-${process.pid}`);
    await fs.mkdir(tempDir, { recursive: true });

    const label = `setupMinimal(${tempDirSuffix})`;
    const initRes = await initScenarioClone(label, tempDir, runCmdFn);
    // `--silent` returns the created id directly, from the write just
    // performed -- avoids a separate `bd list --json` + title match, which
    // reads back through bd's embedded Dolt store and can lag behind a
    // just-completed write on a cold/fresh environment (see setup() above).
    const epicId = await createBeadOrThrow(label, tempDir, `bd create -t epic "Epic: ${tempDirSuffix}" -d "Scenario epic for apra-fleet-unw.16 mock test." --silent`, initRes, runCmdFn);
    const epicBead = { id: epicId };

    const tasks = [];
    for (const spec of taskSpecs) {
        // apra-fleet-unw.17: `spec.priority` (e.g. 'P3') lets a scenario
        // create a task below the sprint's goal priority, for the A5
        // goal-priority exit-condition scenarios below.
        const priorityFlag = spec.priority ? ` -p ${spec.priority}` : '';
        // Same guard as the epic above (it used to have none here, so a failed
        // task create silently produced `bd update  --parent <epic>`).
        const id = await createBeadOrThrow(label, tempDir, `bd create "${spec.title}" -d "${spec.description || 'Scenario task.'}"${priorityFlag} --silent`, initRes, runCmdFn);
        await runCmdFn(`bd update ${id} --parent ${epicBead.id}`, tempDir);
        tasks.push({ id, title: spec.title });
    }

    return { tempDir, epicBead, tasks };
}

/**
 * Builds a deterministic mock FleetApi. Every executePrompt() call is
 * recorded into `dispatched` so the caller can assert on the exact sequence
 * of agentType dispatches, and can diff that sequence across repeated runs.
 * Every dispatched entry also carries `member` (opts.member_name) so tests
 * can assert on WHICH member a doer/reviewer dispatch landed on
 * (apra-fleet-unw.16 acceptance criterion 1: the doer pool must not
 * collapse to a single member when 2+ are configured).
 *
 * Every executeCommand() call is additionally recorded into `commandLog` in
 * dispatch order -- used to assert on the git/gh command-call log added by
 * apra-fleet-unw.14 (branch creation at sprint start, push + PR raise at
 * finalization) and, as of apra-fleet-unw.16, on the orchestrator-issued
 * `bd update --status=open` reopen calls (the reviewer must never issue
 * these itself -- see the reviewer-dispatch-prompt grep assertions below).
 *
 * `planReviewerMode` (apra-fleet-unw.15) controls the plan-reviewer mock's
 * behaviour:
 *   - 'reject-then-approve' (default): CHANGES_NEEDED (schema-valid JSON)
 *     on round 1, APPROVED on round 2+. Exercises the normal happy path.
 *   - 'always-reject-free-text': every round, the reviewer returns
 *     free-text containing the literal substring "APPROVED" inside a
 *     non-approving sentence ("This can NOT be APPROVED") and is never
 *     valid JSON. This must never be misread as an approval (no substring
 *     matching in runner.js's plan phase) and must exhaust the schema-repair
 *     loop every round, ultimately aborting the sprint via
 *     SprintPlanRejectedError with zero doer dispatches.
 *   - 'approve-immediately': APPROVED on round 1, every round. Used by the
 *     apra-fleet-unw.16 develop/review-loop scenarios below, which don't
 *     care about plan-phase re-planning and want to reach Develop in one
 *     round for a smaller, easier-to-reason-about dispatch sequence.
 *
 * `doerHandler(ctx)` / `reviewerHandler(ctx)` (apra-fleet-unw.16), when
 * provided, let a scenario override the doer/reviewer mock's behavior
 * (e.g. throw, lie about closing a bead, or return specific
 * reopenIds/newTasks) without needing a second, near-duplicate mock
 * builder. Each receives `{ opts, tempDir, runCmd, epicBead, reviewRound }`
 * and must return the same `{ content: [{ text }] }` shape `executePrompt`
 * itself returns. When omitted, sensible defaults (close every assigned
 * bead / approve-with-no-reopens) are used -- these defaults are what the
 * original run1/run2 happy-path scenario relies on.
 *
 * `plannerHandler(ctx)` (apra-fleet-eft.28.2) is the same override hook for
 * the fresh (non-streak-assignment) 'planner' dispatch specifically. Receives
 * `{ opts, tempDir, runCmd, epicBead }` and must return the same
 * `{ content: [...], structuredContent?: {...} }` shape `executePrompt`
 * itself returns -- e.g. `{ content: [...], structuredContent: { isError:
 * true, reason: 'dispatch_failed' } }` to simulate a fleet-level dispatch
 * failure (what execute_prompt now returns instead of hanging when a
 * member's interactive session's underlying claude process is dead).
 */
// apra-fleet-unw2.22 (N12 follow-up): the harvester contract check must
// genuinely validate that runner.js supplied real, non-trivial CONTENT for
// analysisText -- not merely that the prompt contains the
// static instructional label text buildHarvesterPrompt() always emits
// regardless of the underlying value. It previously used
// `/analysisText \(pre-computed by the orchestrator/.test(p)` etc., which
// is proven to still pass even when runner.js's buildAnalysisText()/
// buildCostAnalysis() silently return an empty string (see this bead's
// description). This helper extracts the actual fenced VALUE for
// analysisText (the fence chars are a variable-length run of
// backticks per buildHarvesterPrompt's collision-safe `fence()`, so the
// regex captures whatever fence length was actually used) and requires it
// to be non-trivially long once trimmed.
//
// Also fixes analysisArtifactFile: the previous
// `/analysisArtifactFile:\s*\S+/` regex used `\s*` (which matches `\n`)
// between the colon and the value, so a BLANK analysisArtifactFile let it
// skip straight over the following blank-line paragraph break and match
// into the next paragraph's first word ("analysisText"), silently passing.
// The fixed regex uses `[ \t]*` (line-internal whitespace only) and is
// anchored with `^`/`$` (via the `m` flag) so it can never cross a
// newline.
const MIN_NONTRIVIAL_LEN = 15;

export function checkHarvesterContract(prompt) {
    const missing = [];

    const artifactMatch = /^analysisArtifactFile:[ \t]*(\S+)[ \t]*$/m.exec(prompt);
    if (!artifactMatch || artifactMatch[1].trim().length === 0) {
        missing.push('analysisArtifactFile');
    }

    const analysisTextMatch = /analysisText \(pre-computed by the orchestrator[^\n]*\):\n(`{3,})\n([\s\S]*?)\n\1/.exec(prompt);
    if (!analysisTextMatch || analysisTextMatch[2].trim().length < MIN_NONTRIVIAL_LEN) {
        missing.push('analysisText');
    }

    if (!/Branch:\s*\S+\s*\(base:\s*\S+\)/.test(prompt)) {
        missing.push('base-branch/branch');
    }

    return missing;
}

// The three beads identity probes (fleet-sprint/beads-identity.mjs's
// BEADS_IDENTITY_PROBES), keyed by the override field a scenario names.
const BEADS_IDENTITY_PROBE_KEYS = [
    ['where', /^bd where( --json)?$/],
    ['syncRemote', /^bd config get sync\.remote( --json)?$/],
    ['repoRemote', /^git remote get-url origin$/],
    // The sprint-start tool version pin probes (same override map).
    ['bdVersion', /^bd --version$/],
    ['doltVersion', /^(?:& )?(?:dolt|"[^"]*[\/]\.apra-fleet[\/]bin[\/]dolt(?:\.exe)?") version$/],
];

/**
 * Answers one beads identity probe from a per-member override map (the
 * `beadsIdentity` option of buildMockFleetApi), or returns null when the
 * member/probe has no override so the caller falls through to its default.
 * Exported so a scenario with its own executeCommand can reuse it.
 */
export function answerBeadsIdentityProbe(overrides, member, command) {
    if (!overrides || !member) return null;
    const perMember = overrides[member];
    if (!perMember) return null;
    const cmd = String(command || '').trim();
    for (const [key, re] of BEADS_IDENTITY_PROBE_KEYS) {
        if (!re.test(cmd) || perMember[key] === undefined) continue;
        const value = perMember[key];
        if (value && typeof value === 'object' && value.fail !== undefined) {
            return mockCmdResult(1, '', String(value.fail));
        }
        return mockCmdResult(0, String(value), '');
    }
    return null;
}

/** The temp data dir this process made for itself, if any (removed at exit). */
let ownTestDataDir = null;

/**
 * Makes sure APRA_FLEET_DATA_DIR names a data dir of the tests' own, never the
 * real ~/.apra-fleet/data. The engine reads the orchestrator's KB config there,
 * so a mock sprint that saw the real one would switch the KB auth keeper on.
 * - Unset (any lane that does not set it, e.g. the slow lane's plain
 *   `node --test`): a temp data dir is created, set for this process and
 *   removed at exit.
 * - The real ~/.apra-fleet/data (of this home or, inside the test sandbox, of
 *   the real home): refused.
 * Every mock sprint calls it, in buildMockFleetApi. Returns the data dir.
 */
export function ensureTestDataDir(env = process.env) {
    if (!env.APRA_FLEET_DATA_DIR) {
        if (!ownTestDataDir) {
            const made = mkdtempSync(path.join(os.tmpdir(), 'apra-fleet-mock-data-'));
            ownTestDataDir = made;
            process.on('exit', () => { try { rmSync(made, { recursive: true, force: true }); } catch { /* best effort */ } });
        }
        env.APRA_FLEET_DATA_DIR = ownTestDataDir;
    }
    const dir = path.resolve(env.APRA_FLEET_DATA_DIR);
    const real = [os.homedir(), env.APRA_TEST_REAL_HOME].filter(Boolean).map((h) => path.resolve(h, '.apra-fleet', 'data'));
    if (real.includes(dir)) {
        throw new Error(`mock-sprint-harness: APRA_FLEET_DATA_DIR is the real ${dir}; tests must never use it. Unset it (a temp data dir is made) or point it at a test dir.`);
    }
    return dir;
}

/**
 * A fresh, empty instance-record directory (fleet-sprint/teardown.mjs) for
 * the next mock sprint of this process, set as APRA_FLEET_SPRINT_INSTANCE_DIR.
 * The data dir is shared by every test process of a run, so the records must
 * not live there: a record one scenario leaves would be torn down -- or block
 * a deploy -- in another. Every buildMockFleetApi call makes a new one; a
 * test that seeds a record reads the returned dir. Removed at exit.
 */
const madeInstanceDirs = [];
export function freshInstanceRecordDir(env = process.env) {
    const made = mkdtempSync(path.join(os.tmpdir(), 'apra-fleet-mock-instances-'));
    if (madeInstanceDirs.length === 0) {
        process.on('exit', () => {
            for (const d of madeInstanceDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
        });
    }
    madeInstanceDirs.push(made);
    env.APRA_FLEET_SPRINT_INSTANCE_DIR = made;
    return made;
}

export function buildMockFleetApi(tempDir, epicBead, dispatched, commandLog, options = {}) {
    ensureTestDataDir();
    freshInstanceRecordDir();
    const {
        planReviewerMode = 'reject-then-approve',
        doerHandler = null,
        // Optional (opts) => result override for the Streak Assignment
        // dispatch (the LLM fallback taken only when ready beads carry no lane
        // metadata). Absent: the default one-bead-per-streak JSON reply.
        streakAssignmentHandler = null,
        reviewerHandler = null,
        // apra-fleet-eft.28.2: optional (opts) => result override for the
        // Planner dispatch (the fresh, non-streak-assignment 'planner' call
        // only -- mirrors doerHandler/reviewerHandler). Lets a scenario
        // simulate a fleet-level dispatch failure (structuredContent:
        // { isError: true, reason: 'dispatch_failed' }, exactly what
        // execute_prompt now returns for a dead-PID interactive session
        // instead of hanging) at the Planner call site specifically, to
        // exercise runner.js's PLANNER_DISPATCH_RETRY_DELAYS_MS retry loop
        // and the terminal-error propagation through main()'s typed-abort
        // catch (publishState('terminal', ...)) end to end.
        plannerHandler = null,
        // apra-fleet-eft.72.2: optional (opts, tempDir, runCmd, epicBead,
        // planRound) => result override for the 'plan-reviewer' dispatch,
        // mirroring plannerHandler above. Lets a scenario script an exact
        // verdict sequence (e.g. CHANGES_NEEDED every round, with
        // taskAssignments/notes crafted from the real bead ids created by
        // this scenario) for the plan-cap-exhaustion deferral scenarios --
        // something the fixed `planReviewerMode` string switch below can't
        // express, since it never has access to real created bead ids. When
        // provided, this takes priority over `planReviewerMode` (but still
        // runs AFTER the promptHasScope contract check below, so that
        // regression guard stays in force for every scenario).
        planReviewerHandler = null,
        addExtraTaskDuringPlan = true,
        // apra-fleet-unw.17 additions:
        deployHandler = null,
        integHandler = null,
        finalReviewHandler = null,
        // Optional ({ opts, tempDir, runCmd, epicBead }) => result override for
        // the 'harvester' dispatch (it may also throw, e.g. a typed abort
        // AFTER the final review). Omitted: the default contract-checked mock.
        harvesterHandler = null,
        // apra-fleet-417.4: optional (opts, tempDir, runCmd, epicBead) =>
        // result override for the 'regression-test-runner' dispatch, mirroring
        // deployHandler/integHandler above. Only reachable when the scenario
        // has actually written regression-test-playbook.md into tempDir (see
        // runDevelopLoopScenario's `withRegressionPlaybook` option) -- the
        // real runner.js phase probes for that file and skips the dispatch
        // entirely otherwise, same as deploy.md/integ-test-playbook.md.
        regressionHandler = null,
        // Optional (cmd: string) => boolean predicate: when it returns
        // true for a given executeCommand() invocation, the mock returns a
        // nonzero-exit result (apra-fleet-1cb.1: normal data, no isError --
        // see mockCmdResult/isSpawnFailure above) instead of actually
        // running the command -- used to simulate a probe (or any other
        // command()) failure deterministically, without depending on real
        // filesystem/process flakiness.
        commandFailurePattern = null,
        // apra-fleet-unw2.4 (N4): per-member modeling. `commandLogDetailed`,
        // when provided, receives one `{ command, member }` entry per
        // executeCommand() call so a test can assert WHICH member each
        // git/gh/bd command was dispatched to (not just that it happened) --
        // the existing string-only `commandLog` is kept untouched for
        // backward compatibility. `memberGitState`, when provided, is a
        // Map<member, { ensuredBranches:Set, checkedOut:string|null }> that
        // simulates each member's git checkout independently: a
        // `git checkout -B <b>` (initial ensure) adds <b> to that member's
        // ensuredBranches and makes it current; a plain `git checkout <b>`
        // (the non-destructive re-ensure) only updates `checkedOut`. This
        // lets the 2-member regression test verify the branch-ensure reached
        // BOTH members' checkouts, which is exactly the state the pre-fix
        // (orchestrator-only ensure) failed to establish. The bd DB itself
        // still defaults to a single shared tempDir for every member (the
        // supported shared-workspace mode), so all existing single-workspace
        // tests are unaffected.
        commandLogDetailed = null,
        memberGitState = null,
        // Optional ({ command, member_name }) => result|undefined hook, called
        // for every executeCommand() before anything else. A test uses it to
        // observe the ORDER of member commands (e.g. a G-pull's `git fetch`)
        // relative to its own callTool events, to answer one member's
        // commands (e.g. a member beads set-up sequence), and to fail one
        // member's command: a returned non-undefined value is the command's
        // result.
        onCommand = null,
        // apra-fleet-unw2.9 (N11): injectable git/gh failure. Optional
        // (cmd: string) => boolean predicate, tested ONLY against `git `/
        // `gh ` commands (the ones this mock otherwise short-circuits to a
        // hardcoded success below). When it matches, the mock returns a
        // nonzero-exit result (apra-fleet-1cb.1: normal data, no isError --
        // matches src/tools/execute-command.ts) with `gitGhFailureMessage`
        // (or a default) as the failure text -- this is what lets a test
        // observe a git/gh failure path (e.g. `git push` rejected, `gh pr
        // create` erroring for a reason OTHER than "already exists") as
        // something OTHER than the unconditional "ok (mocked...)" success
        // every git/gh command got before this issue. Deliberately separate
        // from
        // `commandFailurePattern` above, which is never matched against
        // git/gh commands (see the intercept order below) -- that keeps
        // existing scenarios using `commandFailurePattern` for bd/node probe
        // failures unaffected.
        gitGhFailurePattern = null,
        gitGhFailureMessage = null,
        // apra-fleet-unw2.9 (N11): idempotent-PR-creation simulation. When
        // provided, this Set is used (instead of a call-local one) to track
        // which branches already have a mock-simulated open PR -- passing
        // the SAME Set into two successive buildMockFleetApi()/scenario
        // calls for the SAME branch simulates "run finalization again
        // against a branch that already has a PR from a prior run", which
        // is exactly the idempotency regression this issue guards against.
        // When omitted, a fresh, call-local Set is used (existing scenarios
        // -- which never re-run against the same branch twice -- are
        // unaffected either way).
        prExistsState = new Set(),
        // apra-fleet-eft.64.1: `git remote get-url origin`'s mocked stdout --
        // the Publish PR step (runner.js) now resolves and classifies this
        // URL (isHostedGithubRemote()) BEFORE deciding whether to attempt
        // `gh pr create` at all, so this mock must answer that specific
        // command with something the classifier accepts as hosted by
        // default -- otherwise every existing PR-creation scenario below
        // would silently divert onto the new non-hosted/direct-close path
        // instead of exercising `gh pr create` as they did before this
        // classifier existed. A scenario exercising the non-hosted path
        // (e.g. a `file://` sandbox mirror) overrides this explicitly.
        originUrl = 'https://github.com/mock-org/mock-repo.git',
        // apra-fleet-647.1.1.3: stateful VCSModule create-pull-request REST
        // response override -- an array of `{ status: number, body?: object
        // }` consumed ONE PER curl POST /pulls call (the last entry sticks
        // once the queue is down to one, same one-per-call/sticky-last
        // convention as dolt-sync-brackets.test.mjs's makeCommandMock), so a
        // scenario can simulate e.g. a 401 on the first PR-creation attempt
        // and a 201 on the retry after the reactive auth self-heal -- the
        // "dedicated handler" the comment on the default curl POST /pulls
        // branch below already asks for, since prExistsState's fixed
        // 201-then-422 shape cannot express an auth failure. Checked BEFORE
        // gitGhFailurePattern/prExistsState, so it fully overrides the
        // default simulation when provided; omitted (the default), the
        // existing 201/already-exists-422 behavior is completely unchanged.
        prCurlResponseQueue = null,
        // Existing-PR update path (find + PATCH on the already-exists
        // path): a Map branch -> { number, title, body } that the GitHub
        // create-PR mock records into and the find (GET .../pulls?head=) /
        // update (PATCH .../pulls/<n>) mocks read and rewrite. Share one Map
        // across scenarios (like prExistsState) to simulate a relaunch.
        prRecordState = new Map(),
        // Per-member beads identity overrides for the runner's beads identity
        // precondition (fleet-sprint/beads-identity-check.mjs), which probes
        // every member with `bd where --json`, `bd config get sync.remote
        // --json` and `git remote get-url origin` before the first mutating
        // bd command. DEFAULT (omitted): every member answers consistently --
        // `bd where` is synthesized from the shared tempDir by bd-replay.mjs,
        // sync.remote is unset, and origin is `originUrl` above -- so the
        // check passes. Shape: `{ [member]: { where?, syncRemote?,
        // repoRemote?, bdVersion?, doltVersion? } }` (the last two answer the
        // sprint-start `bd --version` / `dolt version` pin probes, which
        // otherwise answer with the engine's pins), each value either the raw stdout to answer with or
        // `{ fail: '<stderr>' }` for a nonzero exit. Only the members/probes
        // named are intercepted; everything else keeps the default answer.
        beadsIdentity = null,
        // Seeded beads memories for the sprint-start memory sweep
        // (fleet-sprint/beads-memory-hygiene.mjs). DEFAULT (omitted):
        // bd-replay.mjs answers `bd memories --json` with `{}`. Shape:
        // `{ [key]: value }`; when given, this mock answers the list from a
        // live copy, and each `bd forget <key>` deletes from it and appends
        // the key to `forgottenMemories` (an array the caller owns).
        beadsMemories = null,
        forgottenMemories = null,
        // Caller-owned object; receives `.live` (the live memory Map) so a
        // test can assert what is still stored after the sprint.
        memoriesSink = null,
    } = options;
    const prCurlResponseQueueLocal = prCurlResponseQueue ? [...prCurlResponseQueue] : null;
    const liveMemories = beadsMemories ? new Map(Object.entries(beadsMemories)) : null;
    if (memoriesSink && liveMemories) memoriesSink.live = liveMemories;

    let planRound = 0;
    let reviewRound = 0;
    let extraTaskAdded = false;
    /** member name -> the branch the engine last put it on (`git checkout [-B] <b>`), for `git rev-parse --abbrev-ref HEAD`. */
    const mockCheckedOut = new Map();
    // apra-fleet-02s.3: a schema-repair re-ask RESUMES the session that just
    // failed and sends a lean reminder prompt (no longer a self-contained
    // echo of the original prompt) -- so opts.prompt.startsWith('Final review
    // for sprint scope issue id(s):') can no longer distinguish a Final
    // Review repair round from a regular dev-loop Reviewer repair round; both
    // share agentType 'reviewer' and neither's repair prompt carries that
    // prefix anymore. Track the last FRESH (non-repair) 'reviewer' dispatch's
    // classification and reuse it for any resumed continuation, mirroring
    // what a real resumed session actually is: the same logical exchange.
    let lastFreshReviewerWasFinalReview = false;
    // apra-fleet-dnri: the session id this mock reports for every dispatch
    // (see the executePrompt wrapper at the bottom of this factory). A repair
    // round no longer arrives as `resume: true` -- it resumes the failed
    // attempt's own session BY ID, so every place that used to ask "is this a
    // resumed dispatch?" by comparing resume to true must accept that id too.
    const MOCK_SESSION_ID = 'mock-sprint-session-0001';
    const isResumedDispatch = (resume) => resume === true || resume === MOCK_SESSION_ID;

    const defaultDoerHandler = async ({ opts }) => {
        const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
        const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
        for (const id of ids) {
            await runCmd(`bd close ${id}`, tempDir);
        }
        return {
            content: [{
                text: JSON.stringify({
                    status: 'VERIFY',
                    closedIds: ids,
                    notes: 'Implemented the requested fleet client methods using fetch to hit the MCP JSON-RPC endpoints. Closed the assigned beads.'
                })
            }]
        };
    };

    const defaultReviewerHandler = async ({ opts, reviewRound: rRound }) => {
        // Scripted, deterministic scenario: reopen exactly once, on the
        // first review round, then approve on every subsequent round. No
        // Math.random() -- identical on every run. Per apra-fleet-unw.16,
        // the mock reviewer only ever RETURNS reopenIds -- it never runs
        // `bd update` itself; the runner (orchestrator) is responsible for
        // applying the transition. See the reviewer-dispatch-prompt grep
        // assertions in main() below, which confirm the prompt text itself
        // forbids the reviewer from mutating beads.
        if (rRound === 1) {
            const closedRes = await runCmd(`bd list --parent ${epicBead.id} --status=closed --json`, tempDir);
            const closedBeads = JSON.parse(closedRes.stdout || '[]').sort((a, b) => a.id.localeCompare(b.id));
            if (closedBeads.length > 0) {
                const target = closedBeads[0];
                return {
                    content: [{
                        text: JSON.stringify({
                            verdict: 'CHANGES_NEEDED',
                            notes: `The implementation for ${target.id} is missing error handling for 401 Unauthorized responses. Please fix.`,
                            reopenIds: [target.id],
                            newTasks: [],
                        })
                    }]
                };
            }
        }
        return {
            content: [{
                text: JSON.stringify({
                    verdict: 'APPROVED',
                    notes: 'Code logic is sound. Error handling and type definitions match the spec. Approved.',
                    reopenIds: [],
                    newTasks: [],
                })
            }]
        };
    };

    const api = {
        executeCommand: async (opts) => {
            // Same as the real fleet client (McpClient.request): a request
            // whose signal is already aborted -- the run was stopped with
            // requestStop() -- is rejected with code 'ABORTED' before it is
            // sent, which the workflow turns into a CancelledError.
            if (opts && opts.signal && opts.signal.aborted) {
                const aborted = new Error(`Request "execute_command" aborted before a response was received.`);
                aborted.code = 'ABORTED';
                throw aborted;
            }
            commandLog.push(opts.command);
            if (onCommand) {
                const injected = await onCommand({ command: opts.command, member_name: opts.member_name });
                if (injected !== undefined) return injected;
            }

            // apra-fleet-unw2.4 (N4): per-member command log + simulated
            // per-member git checkout state (see the option comments above).
            if (commandLogDetailed) {
                commandLogDetailed.push({ command: opts.command, member: opts.member_name });
            }
            if (memberGitState) {
                const m = opts.member_name || '(none)';
                if (!memberGitState.has(m)) memberGitState.set(m, { ensuredBranches: new Set(), checkedOut: null });
                const st = memberGitState.get(m);
                const ensureMatch = opts.command.match(/git checkout -B (\S+)/);
                if (ensureMatch) {
                    st.ensuredBranches.add(ensureMatch[1]);
                    st.checkedOut = ensureMatch[1];
                } else {
                    const coMatch = opts.command.match(/^git checkout (\S+)\s*$/);
                    if (coMatch) st.checkedOut = coMatch[1];
                }
            }

            // The KB write path reads the maintainer's checked-out branch before
            // every git command it runs there. Answer with the branch the member
            // was last put on (`git checkout -B/<b>`), independent of the
            // optional memberGitState model; unknown falls through below.
            {
                const mName = opts.member_name || '(none)';
                const co = opts.command.match(/git checkout (?:-B )?([^\s-]\S*)/);
                if (co) mockCheckedOut.set(mName, co[1]);
                if (/^git rev-parse --abbrev-ref HEAD\s*$/.test(opts.command) && mockCheckedOut.has(mName)) {
                    return mockCmdResult(0, mockCheckedOut.get(mName), '');
                }
            }

            // Beads identity probe overrides (see the `beadsIdentity` option
            // comment above). Checked first so a scenario can make ONE member
            // answer differently (or fail) while every other member keeps
            // the consistent default.
            if (beadsIdentity) {
                const override = answerBeadsIdentityProbe(beadsIdentity, opts.member_name, opts.command);
                if (override) return override;
            }

            // Seeded memories for the sprint-start memory sweep (see the
            // `beadsMemories` option comment above).
            if (liveMemories) {
                if (/^bd memories --json$/.test(opts.command)) {
                    return mockCmdResult(0, JSON.stringify(Object.fromEntries(liveMemories)), '');
                }
                const forgetMatch = /^bd forget (\S+)$/.exec(opts.command);
                if (forgetMatch) {
                    if (!liveMemories.has(forgetMatch[1])) return mockCmdResult(1, '', `Error: no memory with key "${forgetMatch[1]}"`);
                    liveMemories.delete(forgetMatch[1]);
                    if (forgottenMemories) forgottenMemories.push(forgetMatch[1]);
                    return mockCmdResult(0, `Forgot ${forgetMatch[1]}`, '');
                }
            }

            // apra-fleet-9te.4.1: Ensure Sprint Branch probes for a
            // pre-existing local branch via this exact rev-parse before
            // deciding whether to reuse it as-is or reset it to base.
            // Answer deterministically from this mock's per-member
            // checkout-state model (see memberGitState doc above) instead of
            // falling through to the generic git/gh "ok (mocked)" success
            // below, which would make every scenario look like the local
            // branch already exists and silently short-circuit the
            // reset-to-base fallback path this mock exists to exercise.
            const revParseMatch = /^git rev-parse --verify --quiet refs\/heads\/(\S+)/.exec(opts.command);
            if (revParseMatch) {
                const m = opts.member_name || '(none)';
                const st = memberGitState ? memberGitState.get(m) : null;
                if (st && st.ensuredBranches.has(revParseMatch[1])) {
                    return mockCmdResult(0, revParseMatch[1], '');
                }
                // apra-fleet-1cb.1: a real `git rev-parse --verify --quiet` for a
                // ref that doesn't exist is a normal nonzero exit (code 1, no
                // stdout/stderr) -- not an MCP-level dispatch failure -- exactly
                // like src/tools/execute-command.ts, which never sets isError for
                // a nonzero shell exit. Match that: no isError, just exit code 1.
                return mockCmdResult(1, '', '');
            }

            // apra-fleet-tfx.8: VCSModule's create-pull-request path never
            // dispatches `gh`. Two new non-git-prefixed call sites feed the
            // PR-raising flow instead, both intercepted here BEFORE the
            // generic git/gh block below so they never fall through to a real
            // exec() against tempDir (which has no such credential file and
            // no live network):
            //   1. the just-provisioned git-credential-helper SCRIPT
            //      ($HOME/.fleet-git-credential-<label>), read back by
            //      readMemberVcsCredentialToken() to learn the token
            //      provision_vcs_auth deployed -- answered with a fixed mock
            //      'password=' line, mirroring the real script's protocol/
            //      host/username/password output.
            //   2. VCSModule's `curl -sS -X POST ... /pulls` (GitHub) or
            //      `curl -sS -X POST .../pullrequests?api-version=...` (Azure
            //      DevOps) REST call itself -- answered with a fake JSON body
            //      + trailing HTTP status line (mirroring buildCreatePrCommand's
            //      `-w '\n%{http_code}'`), reusing the SAME prExistsState
            //      idempotency simulation the old `gh pr create` mock used to
            //      provide.
            //      apra-fleet-5co8.14.1: the ADO branch here only has to be
            //      hermetic BY DEFAULT for scenarios that supply no canned
            //      prCurlResponseQueueLocal at all (e.g. the preflight suite).
            //      The canned 201/409-TF401179 response queue and the
            //      already-exists response-mapping assertions for Azure
            //      DevOps belong to apra-fleet-lzfv.6 (same mutex file) -- do
            //      not build those out further here.
            //      The match is an EXACT per-provider file -- the label
            //      provision_vcs_auth deploys under is the provider name
            //      ('github' from defaultMockCallTool(), 'azure-devops' for
            //      the scenarios that override callTool with an Azure DevOps
            //      member) -- never a bare `.fleet-git-credential-` prefix:
            //      a prefix match hid a real label mismatch in runner.js
            //      (the PR-raise reading the github file for an Azure DevOps
            //      member). A read of any OTHER label falls through to the
            //      real exec() and fails like the missing file it is.
            if (/^\$HOME\/\.fleet-git-credential-github$/.test(opts.command)) {
                return mockCmdResult(0, 'protocol=https\nhost=github.com\nusername=x-access-token\npassword=mock-vcs-module-token\n', '');
            }
            if (/^\$HOME\/\.fleet-git-credential-azure-devops$/.test(opts.command)) {
                return mockCmdResult(0, 'protocol=https\nhost=dev.azure.com\nusername=\npassword=mock-azure-devops-pat\n', '');
            }
            // Existing-PR update path: find (GET) and update (PATCH). Always
            // intercepted so these never fall through to a real exec().
            if (/^curl(?:\.exe)? -sS -X (?:GET|PATCH)\b/.test(opts.command) && /\/(?:pulls|pullrequests)\b/.test(opts.command)) {
                if (/\/pullrequests\b/.test(opts.command)) {
                    // Azure DevOps: hermetic default -- no recorded PRs.
                    return mockCmdResult(0, `${JSON.stringify(/-X GET/.test(opts.command) ? { value: [] } : {})}\n200`, '');
                }
                const findMatch = /[?&]head=([^&']+)/.exec(opts.command);
                if (/-X GET/.test(opts.command) && findMatch) {
                    const ownerBranch = decodeURIComponent(findMatch[1]);
                    const branch = ownerBranch.slice(ownerBranch.indexOf(':') + 1);
                    const rec = prRecordState.get(branch);
                    const list = rec ? [{ number: rec.number, title: rec.title, body: rec.body, html_url: `https://github.com/mock-org/mock-repo/pull/${rec.number}` }] : [];
                    return mockCmdResult(0, `${JSON.stringify(list)}\n200`, '');
                }
                const patchMatch = /\/pulls\/(\d+)$/.exec(opts.command.trim());
                const payload = extractMockCurlJson(opts.command);
                if (patchMatch && payload) {
                    for (const [branch, rec] of prRecordState) {
                        if (String(rec.number) !== patchMatch[1]) continue;
                        prRecordState.set(branch, { ...rec, title: payload.title ?? rec.title, body: payload.body ?? rec.body });
                        return mockCmdResult(0, `${JSON.stringify({ number: rec.number, html_url: `https://github.com/mock-org/mock-repo/pull/${rec.number}` })}\n200`, '');
                    }
                }
                return mockCmdResult(0, `${JSON.stringify({ message: 'Not Found' })}\n404`, '');
            }
            const isAzureDevOpsCreatePr = /\/pullrequests\?/.test(opts.command);
            if (/^curl(?:\.exe)? -sS -X POST\b/.test(opts.command) && (/\/pulls\b/.test(opts.command) || isAzureDevOpsCreatePr)) {
                if (prCurlResponseQueueLocal && prCurlResponseQueueLocal.length > 0) {
                    const next = prCurlResponseQueueLocal.length > 1 ? prCurlResponseQueueLocal.shift() : prCurlResponseQueueLocal[0];
                    const resolved = typeof next === 'function' ? next() : next;
                    const bodyText = resolved.body !== undefined ? JSON.stringify(resolved.body) : '';
                    return mockCmdResult(0, `${bodyText}\n${resolved.status}`, '');
                }
                if (gitGhFailurePattern && gitGhFailurePattern.test(opts.command)) {
                    // A curl invocation itself still exits 0 even when the
                    // REST call fails -- this branch exists only for tests
                    // that want to simulate a genuine spawn-level failure of
                    // the curl command itself (rare; most "PR create failed"
                    // scenarios instead want a non-2xx/non-already-exists
                    // HTTP status, which prExistsState below cannot express,
                    // so those scenarios should prefer a dedicated handler).
                    return mockCmdResult(1, '', gitGhFailureMessage || `mock curl failure (injected) for: ${opts.command}`);
                }
                if (isAzureDevOpsCreatePr) {
                    // Azure DevOps' create-pull-request payload carries
                    // sourceRefName/targetRefName (full 'refs/heads/...'
                    // names), not GitHub's bare "head" field -- see
                    // buildAzureDevOpsCreatePrCommand in
                    // vcs-providers/azure-devops.mjs. No already-exists
                    // simulation here (that's lzfv.6's canned-queue scope);
                    // always answer with a hermetic default success.
                    //
                    // apra-fleet-j918.8.8: this body previously fabricated a
                    // `_links.web.href` field. A real Azure DevOps response
                    // carries no such field -- vcs-providers/azure-devops.mjs's
                    // pullRequestResponse.map (mapPullRequestResponse) reads
                    // ONLY `pullRequestId` from the body and constructs the
                    // browsable URL itself from org/project/repo context
                    // (webUrlField: null, "No web-URL field exists in the body
                    // -- it is constructed"), confirmed against a real
                    // node:http stub in test/vcs-http-stub.test.mjs's
                    // AZURE_CREATE_PR_201 fixture. The old `_links` field was
                    // silently ignored by every consumer (nothing in
                    // fleet-sprint/ ever read it) rather than causing a wrong
                    // result, but it was still a disagreement between this
                    // harness's assumed shape and the real one -- corrected
                    // here to match the fields the real API and the stub
                    // fixture actually return.
                    const body = JSON.stringify({
                        repository: { id: 'e1a2b3c4', name: 'mock-repo', project: { name: 'mock-project' } },
                        pullRequestId: 101,
                        codeReviewId: 101,
                        status: 'active',
                        sourceRefName: 'refs/heads/fleet-sprint/mock-sprint',
                        targetRefName: 'refs/heads/main',
                        title: 'Sprint PR',
                        url: 'https://dev.azure.com/mock-org/_apis/git/repositories/e1a2b3c4/pullRequests/101',
                    });
                    return mockCmdResult(0, `${body}\n201`, '');
                }
                const created = extractMockCurlJson(opts.command);
                const branch = created && typeof created.head === 'string' ? created.head : null;
                if (branch && prExistsState.has(branch)) {
                    const body = JSON.stringify({
                        message: 'Validation Failed',
                        errors: [{ message: `A pull request already exists for ${branch}. https://github.com/mock-org/mock-repo/pull/1` }],
                    });
                    return mockCmdResult(0, `${body}\n422`, '');
                }
                if (branch) prExistsState.add(branch);
                if (branch && created) prRecordState.set(branch, { number: 101, title: created.title, body: created.body });
                const body = JSON.stringify({ number: 101, html_url: 'https://github.com/mock-org/mock-repo/pull/101' });
                return mockCmdResult(0, `${body}\n201`, '');
            }

            // The engine's local git-exclude primitive (se-os-commands
            // ensureGitExcluded, POSIX dialect -- the mock members resolve to
            // POSIX) is a shell script, not a `git ...` command line, so the
            // generic block below would not catch it and a real exec() would
            // run it through the HOST shell (cmd.exe on Windows, where it is
            // not valid syntax). Answer it as a hermetic success instead;
            // its real-shell behaviour is covered by its own tests.
            if (/^if excl=\$\(git rev-parse --git-path info\/exclude /.test(opts.command)) {
                return mockCmdResult(0, '', '');
            }
            // The one-time is_blocked repair's marker probe and marker write
            // (ensureBlockedRecomputed) are POSIX shell too: answered
            // hermetically (marker absent, write succeeds) for the same reason.
            if (opts.command.includes(BEADS_RECOMPUTE_BLOCKED_MARKER)) {
                return mockCmdResult(0, /^if \[ -e /.test(opts.command) ? `${FILE_PROBE_ABSENT}\n` : '', '');
            }

            // git/gh commands (apra-fleet-unw.14's branch-ensure/push
            // steps) are intercepted rather than run for real: tempDir is a
            // bare `bd init` scratch directory, not a git repo with an
            // 'origin' remote, so there is nothing real to git-fetch/push
            // against here. This keeps the mock hermetic while still
            // exercising and asserting on runner.js's dispatch of these
            // commands.
            if (/^(git|gh)\s/.test(opts.command)) {
                // apra-fleet-unw2.9 (N11): injectable git/gh failure takes
                // priority over the PR-exists simulation below -- a test
                // that wants to observe a genuine (non-"already exists")
                // git/gh failure should get exactly that, deterministically.
                if (gitGhFailurePattern && gitGhFailurePattern.test(opts.command)) {
                    // apra-fleet-1cb.1: a real git/gh failure (auth, network,
                    // rejected push, etc.) is the underlying CLI exiting nonzero --
                    // the MCP execute_command call itself still succeeds (no
                    // isError), matching src/tools/execute-command.ts. Simulate
                    // that as a nonzero exit carrying the failure text, not isError.
                    return mockCmdResult(1, '', gitGhFailureMessage || `mock git/gh failure (injected) for: ${opts.command}`);
                }

                // Review diff base: before each reviewer / Final Review dispatch
                // the engine runs `git merge-base origin/<base> <branch>` and
                // requires a commit SHA back. Answer with a fixed one.
                if (/^git merge-base origin\/\S+ \S+\s*$/.test(opts.command)) {
                    return mockCmdResult(0, MOCK_REVIEW_MERGE_BASE_SHA, '');
                }

                // apra-fleet-eft.64.1: answer the Publish PR step's remote-
                // classification probe with `originUrl` (a hosted GitHub URL
                // by default -- see the option comment above) so this mock's
                // command() intercept has a real answer for the ONE git/gh
                // command the runner reads the mocked stdout of, rather than
                // falling through to the generic 'ok (mocked...)' text below
                // (which is not a real URL and would misclassify as
                // non-hosted).
                if (/^git remote get-url origin\b/.test(opts.command)) {
                    return mockCmdResult(0, originUrl, '');
                }

                // Retry salvage (GitHub #716): a retried doer's reset onto the
                // remote tip first reads `git rev-parse HEAD <remote>/<branch>`
                // and runs `git stash create`, parsing both outputs and failing
                // closed on anything unparseable. This mock has no real
                // checkout, so answer them as a clean, up-to-date one: HEAD
                // equals the remote tip and there is no tracked WIP (empty
                // stash output), i.e. nothing to salvage.
                if (/^git rev-parse HEAD \S+\s*$/.test(opts.command)) {
                    const sha = '0'.repeat(40);
                    return mockCmdResult(0, `${sha}\n${sha}\n`, '');
                }
                if (MOCK_TIP_DRIFT.on && /^git (?:-c \S+ )*(?:fetch|merge|reset|rebase|pull|push)\b/.test(opts.command)) {
                    const key = opts.member_name || '(none)';
                    MOCK_TIP_DRIFT.counters.set(key, (MOCK_TIP_DRIFT.counters.get(key) || 0) + 1);
                }
                if (/^git rev-parse --verify HEAD\s*$/.test(opts.command)) {
                    const key = opts.member_name || '(none)';
                    const drift = MOCK_TIP_DRIFT.on ? (MOCK_TIP_DRIFT.counters.get(key) || 0) : 0;
                    const base = MOCK_BRANCH_TIPS.get(key) || '0'.repeat(40);
                    return mockCmdResult(0, drift ? `${String(drift).padStart(8, 'd')}${base.slice(8)}` : base, '');
                }
                // The Teardown read at sprint start: the base branch has a
                // commit and, by default, no deploy.md in it.
                if (/^git rev-parse --verify origin\/\S+\s*$/.test(opts.command)) return mockCmdResult(0, '0'.repeat(40), '');
                if (/^git ls-tree --name-only \S+ -- deploy\.md\s*$/.test(opts.command)) return mockCmdResult(0, '', '');
                if (/^git status --porcelain\s*$/.test(opts.command)) {
                    return mockCmdResult(0, '', '');
                }
                if (/^git (?:-c \S+ )*stash create\s*$/.test(opts.command)) {
                    return mockCmdResult(0, '', '');
                }

                return mockCmdResult(0, 'ok (mocked -- no real git remote in this mock sprint)', '');
            }

            // apra-fleet-unw.17, A4 acceptance criterion 5: deterministic
            // command-failure injection for probe/other command() calls,
            // used by the probe-failure-skips-phase scenario below.
            if (commandFailurePattern && commandFailurePattern.test(opts.command)) {
                // apra-fleet-1cb.1: the probe/command this simulates (e.g. a
                // `node -e existsSync(...)` check) genuinely runs and exits
                // nonzero -- not an MCP dispatch failure -- so match
                // src/tools/execute-command.ts and return normal nonzero-exit
                // data instead of isError.
                return mockCmdResult(1, '', `mock command failure (injected) for: ${opts.command}`);
            }

            // apra-fleet-5co8.16: fail loudly instead of falling through to
            // runCmd() (which would exec this for real against tempDir --
            // there is no live network here, so this is exactly the shape of
            // the C4 regression: a `curl (6) Could not resolve host` error
            // instead of a clear unmocked-command failure). Every currently
            // known curl shape (GitHub /pulls, Azure DevOps /pullrequests,
            // the git-credential-helper script read) is intercepted by a
            // dedicated handler ABOVE this point, so reaching here with a
            // network-shaped command means either a new endpoint/provider
            // was added without a mock, or an existing mock's match regex
            // stopped matching -- both are harness bugs to fix, not commands
            // to run for real.
            if (isNetworkShapedCommand(opts.command)) {
                throw new Error(`mock-sprint-harness: unmocked network command reached the runCmd() fallback -- refusing to execute it against the real network. command=${redactNetworkCommandForLog(opts.command)}`);
            }

            // No stale intercepts here otherwise: runner.js's Deploy/Integ
            // probes, `bd show`/`bd update`/`bd create` reopen/newTasks
            // calls, etc. are executed for real against tempDir, same as
            // every other bd/node command below.
            const { err, stdout, stderr } = await runCmd(opts.command, tempDir);
            if (err) {
                // apra-fleet-1cb.1: match src/tools/execute-command.ts, which
                // only ever fails a call (no MCP result at all, or a caught
                // exception) on a genuine spawn/transport failure -- a
                // nonzero-exit `bd`/git/node invocation still returns a normal
                // ExecuteCommandResult with structuredContent.exitCode set, no
                // isError. Node's child_process exec() sets `err.code` to the
                // process's numeric exit code for an ordinary nonzero exit;
                // it is left undefined (or 'ENOENT') only when the process
                // itself never ran (e.g. couldn't spawn). Only THAT case is a
                // genuine dispatch-level failure here.
                if (isSpawnFailure(err)) {
                    return { isError: true, content: [{ text: stderr || err.message }] };
                }
                const exitCode = typeof err.code === 'number' ? err.code : 1;
                return mockCmdResult(exitCode, stdout, stderr);
            }
            return mockCmdResult(0, stdout, stderr);
        },
        executePrompt: async (opts) => {
            // Note: the workflow layer's agent() payload does NOT forward
            // opts.label into executePrompt (see
            // packages/apra-fleet-workflow/src/workflow/index.mjs, payload
            // only carries prompt/model/member/agent/etc.), so the Final
            // Review phase cannot be distinguished from the regular
            // per-round review via opts.label here. Both share agentType
            // 'reviewer'; distinguish by the (fixed, runner.js-authored)
            // prompt text instead -- apra-fleet-unw.17's buildFinalVerdictPrompt()
            // always starts with this exact prefix.
            //
            // apra-fleet-02s.3 / apra-fleet-dnri: that prefix is only present
            // on a FRESH dispatch (opts.resume === false). A schema-repair
            // round resumes the failed attempt's own session -- by session-id
            // string, not by boolean true -- with a lean reminder prompt that
            // carries no such prefix, so a resumed 'reviewer' call falls back
            // to whichever classification the last fresh dispatch had --
            // see lastFreshReviewerWasFinalReview above.
            const isFinalReview = opts.agent === 'reviewer' && (
                isResumedDispatch(opts.resume)
                    ? lastFreshReviewerWasFinalReview
                    // A KB-off sprint opens every prompt with the KB-off notice.
                    : [opts.prompt, opts.prompt.replace(withKbOffNotice(true, ''), '')]
                        .some((p) => p.startsWith('Final review for sprint scope issue id(s):'))
            );
            if (opts.agent === 'reviewer' && !isResumedDispatch(opts.resume)) {
                lastFreshReviewerWasFinalReview = isFinalReview;
            }
            // No longer gated on opts.agent === 'planner': this dispatch has
            // no vendored persona of its own (see the streakAssignment
            // schema comment in contracts.mjs) and runner.js deliberately
            // stopped setting agentType on it (activating the real
            // planner.md persona for this narrow, self-contained grouping
            // task caused the model to go exploring instead of answering
            // directly -- the root cause of a real dispatch-timeout bug).
            // Detect it by its distinctive prompt content instead.
            const isStreakAssignment = opts.prompt.includes('Ready bead ids:');
            // apra-fleet-eft.29.2: also record the per-call sprint_id the
            // FleetWorkflow agent() payload carries through to executePrompt
            // (see AgentOptions.sprint_id / apra-fleet-eft.29.1) -- this is
            // what lets a test confirm runSprintCycle's `agent` wrapper (the
            // sprintMutexId stamp in runner.js) actually reaches every real
            // dispatch call site, not just the ones exercised directly by an
            // execute-prompt.ts unit test.
            // apra-fleet-eft.78.4: also record the resolved `resume` value
            // (boolean|string, see AgentOptions.resume in
            // packages/apra-fleet-workflow/src/workflow/index.mjs) each
            // dispatch actually carried -- lets a test assert on runner.js's
            // per-role round-resume wiring (createRoundSessionRegistry) end
            // to end: a warm within-cycle resume carries the PRIOR round's
            // explicit session id string, a cross-cycle dispatch carries
            // `false`. Purely additive (a new object key); no existing
            // assertion reads/compares the whole `dispatched` entry shape.
            // apra-fleet-eft.79: also record the resolved `model` each dispatch
            // carried -- lets a worklist test assert per-streak tier values
            // (e.g. a standard streak resumed after a cheap streak dispatches
            // with model=standard). Purely additive, same rationale as the
            // `resume` key above.
            // `kbOff`: the execute_prompt kb_off flag (a KB-off sprint's
            // dispatches carry it); recorded only when the payload set it, so
            // every other dispatch record keeps its exact shape.
            dispatched.push({ agent: opts.agent, label: isFinalReview ? 'Final Review' : null, prompt: opts.prompt, member: opts.member_name, sprintId: opts.sprint_id, resume: opts.resume, model: opts.model, ...(opts.kb_off !== undefined ? { kbOff: opts.kb_off } : {}) });
            await sleep(DELAY_MS);

            // --- plan phase: planner ---
            if (opts.agent === 'planner' && !isStreakAssignment) {
                if (plannerHandler) {
                    return plannerHandler({ opts, tempDir, runCmd, epicBead });
                }
                if (addExtraTaskDuringPlan && !extraTaskAdded) {
                    extraTaskAdded = true;
                    // Contract enforcement (vendored planner.md Step 3): the
                    // model tier is recorded ONLY as beads `--metadata`
                    // ('{"model": "..."}') at creation time -- never in
                    // `--notes`. This mock planner obeys that contract so the
                    // suite exercises the same shape a real planner would
                    // produce, catching any future drift back to `--notes`.
                    // NOTE: the JSON arg is double-quoted with escaped inner
                    // quotes (NOT single-quoted) so it survives Windows
                    // cmd.exe, where single quotes are literal characters and
                    // would make bd reject the metadata as invalid JSON.
                    await runCmd('bd create -t task "Task: Add tests for API endpoints" --metadata "{\\"model\\": \\"standard-tier\\"}"', tempDir);
                    const list = JSON.parse((await runCmd('bd list --json', tempDir)).stdout || '[]');
                    const newTask = list.find((i) => i.title.includes('Add tests for API endpoints'));
                    if (newTask) {
                        await runCmd(`bd update ${newTask.id} --parent ${epicBead.id}`, tempDir);
                    }
                }
                return {
                    content: [{
                        text: JSON.stringify({ status: 'OK', notes: 'Analyzed the Fleet Member API epic. Ensured tasks exist for implementation and for e2e tests covering registerMember and listMembers.' })
                    }]
                };
            }

            // --- plan phase: plan-reviewer ---
            if (opts.agent === 'plan-reviewer') {
                planRound++;

                // Contract enforcement (vendored plan-reviewer.md Inputs +
                // agents/schemas/plan-reviewer-input.json, required: ["scope"]):
                // the dispatch prompt MUST supply the sprint root / scope to
                // review. Per plan-reviewer.md's missing-input behavior, a
                // dispatch without scope must return verdict CHANGES_NEEDED,
                // notes stating the scope is missing, and taskAssignments: [].
                // This mock obeys that CONTRACT rather than the runner's old
                // behavior: if runner.js ever reverts to a context-free
                // dispatch (no scope / no sprint root id), the plan is never
                // approved and the sprint fails -- a tripwire on regression.
                const promptHasScope = /scope/i.test(opts.prompt) && opts.prompt.includes(epicBead.id);
                if (!promptHasScope) {
                    return {
                        content: [{
                            text: JSON.stringify({
                                verdict: 'CHANGES_NEEDED',
                                notes: 'Dispatch prompt did not supply the sprint root / scope to review (plan-reviewer-input.json required key "scope" missing).',
                                taskAssignments: [],
                            })
                        }]
                    };
                }

                if (planReviewerHandler) {
                    return planReviewerHandler({ opts, tempDir, runCmd, epicBead, planRound });
                }

                // apra-fleet-unw.15: plan-reviewer responses are now
                // schema-validated JSON (contracts.mjs `planReviewerVerdict`)
                // consumed via agent()'s { schema } option, not free text.
                if (planReviewerMode === 'always-reject-free-text') {
                    // Deliberately NOT JSON, and deliberately contains the
                    // substring "APPROVED" inside a rejection sentence --
                    // this must never be misread as an approval, and must
                    // exhaust agent()'s bounded schema-repair loop (it can
                    // never be coerced into schema-valid JSON) every round.
                    return { content: [{ text: 'This can NOT be APPROVED: the DAG is still missing a documentation task.' }] };
                }

                if (planReviewerMode === 'approve-immediately' || planRound >= 2) {
                    return {
                        content: [{
                            text: JSON.stringify({
                                verdict: 'APPROVED',
                                notes: 'Code looks solid. We have tasks for implementation and tests.',
                                taskAssignments: [],
                            })
                        }]
                    };
                }

                return {
                    content: [{
                        text: JSON.stringify({
                            verdict: 'CHANGES_NEEDED',
                            notes: 'Ensure you also add a documentation task.',
                            taskAssignments: [],
                        })
                    }]
                };
            }

            // --- develop phase: streak grouping (still agentType 'planner') ---
            // apra-fleet-unw.16: the runner now dispatches this with a
            // schema (contracts.mjs `streakAssignment`) and actually
            // consumes the result -- the mock returns real, schema-valid
            // JSON (one bead per streak, covering every ready bead id
            // exactly once) rather than free text, so the "real
            // consumption" path is exercised, not the invalid-output
            // fallback.
            if (isStreakAssignment) {
                if (streakAssignmentHandler) return streakAssignmentHandler({ opts, tempDir });
                const idsMatch = opts.prompt.match(/Ready bead ids:\s*(.+)/);
                const ids = idsMatch ? idsMatch[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
                return { content: [{ text: JSON.stringify({ streaks: ids.map((id) => [id]) }) }] };
            }

            // --- develop phase: doer ---
            if (opts.agent === 'doer') {
                // Contract enforcement (vendored doer.md Inputs +
                // agents/schemas/doer-input.json, required: ["branch"]): the
                // dispatch prompt MUST supply the sprint track branch to
                // work on. Per doer.md's missing-input behavior, a doer
                // dispatched without a branch must return status "BLOCKED"
                // (closedIds: []) instead of guessing whatever branch is
                // checked out. Enforced here at the dispatch seam -- BEFORE
                // any scenario's doerHandler override runs -- so every doer
                // path obeys the CONTRACT uniformly: if runner.js ever drops
                // the branch from buildDoerPrompt, no bead is ever
                // worked/closed and the sprint fails, tripping this
                // regression.
                //
                // Skipped on a RESUMED dispatch (apra-fleet-dnri: resume is
                // boolean true OR this mock's session id, since a
                // schema-repair round now resumes the failed attempt's own
                // session by id): the max_turns-exhaustion resume path sends
                // a short "continue where you left off" nudge, not a fresh
                // prompt -- the branch was already established in the session
                // being resumed, so this gate would otherwise misfire on
                // every resume attempt regardless of what the real prompt
                // said.
                if (!isResumedDispatch(opts.resume) && !/Sprint track branch to work on:\s*\S+/.test(opts.prompt)) {
                    return {
                        content: [{
                            text: JSON.stringify({
                                status: 'BLOCKED',
                                closedIds: [],
                                notes: 'Sprint track branch was not specified in the dispatch prompt (doer-input.json required key "branch" missing).',
                            })
                        }]
                    };
                }
                const handler = doerHandler || defaultDoerHandler;
                return handler({ opts, tempDir, runCmd, epicBead });
            }

            // --- review phase: reviewer (dev-loop review; final review handled separately below) ---
            if (opts.agent === 'reviewer' && !isFinalReview) {
                reviewRound++;
                const handler = reviewerHandler || defaultReviewerHandler;
                return handler({ opts, tempDir, runCmd, epicBead, reviewRound });
            }

            // --- final review (apra-fleet-unw.17, A6) ---
            //
            // Default mock: an EVIDENCE-BASED final reviewer, not a blind
            // rubber stamp. It parses the real evidence runner.js's
            // buildFinalVerdictPrompt() embeds in the prompt text (open
            // goal-priority bead count, deploy/integ failure markers) and
            // returns a verdict actually derived from that evidence --
            // deliberately NOT a hardcoded PASS -- so this mock can never
            // accidentally paper over the exact "rubber-stamped success" bug
            // (A6) this test suite exists to catch. `finalReviewHandler`
            // lets a scenario override this when it wants to control the
            // verdict directly instead (e.g. to test a hard-FAIL response).
            if (isFinalReview) {
                if (finalReviewHandler) {
                    return finalReviewHandler({ opts, tempDir, runCmd, epicBead });
                }
                const openMatch = opts.prompt.match(/(\d+) bead\(s\) still open at or above goal priority/);
                const openCount = openMatch ? Number(openMatch[1]) : 0;
                const hasDeployFailure = opts.prompt.includes('Deploy phase FAILED');
                const hasIntegFailure = opts.prompt.includes('Integration tests FAILED');
                if (openCount > 0 || hasDeployFailure || hasIntegFailure) {
                    return {
                        content: [{
                            text: JSON.stringify({
                                verdict: 'FAIL',
                                notes: `Evidence-based FAIL: ${openCount} open goal-priority bead(s), deployFailure=${hasDeployFailure}, integFailure=${hasIntegFailure}.`,
                            })
                        }]
                    };
                }
                return {
                    content: [{
                        text: JSON.stringify({
                            verdict: 'PASS',
                            notes: 'All goal-priority beads closed, last review APPROVED, deploy/integ phases (if any) succeeded. Excellent velocity and solid implementation.',
                        })
                    }]
                };
            }

            // --- deploy phase (apra-fleet-unw.17, A4: schema-validated) ---
            if (opts.agent === 'deployer') {
                if (deployHandler) return deployHandler({ opts, tempDir, runCmd, epicBead });
                return {
                    content: [{
                        text: JSON.stringify({
                            deployed: true,
                            notes: 'Successfully ran `npm publish` and published @apralabs/apra-fleet-client to the local registry.',
                        })
                    }]
                };
            }

            // --- integ test phase (apra-fleet-unw.17, A4: schema-validated) ---
            if (opts.agent === 'integ-test-runner') {
                if (integHandler) return integHandler({ opts, tempDir, runCmd, epicBead });
                // apra-fleet-66u.2: a real integ-test-runner closes the
                // bead(s) named in its own "verification-closure: <ids>."
                // prompt clause once it confirms they hold -- the default
                // mock must do the same, or any scenario relying on this
                // default (no integHandler override) can never see its own
                // --issue target (a decomposed parent once it has children)
                // actually close, which now genuinely blocks sprint
                // completion (apra-fleet-66u.1 correctly requires it, via
                // the pre-existing stillOpenVerifyIds/verifyEverIds gate).
                const verifyMatch = opts.prompt.match(/verification-closure:\s*([^.]+)\./);
                const verifyIds = verifyMatch ? verifyMatch[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
                for (const id of verifyIds) {
                    await runCmd(`bd close ${id} --reason "Verified against the deployed build."`, tempDir);
                }
                return {
                    content: [{
                        text: JSON.stringify({
                            featuresClosed: 2,
                            issuesCreated: 0,
                            passed: true,
                            bugsFiled: [],
                            summary: verifyIds.length > 0
                                ? `All vitest e2e specs passed successfully. Verified and closed: ${verifyIds.join(', ')}.`
                                : 'All vitest e2e specs passed successfully.',
                        })
                    }]
                };
            }

            // --- regression test phase (apra-fleet-417.4: schema-validated) ---
            //
            // Once-per-sprint, informational, only dispatched when
            // regression-test-playbook.md exists in tempDir (see
            // runDevelopLoopScenario's `withRegressionPlaybook` option). Not
            // reached by any existing scenario that omits that flag -- the
            // real probeFileExists('regression-test-playbook.md') check in
            // runner.js skips the phase entirely without it, same as the
            // Deploy/Integ phases above without deploy.md/integ-test-
            // playbook.md.
            if (opts.agent === 'regression-test-runner') {
                if (regressionHandler) return regressionHandler({ opts, tempDir, runCmd, epicBead });
                return {
                    content: [{
                        text: JSON.stringify({
                            passed: true,
                            sections: [{ name: 'Mock suite', passed: true }],
                            bugsFiled: [],
                            summary: 'Mock regression pass: every playbook part green.',
                        })
                    }]
                };
            }

            // --- harvest phase (apra-fleet-unw.17, A6: schema-validated;
            //     apra-fleet-unw2.10, N12: contract enforcement) ---
            //
            // The vendored harvester-input.json requires
            // analysisArtifactFile/analysisText/base-branch/branch (see agents/harvester.md's own "Missing-input
            // behavior": a contract-obeying harvester returns FAILED, never
            // fabricates a substitute, if any of these is absent from its
            // dispatch). This mock now enforces that for real -- it is NOT
            // enough for the runner to merely include SOME text; each
            // required input must be genuinely present in the prompt this
            // dispatch actually received. Prior to apra-fleet-unw2.10 the
            // runner told the harvester these were UNAVAILABLE; this check
            // fails loudly if that regression ever comes back.
            if (opts.agent === 'harvester' && harvesterHandler) {
                return harvesterHandler({ opts, tempDir, runCmd, epicBead });
            }
            if (opts.agent === 'harvester') {
                const missing = checkHarvesterContract(opts.prompt);
                if (missing.length > 0) {
                    return {
                        content: [{
                            text: JSON.stringify({
                                status: 'FAILED',
                                notes: `Missing required harvester input(s): ${missing.join(', ')}.`,
                            })
                        }]
                    };
                }
                return {
                    content: [{
                        text: JSON.stringify({
                            status: 'OK',
                            notes: 'Harvested API usage patterns to memory. Updated context docs.',
                        })
                    }]
                };
            }

            // Any agentType reaching here means runner.js dispatched something
            // this mock doesn't know about -- fail loudly instead of silently
            // falling through to a generic stub (that's exactly the bug this
            // test exists to catch).
            throw new Error(`advanced-mock-runner-test: unhandled agentType '${opts.agent}' (label=${opts.label})`);
        }
    };

    // apra-fleet-dnri: report a session id on EVERY executePrompt reply, the
    // way a resume-capable provider's execute_prompt does. A schema-repair
    // re-ask no longer passes a bare boolean `true` (which execute_prompt
    // resolves to the member's single globally-stored LAST session, shared
    // across every role); it names the failed attempt's own session id
    // EXPLICITLY, as a string. With no id ever reported, every repair round
    // here would take the workflow's loud DEGRADED fallback and dispatch with
    // `resume: false` -- indistinguishable from a fresh dispatch, which is
    // exactly what the resume-keyed classifications above rely on being able
    // to tell apart. Merged into (never replacing) whatever structuredContent
    // a handler already returned, so the dispatch-failure simulations
    // (structuredContent: { isError: true, reason: ... }) keep working.
    //
    // apra-fleet-ot2z.22: a handler that reports its OWN sessionId (the
    // round-resume scenarios mint a distinct id per dispatch to assert
    // runner.js's registry wiring) always wins over MOCK_SESSION_ID -- but
    // only an OMITTED sessionId key falls through to the default below.
    // Before this default existed, a handler could simulate "no resume
    // capability" simply by never setting sessionId on its returned
    // structuredContent; now that omission always inherits MOCK_SESSION_ID,
    // the ONLY way left to express the no-resume-capability / DEGRADED
    // fresh-session path is for the handler to set `sessionId: null`
    // EXPLICITLY (a present-but-falsy key beats hasOwnProperty, so the
    // object-spread merge below keeps it instead of filling in the
    // default) -- see NO_SESSION_ID_MARKER, exported so scenario code
    // doesn't have to spell out the literal `null` inline.
    const rawExecutePrompt = api.executePrompt;
    api.executePrompt = async (opts) => {
        const result = await rawExecutePrompt(opts);
        if (!result || typeof result !== 'object') return result;
        const handlerStructured = result.structuredContent || {};
        return {
            ...result,
            // Like the real execute_prompt: a tier request resolves to itself
            // (a literal model id resolves to no tier).
            structuredContent: {
                sessionId: MOCK_SESSION_ID,
                ...(opts && (opts.model === 'cheap' || opts.model === 'standard' || opts.model === 'premium')
                    ? { resolved_tier: opts.model, resolved_model: `mock-model-${opts.model}` }
                    : {}),
                ...handlerStructured,
            },
        };
    };

    return api;
}

export async function teardown(tempDir) {
    if (!tempDir) return;
    let retries = 8;
    while (retries > 0) {
        try {
            // Windows can hold file handles open briefly after child
            // processes (bd CLI) exit; retry on EBUSY.
            await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
            return;
        } catch (e) {
            if (e.code === 'EBUSY' && retries > 1) {
                retries--;
                await sleep(400);
            } else {
                console.error('Could not fully clean up temp dir:', tempDir, e.message);
                return;
            }
        }
    }
}

export async function runOnce(tag, planReviewerMode = 'reject-then-approve') {
    const { tempDir, epicBead } = await setup(tag);
    const dispatched = [];
    const commandLog = [];
    let passed = false;
    try {
        const mockFleetApi = buildMockFleetApi(tempDir, epicBead, dispatched, commandLog, { planReviewerMode });
        // apra-fleet-20i.1.2: thread this scenario's own tag through as
        // logPrefix (apra-fleet-20i.1.1's third FleetWorkflow constructor
        // arg) so every [Workflow Log]/[Dispatch]/[Command] line this run
        // produces is identifiable when scenarios interleave in test output.
        // The real single-sprint CLI path (bin/cli.mjs) constructs
        // `new FleetWorkflow(fleetApi)` with no third arg and keeps the
        // default '' prefix -- unaffected by this change.
        const workflow = new FleetWorkflow(mockFleetApi, { targetRepo: tempDir }, `[${tag}] `);
        const engine = new WorkflowEngine(workflow);

        // apra-fleet-eft.70.2: phase-tagged command activity log. FleetWorkflow
        // (an EventEmitter) emits 'activity:start' for every command()/agent()
        // call -- INCLUDING journal-replayed cache hits (see
        // packages/apra-fleet-workflow/src/workflow/index.mjs's command()) --
        // carrying the exact `command` text and the `phase` title active at
        // dispatch time (opts.phase || this._currentPhase()). Listening here
        // (rather than reconstructing phase boundaries from commandLog's flat
        // string order) gives the full-DB-fetch tripwire test
        // (test/full-db-fetch-tripwire.test.mjs) a reliable, source-independent
        // way to group commands by the phase step they ran in.
        const activityLog = [];
        workflow.on('activity:start', (meta) => {
            if (meta && meta.type === 'command') {
                activityLog.push({ phase: meta.phase, command: meta.command });
            }
        });

        // apra-fleet-unw.14: runner.js now validates a full CLI->runner arg
        // contract (branch/base_branch/members are required; goal/max_cycles
        // are optional with defaults) before any dispatch, and uses
        // branch/base_branch for the git checkout/push/PR steps below.
        const scriptPath = path.join(__dirname, '../../fleet-sprint/runner.js');
        const result = await engine.executeFile(scriptPath, {
            target_issue: epicBead.id,
            members: ['local'],
            branch: uniqueMockBranch(tag),
            base_branch: 'main',
            goal: 'P1/P2',
            max_cycles: 5,
            // apra-fleet-3swo.7.18: thread this scenario's own executeCommand
            // through so a vcs_credential_exec call (once apra-fleet-3swo.7.6
            // lands) delegates its create-PR dispatch to the SAME curl
            // interception this mock fleet api already provides -- see the
            // header comment above defaultMockCallTool().
            callTool: defaultMockCallTool({ executeCommand: mockFleetApi.executeCommand }),
        }, true);

        // bd list hides closed issues by default -- pass --all so the final
        // state assertion actually sees closed beads.
        const finalBeadsRaw = JSON.parse((await runCmd('bd list --all --json', tempDir)).stdout || '[]');
        const finalBeads = finalBeadsRaw
            .map((b) => ({ title: b.title, status: b.status }))
            .sort((a, b) => a.title.localeCompare(b.title));

        // apra-fleet-x8r.5: unlike runRejectedPlanScenario/
        // runDevelopLoopScenario, runOnce() has no inner try/catch that
        // swallows the run's error into a returned value -- engine.executeFile()
        // above is awaited directly, so a thrown error skips straight past
        // this line to the finally block below with `passed` still false.
        // No change needed here; verified while auditing the other two.
        passed = true;
        return { dispatched, result, finalBeads, commandLog, activityLog, epicBeadId: epicBead.id };
    } finally {
        // apra-fleet-20i.1.2: explicit per-scenario END marker (distinct
        // from the generic withScenarioMarkers() START/END pair used by
        // individual test files -- this one is keyed on the harness's own
        // `tag`, which every dispatch/log line above was just prefixed
        // with, so the two are trivially correlated in raw test output).
        console.log(`=== END scenario: ${tag} (${passed ? 'PASS' : 'FAIL'}) ===`);
        await teardown(tempDir);
    }
}

/**
 * apra-fleet-unw.15 scenario: the plan-reviewer never approves (always
 * returns non-JSON free text containing "APPROVED" inside a rejection
 * sentence, exhausting the schema-repair loop every round). Expects
 * engine.executeFile() to REJECT -- with a PlanReviewDispatchFailedError
 * (apra-fleet-9ta.4: persistent non-JSON output never yields a usable
 * verdict, so the review channel never came back, which is distinct from a
 * genuine SprintPlanRejectedError rejection; apra-fleet-ot2z.19 corrected
 * this docstring and its callers' assertions, which had gone stale for
 * SprintPlanRejectedError) -- and expects zero doer dispatches -- the sprint
 * must never reach Develop with an unapproved plan.
 */
export async function runRejectedPlanScenario(tag) {
    const { tempDir, epicBead } = await setup(tag);
    const dispatched = [];
    const commandLog = [];
    let passed = false;
    try {
        const mockFleetApi = buildMockFleetApi(tempDir, epicBead, dispatched, commandLog, { planReviewerMode: 'always-reject-free-text' });
        // apra-fleet-20i.1.2: see runOnce() above -- same tag-as-logPrefix
        // threading, real single-sprint CLI path unaffected.
        const workflow = new FleetWorkflow(mockFleetApi, { targetRepo: tempDir }, `[${tag}] `);
        const engine = new WorkflowEngine(workflow);
        const scriptPath = path.join(__dirname, '../../fleet-sprint/runner.js');

        let error = null;
        try {
            await engine.executeFile(scriptPath, {
                target_issue: epicBead.id,
                members: ['local'],
                branch: uniqueMockBranch(`${tag}-rejected`),
                base_branch: 'main',
                goal: 'P1/P2',
                max_cycles: 5,
            }, true);
        } catch (err) {
            error = err;
        }

        // apra-fleet-x8r.5: this scenario's own documented contract (see the
        // docstring above) is that engine.executeFile() REJECTS (as of
        // apra-fleet-ot2z.19, with a PlanReviewDispatchFailedError) -- that
        // IS the success case, not merely "the harness didn't crash".
        // Previously `passed` was set
        // unconditionally here, so the marker printed PASS even on a run
        // where the plan was (incorrectly) never rejected, silencing the one
        // signal that would have flagged it.
        passed = Boolean(error);
        return { dispatched, error };
    } finally {
        // apra-fleet-20i.1.2: see runOnce() above.
        console.log(`=== END scenario: ${tag}-rejected (${passed ? 'PASS' : 'FAIL'}) ===`);
        await teardown(tempDir);
    }
}

/**
 * Shared harness for the apra-fleet-unw.16 develop/review-loop scenarios:
 * minimal setup (no deploy.md/integ-test-playbook.md, no plan-phase
 * re-planning churn -- plan approves immediately), a `logs` array capturing
 * every `FleetWorkflow` 'log' event (so scenarios can assert on the
 * orchestrator's own reasoning, e.g. "treating streak as FAILED", without
 * having to reverse-engineer internal round-counting), and pass-through
 * doer/reviewer handler overrides.
 */
export async function runDevelopLoopScenario(tag, {
    members, taskSpecs, doerHandler, reviewerHandler, plannerHandler, streakAssignmentHandler,
    // apra-fleet-eft.72.2: optional plan-reviewer override -- see
    // buildMockFleetApi's `planReviewerHandler` option comment above. When
    // provided, this scenario's plan phase is driven by the handler instead
    // of the default 'approve-immediately' mode below.
    planReviewerHandler,
    // apra-fleet-unw.17 additions:
    deployHandler, integHandler, finalReviewHandler, harvesterHandler, commandFailurePattern,
    // apra-fleet-417.4: optional (opts, tempDir, runCmd, epicBead) => result
    // override for the 'regression-test-runner' dispatch -- see
    // buildMockFleetApi's option comment above. Paired with
    // `withRegressionPlaybook` below (writes regression-test-playbook.md so
    // the real probe finds it and the phase actually dispatches).
    regressionHandler,
    goal = 'P1/P2', maxCycles = 1,
    // Optional hook invoked with {tempDir, runCmd, epicBead, tasks} AFTER
    // setupMinimal() creates the epic/tasks but BEFORE the sprint runs --
    // used by scenarios that need extra beads/dependency wiring not covered
    // by plain taskSpecs (e.g. a permanently-blocked bead for the A5
    // goal-priority exit-condition scenarios below).
    beforeSprint,
    // Optional hook invoked with (workflow, {tempDir, runCmd, epicBead, tasks})
    // once the scenario's FleetWorkflow exists and BEFORE the sprint runs, so a
    // scenario can react to its lifecycle events ('pause:requested', 'paused',
    // 'resumed') -- e.g. answer a pending decision, or requestStop() mid-pause.
    onWorkflow,
    // deploy.md / integ-test-playbook.md are NOT written by setupMinimal();
    // set true to write them (enabling the Deploy/Integ phases).
    withRunbooks = false,
    // apra-fleet-417.4: regression-test-playbook.md is NOT written by
    // setupMinimal() or withRunbooks (it is a wholly separate, once-per-
    // sprint phase with its own probe); set true to write it (enabling the
    // Regression Test phase, and pairing with `regressionHandler` above).
    withRegressionPlaybook = false,
    // apra-fleet-unw2.9 (N11) additions: see buildMockFleetApi's option
    // comments above. `branchOverride` lets a scenario force a specific
    // branch name (rather than the tag-derived default) -- used by the
    // idempotent-PR-creation regression test, which must dispatch TWO
    // separate scenario runs against the exact SAME branch to simulate a
    // re-run of finalization.
    gitGhFailurePattern, gitGhFailureMessage, prExistsState, branchOverride,
    // Optional args.run_id (a supervisor forwards its sprint id as --run-id).
    runIdOverride,
    // Existing-PR update path record store -- see buildMockFleetApi's
    // `prRecordState` option comment.
    prRecordState,
    // apra-fleet-647.1.1.3: see buildMockFleetApi's `prCurlResponseQueue`
    // option comment above.
    prCurlResponseQueue,
    // apra-fleet-eft.64.1: optional override for the mocked `git remote
    // get-url origin` stdout -- see buildMockFleetApi's `originUrl` option
    // comment above. Lets a scenario simulate a non-hosted remote (e.g.
    // `file:///path/to/bare-mirror.git`) to exercise the Publish PR step's
    // skip-PR/direct-close path instead of the default hosted-GitHub path.
    originUrl,
    // apra-fleet-eft.28.4: optional override for `args.dispatch_timeout_s`
    // (validateArgs floor: integer >= 60; runner.js defaults to 3600 when
    // omitted). Lets a scenario exercise the client-side dispatch-timeout
    // watchdog (withDispatchWatchdog, apra-fleet-eft.28.3) against a short,
    // deterministic budget instead of waiting on the hour-long production
    // default.
    dispatchTimeoutS,
    // apra-fleet-eft.75.3: optional `args.callTool` passthrough -- the exact
    // same known arg key bin/cli.mjs wires from its live `mcpClient.callTool`
    // (apra-fleet-eft.75.1) -- so a scenario can inject a spy and prove the
    // REAL runner.js call sites (e.g. the doer max-turns resume ladder) drive
    // createMemberSessionGuard()'s `stop_prompt` call end-to-end, rather than
    // only unit-testing the guard helper in isolation.
    callTool,
    // apra-fleet-3swo.7.19: optional `(executeCommand) => callTool` factory,
    // for a scenario whose own callTool needs to delegate vcs_credential_exec
    // to the SAME shared simulator (defaultMockCallTool's executeCommand
    // branch) this function's own internal `mockFleetApi` uses -- that
    // instance does not exist yet at the point a caller builds a plain
    // `callTool` value (it is constructed below, inside this function), so a
    // caller that needs it supplies this factory instead and receives
    // `mockFleetApi.executeCommand` once it exists. Takes priority over a
    // plain `callTool` when both are supplied.
    callToolFactory,
    // Optional: model the real fleet server's one-execute_prompt-per-member
    // lock. An overlapping dispatch on a busy member is recorded in
    // `memberOverlaps` (returned) and fails loudly, as the real server would.
    memberBusyLock = false,
    // Optional `args.decision_notify` (decision-notify.mjs): where the operator
    // is told about a pending decision.
    decisionNotify,
    // Optional `args.sprintEvents`: the event sender bin/cli.mjs builds (a
    // supervised one for a sprint the supervisor started).
    sprintEvents,
    // Optional `args.tier_policy` / `args.tier_overrides` passthroughs
    // (tier-policy.mjs). Omitted: the run's default policy (balanced).
    tierPolicy, tierOverrides,
    // Optional injected KB work client: main() reads context.kbWork.
    kbWork,
    // Optional injected KNOWLEDGE BANK injection (kb-injection.mjs shape):
    // main() reads context.kbInjection.
    kbInjection,
    // Optional `args.kb_demotion_loop` passthrough ('on' | 'off').
    kbDemotionLoop,
    // Optional `args.kb` passthrough ('on' | 'off'): the sprint KB switch.
    kb,
    // apra-fleet-eft.79: optional passthroughs for the multi-streak worklist
    // args (validateArgs: doer_worklist_mode 'resume'|'batch',
    // resume_model_switch boolean, worklist_effort_budget positive number) --
    // used by the worklist mock-sprint scenarios.
    doerWorklistMode, resumeModelSwitch, worklistEffortBudget,
    // apra-fleet-glv.2: optional `args.roleMap` passthrough (validateArgs:
    // object mapping role -> member[], see runner.js's getMemberForRole/
    // getMembersForRole). Lets a scenario pin a specific role (e.g.
    // 'reviewer') onto a member DIFFERENT from the default doer member, so a
    // test can assert per-role behavior (such as the VCS-auth preflight's
    // pushCode gating) against a member that provably never receives a
    // code-writing dispatch.
    roleMap,
    // Backlog-alias warnings the CLI forwards as `args.roleMapWarnings`
    // (bin/cli.mjs resolveRoleMapWithWarnings -> buildRunnerArgs).
    roleMapWarnings,
    // Beads identity precondition passthroughs: `beadsIdentity` is
    // buildMockFleetApi's per-member probe override map (see its option
    // comment); `expectBeads` is the raw `args.expect_beads` value (a JSON
    // string or record) the supervisor would pass as `--expect-beads`.
    beadsIdentity, expectBeads,
    // Optional passthrough for args.skip_regression (the --skip-regression
    // launch option), so a scenario can prove the regression phase is skipped.
    skipRegression,
    // Seeded beads memories for the sprint-start memory sweep -- see
    // buildMockFleetApi's `beadsMemories` option comment. The keys the
    // sweep forgot come back as `forgottenMemories` on the result.
    beadsMemories,
    // Optional executeCommand observer/override -- see buildMockFleetApi's
    // `onCommand` option comment.
    onCommand,
    // Optional caller-owned array that receives every workflow
    // `activity:end` record (command and agent activities, with `success`
    // and `error`), so a scenario can assert how an activity was recorded.
    activityEnds,
    // The run's clock (`args.now`). Fixed by default, so a command carrying a
    // date matches its bd recording on any day.
    now = () => new Date('2027-01-15T12:00:00Z'),
}) {
    const { tempDir, epicBead, tasks } = await setupMinimal(tag, taskSpecs);
    if (withRunbooks) {
        await fs.writeFile(path.join(tempDir, 'deploy.md'), '# Deploy\nrun `npm publish`');
        await fs.writeFile(path.join(tempDir, 'integ-test-playbook.md'), '# Integ Test\nRun `vitest e2e`');
    }
    if (withRegressionPlaybook) {
        await fs.writeFile(path.join(tempDir, 'regression-test-playbook.md'), '# Regression\nRun the full suite, then the sandbox smoke test, then Teardown.');
    }
    if (beforeSprint) {
        await beforeSprint({ tempDir, runCmd, epicBead, tasks });
    }
    // The issue-id prefix of the DB this scenario actually created: the fixed
    // 'mock' under replay, a template/dir-derived name under real bd. Resolved
    // via the same `bd where --json` probe the sprint runs, so a scenario can
    // assert on it in both modes. `expectBeads` may be a function of
    // `{ prefix }` for scenarios that need to build the expectation from it.
    let dbPrefix;
    try {
        dbPrefix = JSON.parse((await runCmd('bd where --json', tempDir)).stdout || '{}').prefix;
    } catch { /* leave undefined */ }
    if (typeof expectBeads === 'function') expectBeads = expectBeads({ prefix: dbPrefix });
    const dispatched = [];
    const commandLog = [];
    const commandLogDetailed = [];
    const memberGitState = new Map();
    const logs = [];
    const states = [];
    const memberOverlaps = [];
    const forgottenMemories = [];
    const memoriesSink = {};
    // apra-fleet-eft.60.3: opt this hermetic run into the runner's zero-wait
    // Planner-dispatch retry backoff. The ~110s of real PLANNER_DISPATCH_RETRY_
    // DELAYS_MS backoff only models a real fleet member's execute_prompt
    // busy-lock clearing -- there is no such lock in this in-process mock, so
    // burning it as real wall-clock is dead time that (stacked on the one-time
    // real-bd setup/read overhead under APRA_FLEET_BD_MOCK=off) pushed the
    // dead-session/dead-pid retry-ladder regression tests up against their 180s
    // file timeout on slow CI hosts. The runner still runs the FULL 5-attempt
    // ladder and logs each "waiting Ns" line with the real configured delay;
    // production behavior (real timed sleep, unchanged delay values) is
    // untouched -- only this env-gated test path skips the sleep. Restored in
    // the finally so it never leaks past this scenario.
    const priorInstantRetryBackoff = process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF;
    process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF = '1';
    let passed = false;
    // apra-fleet-ot2z.14: runner.js's main() acquires the machine-local
    // sprint pidfile mutex (fleet-sprint/sprint-lock.mjs) keyed on
    // (branch, members) against the OS-tmpdir-wide default lock directory
    // unless APRA_FLEET_SPRINT_LOCK_DIR is set. uniqueMockBranch()/the
    // tag-derived branch above already prevent two mock scenarios from
    // colliding on the SAME key, but every scenario still shared that one
    // real, machine-global lock directory -- so under `--test-concurrency=8`
    // a mock run here could spuriously hit SprintLockHeldError against an
    // unrelated REAL fleet-sprint concurrently running on the same host (or
    // its stale lockfile). Give every scenario invocation its own private,
    // throwaway lock directory so it can never contend with a real sprint or
    // any other test process; restored/cleaned up in the finally below.
    const priorSprintLockDir = process.env.APRA_FLEET_SPRINT_LOCK_DIR;
    const sprintLockDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apra-fleet-sprint-lock-mock-'));
    process.env.APRA_FLEET_SPRINT_LOCK_DIR = sprintLockDir;
    try {
        const mockFleetApi = buildMockFleetApi(tempDir, epicBead, dispatched, commandLog, {
            planReviewerMode: 'approve-immediately',
            addExtraTaskDuringPlan: false,
            doerHandler,
            streakAssignmentHandler,
            reviewerHandler,
            plannerHandler,
            planReviewerHandler,
            deployHandler,
            integHandler,
            finalReviewHandler,
            harvesterHandler,
            regressionHandler,
            commandFailurePattern,
            commandLogDetailed,
            memberGitState,
            gitGhFailurePattern,
            gitGhFailureMessage,
            prExistsState,
            ...(prRecordState !== undefined ? { prRecordState } : {}),
            ...(originUrl !== undefined ? { originUrl } : {}),
            ...(prCurlResponseQueue !== undefined ? { prCurlResponseQueue } : {}),
            ...(beadsIdentity !== undefined ? { beadsIdentity } : {}),
            ...(beadsMemories !== undefined ? { beadsMemories, forgottenMemories, memoriesSink } : {}),
            ...(onCommand !== undefined ? { onCommand } : {}),
        });
        if (memberBusyLock) {
            const inner = mockFleetApi.executePrompt;
            const busy = new Set();
            mockFleetApi.executePrompt = async (opts) => {
                const member = opts && opts.member_name;
                if (busy.has(member)) {
                    const msg = `[mock fleet] execute_prompt is already running on member '${member}' (overlapping dispatch)`;
                    memberOverlaps.push(msg);
                    throw new Error(msg);
                }
                busy.add(member);
                try {
                    // A real dispatch takes time: give any overlap a window.
                    await new Promise((r) => setTimeout(r, 10));
                    return await inner(opts);
                } finally {
                    busy.delete(member);
                }
            };
        }
        // apra-fleet-20i.1.2: see runOnce() above -- same tag-as-logPrefix
        // threading, real single-sprint CLI path unaffected.
        const workflow = new FleetWorkflow(mockFleetApi, { targetRepo: tempDir }, `[${tag}] `);
        workflow.on('log', (e) => logs.push(e.msg));
        if (Array.isArray(activityEnds)) workflow.on('activity:end', (meta) => activityEnds.push(meta));
        // apra-fleet-eft.28.2: publishState() (runner.js's sprint-state
        // persistence, e.g. the main() typed-abort catch's
        // publishState('terminal', ...)) emits a 'state' event on the
        // FleetWorkflow instance -- captured here so a scenario can assert
        // a terminal error was actually PERSISTED to sprint state, not just
        // logged.
        workflow.on('state', (e) => states.push(e));
        if (onWorkflow) await onWorkflow(workflow, { tempDir, runCmd, epicBead, tasks });
        const engine = new WorkflowEngine(workflow);
        const scriptPath = path.join(__dirname, '../../fleet-sprint/runner.js');

        const branch = branchOverride || `fleet-sprint/mock-${tag}`;
        let error = null;
        let result = null;
        try {
            const sprintArgs = {
                target_issue: epicBead.id,
                members,
                branch,
                base_branch: 'main',
                goal,
                max_cycles: maxCycles,
                now,
                ...(runIdOverride !== undefined ? { run_id: runIdOverride } : {}),
                ...(dispatchTimeoutS !== undefined ? { dispatch_timeout_s: dispatchTimeoutS } : {}),
                // apra-fleet-3swo.7.18: same executeCommand-threading as
                // runOnce() above, for the default (no per-scenario callTool
                // override) case.
                callTool: callToolFactory
                    ? callToolFactory(mockFleetApi.executeCommand)
                    : (callTool !== undefined ? callTool : defaultMockCallTool({ executeCommand: mockFleetApi.executeCommand })),
                ...(doerWorklistMode !== undefined ? { doer_worklist_mode: doerWorklistMode } : {}),
                ...(resumeModelSwitch !== undefined ? { resume_model_switch: resumeModelSwitch } : {}),
                ...(worklistEffortBudget !== undefined ? { worklist_effort_budget: worklistEffortBudget } : {}),
                ...(roleMap !== undefined ? { roleMap } : {}),
                ...(roleMapWarnings !== undefined ? { roleMapWarnings } : {}),
                ...(expectBeads !== undefined ? { expect_beads: expectBeads } : {}),
                ...(kbDemotionLoop !== undefined ? { kb_demotion_loop: kbDemotionLoop } : {}),
                ...(kb !== undefined ? { kb } : {}),
                ...(skipRegression !== undefined ? { skip_regression: skipRegression } : {}),
                ...(decisionNotify !== undefined ? { decision_notify: decisionNotify } : {}),
                ...(sprintEvents !== undefined ? { sprintEvents } : {}),
                ...(tierPolicy !== undefined ? { tier_policy: tierPolicy } : {}),
                ...(tierOverrides !== undefined ? { tier_overrides: tierOverrides } : {}),
            };
            // An injected kbWork client is not a CLI arg; hand it to main() the way
            // WorkflowEngine.executeFile hands over its context.
            result = (kbWork !== undefined || kbInjection !== undefined)
                ? await workflow.runWithContext(sprintArgs, async (ctx) => (await import('../../fleet-sprint/runner.js')).main({
                    ...ctx,
                    ...(kbWork !== undefined ? { kbWork } : {}),
                    ...(kbInjection !== undefined ? { kbInjection } : {}),
                }))
                : await engine.executeFile(scriptPath, sprintArgs, true);
        } catch (err) {
            error = err;
        }

        // apra-fleet-eft.54.3: a no-mutation terminal dispatch error (the
        // agent dispatch itself failed -- AgentDispatchError/FleetTransportError,
        // not a max_turns_exhausted resume case) means there is provably
        // nothing new in the beads DB for THIS run to have produced, so this
        // diagnostic `bd list --all --json` read -- a real bd/dolt spawn under
        // APRA_FLEET_BD_MOCK=off -- is skipped entirely rather than run
        // unconditionally in this shared harness's post-run teardown. Every
        // other outcome (success, or a typed sprint-abort that fired AFTER a
        // dispatch already ran -- e.g. ReviewerContractViolationError/
        // StalledSprintError -- which may have mutated real beads) keeps the
        // exact prior behavior; finalBeadsById is simply an empty Map for the
        // no-mutation case (no existing scenario asserts on it there).
        const skipFinalBeadsRead = isNoMutationTerminalDispatchError(error);
        const finalBeadsById = skipFinalBeadsRead
            ? new Map()
            : new Map(JSON.parse((await runCmd('bd list --all --json', tempDir)).stdout || '[]').map((b) => [b.id, b]));

        // apra-fleet-eft.60.4: tempDir is returned (in addition to the
        // per-command commandLog) so a scenario can query the real-mode
        // per-clone dolt-sync spawn cache (bd-replay.mjs's
        // realSyncSpawnCount(tempDir, ...)) -- the commandLog alone cannot
        // distinguish "requested N times, served from cache" from "actually
        // spawned N times".
        //
        // apra-fleet-x8r.5: `error` (captured just above from the inner
        // try/catch around engine.executeFile) is the actual run outcome --
        // previously `passed` was set unconditionally here regardless of
        // `error`, so the marker printed PASS even for a run that aborted.
        // Report the run's real outcome instead; the FAIL branch is now
        // reachable for scenarios whose sprint run ends in an error, exactly
        // as intended by callers that deliberately induce one (e.g. a doer
        // throw or a typed sprint-abort) to verify error handling.
        passed = (error === null);
        return { dispatched, commandLog, commandLogDetailed, memberGitState, logs, states, error, result, tasks, epicBeadId: epicBead.id, finalBeadsById, branch, tempDir, dbPrefix, forgottenMemories, memberOverlaps,
            remainingMemories: memoriesSink.live ? Object.fromEntries(memoriesSink.live) : undefined };
    } finally {
        // apra-fleet-20i.1.2: see runOnce() above.
        console.log(`=== END scenario: ${tag} (${passed ? 'PASS' : 'FAIL'}) ===`);
        // apra-fleet-eft.60.3: restore the caller's prior value (never leak the
        // instant-backoff flag past this scenario).
        if (priorInstantRetryBackoff === undefined) {
            delete process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF;
        } else {
            process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF = priorInstantRetryBackoff;
        }
        if (priorSprintLockDir === undefined) {
            delete process.env.APRA_FLEET_SPRINT_LOCK_DIR;
        } else {
            process.env.APRA_FLEET_SPRINT_LOCK_DIR = priorSprintLockDir;
        }
        await fs.rm(sprintLockDir, { recursive: true, force: true }).catch(() => { /* best-effort */ });
        await teardown(tempDir);
    }
}

// apra-fleet-eft.54.3 (residual after eft.54.1): true when a thrown error out
// of engine.executeFile() means the agent dispatch itself never delivered a
// usable result -- an AgentDispatchError or FleetTransportError -- and
// therefore provably produced no beads/code mutation for THIS scenario run to
// verify. runner.js's own withGitSync already skips its per-dispatch real-bd
// G-push/D-push teardown for exactly this error shape (isNoMutationDispatchFailure,
// same file); this mirrors that same no-mutation judgment one layer up, at the
// shared scenario harness's OWN post-run diagnostic read below.
//
// Deliberately narrower than runner.js's isNoMutationDispatchFailure (which
// also folds in isTypedAbortError() -- ANY WorkflowError subclass, including
// ReviewerContractViolationError/StalledSprintError/SprintPlanRejectedError/
// BudgetExceededError): those are typed sprint ABORTS that fire only AFTER a
// dispatch already succeeded and possibly mutated beads (e.g. a doer closed a
// bead before the reviewer's contract-violation abort fired -- see
// mock-sprint-stall-contract-violation.test.mjs, which asserts on
// finalBeadsById for exactly that reason). Only a genuine dispatch-channel
// failure (the agent never ran / never came back) can be assumed to have
// mutated nothing.
//
// Also excludes an AgentDispatchError whose reason says the agent PROVABLY RAN
// -- 'max_turns_exhausted' (the resumable partial-work case: the agent DID run
// and may have committed/closed beads before running out of turns) and, per
// apra-fleet-9ta.2, 'watchdog_timeout' (the prompt was DELIVERED to an
// alive-but-silent member; only the RESULT was lost, so the turn may have
// created the whole DAG). In both cases this harness's own post-run bead-state
// read still needs to reflect real state -- the same exclusion set runner.js's
// own isNoMutationDispatchFailure makes.
// 'max_total_time' too, unless the server marked it dispatched:false (the
// budget ran out during setup, before anything was sent) -- mirrors runner.js.
const AGENT_RAN_DISPATCH_REASONS = new Set(['max_turns_exhausted', 'watchdog_timeout', 'max_total_time']);

export function isNoMutationTerminalDispatchError(err) {
    if (!err) return false;
    if (err instanceof AgentDispatchError && err.details && AGENT_RAN_DISPATCH_REASONS.has(err.details.reason) && err.details.dispatched !== false) {
        return false;
    }
    return err instanceof AgentDispatchError || err instanceof FleetTransportError;
}

export const REQUIRED_AGENT_TYPES = ['planner', 'plan-reviewer', 'doer', 'reviewer', 'deployer', 'integ-test-runner', 'harvester'];

// Test-time START/END markers around a scenario's driving code (fih.1): a
// plain console.log pair, no interception machinery. Wrap the scenario's
// async body in this so pass/fail + elapsed time is visible per-scenario in
// `node --test` output even when scenarios run across parallel worker files.
export async function withScenarioMarkers(name, fn) {
    console.log(`=== START: ${name} ===`);
    const startedAt = Date.now();
    let passed = false;
    try {
        const result = await fn();
        passed = true;
        return result;
    } finally {
        const elapsedS = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(`=== END: ${name} (${passed ? 'PASS' : 'FAIL'}, ${elapsedS}s) ===`);
    }
}
