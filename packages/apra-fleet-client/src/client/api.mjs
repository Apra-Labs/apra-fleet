/**
 * @typedef {Object} FleetSnapshotMember
 * @property {string} id
 * @property {string} name
 * @property {string} icon
 * @property {string|null} category
 * @property {'busy'|'idle'|'offline'|'unknown'} status
 * @property {number} [quietForS] While busy: seconds since the task last showed activity.
 * @property {string} [reservedBy] Holder of the member reservation, when held.
 */

/**
 * @typedef {Object} FleetSnapshot
 * @property {string} version Server version.
 * @property {FleetSnapshotMember[]} members
 */

/**
 * @typedef {Object} ExecutePromptOptions
 * @property {string} prompt - The prompt to send to the LLM on the remote member
 * @property {string} [agent] - Optional agent name to activate
 * @property {number} [max_total_s] - Hard ceiling in seconds, measured from when the server
 *   receives the call (setup counts); exceeding it returns reason 'max_total_time', with the
 *   sessionId to resume by when the session is known
 * @property {number} [max_turns] - Max turns for claude -p (default: 50)
 * @property {boolean} [fail_on_permission_denial] - Strict permission handling (default false).
 *   true: a refused tool call fails with reason 'permission_denied' (except a healable:false
 *   Claude refusal on a complete reply, which is a permissionWarning). Omitted/false: a complete
 *   Claude reply succeeds with the refusals in permissionWarning; AGY refusals still fail.
 *   A max_turns/auth/server/overloaded result keeps its own reason either way, with the
 *   refusals attached as permissionDenied.
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {string} [model] - Model tier ("cheap", "standard", "premium") or a specific model ID
 * @property {boolean|string} [resume] - Resume the previous session if one exists (`true` starts
 *   fresh instead when the stored session was recorded by a different server build). Defaults to
 *   true at this client/transport layer when the field is omitted entirely. NOTE: the
 *   FleetWorkflow.agent() workflow layer (packages/apra-fleet-workflow/src/workflow/index.mjs)
 *   always sends this field explicitly, defaulting it to `false` for workflow-authored
 *   prompts (see AgentOptions.resume there and apra-fleet-unw.3 / F10) -- so workflow
 *   callers effectively opt out of this client-level default unless they ask for resume.
 *   CALLER OBLIGATION: anything reaching executePrompt() WITHOUT going through that
 *   workflow layer must set this field explicitly. Omitting it is never neutral -- the
 *   server resumes the member's stored last session, so a one-off instruction silently
 *   lands in whatever unrelated (and possibly very large) conversation that member last
 *   ran. This client deliberately does NOT inject a default of its own: doing so would
 *   change the documented tool contract for every existing caller. State the intent at
 *   the call site: `true` to continue that member's prior session, a session-id string
 *   to continue a specific one, `false` for a self-contained dispatch.
 * @property {string} [session_id] - Optional explicit session ID to resume (shorthand alias for resume: "<sessionId>")
 * @property {boolean|string} [fork] - Branch a NEW session seeded from an existing one instead of continuing it in place. true = fork from the member's stored last session. A session-id STRING = fork from exactly that session. Mutually exclusive with resume (any non-default value) and with session_id.
 * @property {Record<string, string>} [substitutions] - Optional map of token name to replacement value
 * @property {number} [timeout_s] - Inactivity timeout in seconds -- always drives the stall detector's per-dispatch baseline threshold, measured against the member's own session transcript activity (default: 300). Per-provider, it ALSO arms the exec-level rolling timer against this dispatch's stdout/stderr channel for Codex and Copilot, which have no pollable transcript; Claude and AGY take that exec-channel ceiling from max_total_s instead; and OpenCode keeps BOTH signals armed at once (this exec-channel timer plus coarse log-directory-mtime polling, combined with OR semantics -- either advancing counts as not-stalled), since its transcript signal is directory-level only, not a per-turn file (see ProviderAdapter.execTimeoutSource() server-side)
 * @property {number} [expected_context_tokens] - Optional estimate of how many
 *   tokens this dispatch will add to the target session's context. When set (or context_size is
 *   set), the server compares it against the session's remaining context-window headroom BEFORE
 *   invoking the LLM: too little headroom rejects the call with {reason:
 *   "insufficient_context_headroom", detail: {demand, headroom, window}} and no spawn; a fit that
 *   lands inside the safety margin still proceeds but attaches a structured contextWarning. Wins
 *   over context_size when both are set. Omitting both fields disables the check entirely --
 *   pre-existing behavior is unchanged. Matches src/tools/execute-prompt.ts's
 *   expected_context_tokens field exactly (number, optional).
 * @property {'S'|'M'|'L'} [context_size] - Optional size-bucket shorthand for
 *   expected_context_tokens: S/M/L map to configured token estimates (fleet
 *   defaults, overridable via config.json's contextAdmission.sizeBucketTokens). Ignored when
 *   expected_context_tokens is also set. Matches src/tools/execute-prompt.ts's context_size field
 *   exactly (enum 'S'|'M'|'L', optional).
 * @property {boolean} [kb_off] - Knowledge-bank-off dispatch (default false), for a sprint
 *   launched with the knowledge bank off: the dispatched session is denied every kb_* tool where
 *   the provider CLI has a per-dispatch deny flag (claude); on the dispatching server, for exactly
 *   the duration of the call, member sessions opened for the member (local members only) list no
 *   kb_* tools and a kb_* call from one is refused with E-KB-OFF naming the sprint (sprint_id). A
 *   remote member on a provider without a deny flag is not gated (WARN). Cleared when the call ends. Matches
 *   src/tools/execute-prompt.ts's kb_off field exactly (boolean, optional).
 * @property {number} [timeoutMs] - Client-side request timeout override (ms). Not sent to
 *   the server; consumed locally by McpClient.request(). When omitted, a default is derived
 *   from max_total_s/timeout_s (see deriveTimeoutMs in this file).
 * @property {AbortSignal} [signal] - Optional AbortSignal to cancel the client-side wait for
 *   a response. Not sent to the server. Aborting rejects the pending request locally; it
 *   cannot cancel a job already accepted by the remote fleet-server (see client.mjs).
 */

/**
 * apra-fleet-hzeb.2: a provider-agnostic "this dispatch cannot make progress until
 * `resumeAt`" signal, mirroring src/providers/provider.ts's UsageLimitSignal exactly.
 * @typedef {Object} UsageLimitSignal
 * @property {'usage_limit'} type
 * @property {string} resumeAt - ISO-8601 UTC instant at which work may resume. Never null:
 *   when the provider CLI exposes a real reset time it is parsed (resumeAtSource: 'parsed');
 *   otherwise it falls back to a guessed window (resumeAtSource: 'guessed').
 * @property {'parsed'|'guessed'} resumeAtSource
 * @property {string} message - The raw provider message/output that identified this as a
 *   usage/quota limit (for logging).
 */

/**
 * One tool call the member CLI refused, mirroring src/providers/provider.ts's PermissionDenialItem.
 * @typedef {Object} PermissionDenialItem
 * @property {string} action - Provider permission action, e.g. 'command', 'read_file', 'mcp'.
 * @property {string} [target] - The concrete target when the CLI named it, e.g. 'git status --short --branch'.
 * @property {string[]} [suggestedGrants] - compose_permissions grants that would allow this one
 *   call, primary first (empty when no grant maps to it).
 */

/**
 * execute_prompt's `permissionDenied` block, mirroring src/providers/provider.ts's PermissionDenial.
 * @typedef {Object} PermissionDenied
 * @property {string[]} actions - Unique denied actions, in first-seen order.
 * @property {PermissionDenialItem[]} denials - Each refused call, with its target when known.
 * @property {string[]} suggestedGrants - compose_permissions `grant` values that would allow the
 *   denied calls, primary first (for an agy command or unsandboxed denial, on any OS, a
 *   `Bash(<cmd>:*)` prefix grant, then the exact command as the narrow alternative); empty when no
 *   canonical mapping exists, and always empty when `healable` is false (never grant those).
 * @property {string} hint - One-line remediation.
 * @property {Array<'result_json'|'stderr'|'transcript'>} signals - Which CLI signals reported it.
 * @property {string} [permissionMode] - The permission mode the session ran in, when the
 *   provider knows it (Claude: 'auto' | 'acceptEdits' | 'bypassPermissions').
 * @property {boolean} [healable] - false when no grant may ever be added for these denials
 *   (Claude auto/bypass mode: the safety classifier or a deny rule refused the call, not a
 *   missing allow rule; or, in any mode, a fleet tool outside the member allowlist was refused
 *   -- see `cause`). Absent = a grant may heal it.
 * @property {'policy_deny'} [cause] - 'policy_deny' when at least one refused call was a fleet
 *   tool outside the member allowlist, denied by the member's own permission config on purpose.
 *   Always comes with `healable: false`; never grant it.
 */

/**
 * Result-side shape of execute_prompt's `structuredContent` -- the single place callers
 * should read the outcome of a dispatch rather than re-parsing the display text. This is
 * NOT exhaustive of every `reason` value (see src/tools/execute-prompt.ts's
 * ExecutePromptStructured for the full union); it documents the fields most callers key off.
 * @typedef {Object} ExecutePromptStructured
 * @property {boolean} [isError] - true on any failure path; absent/false on success.
 * @property {string} [reason] - Machine-readable failure/status classification, e.g.
 *   'busy' | 'nonzero_exit' | 'max_turns_exhausted' | 'empty_response' | 'overloaded' |
 *   'usage_limit' | 'workspace_not_trusted' | 'session_not_found' | 'permission_denied' |
 *   'stalled' (transcript froze past the stall threshold) |
 *   'agent_never_started' (session log never appeared at its authoritative path within
 *   timeout_s; the process was killed) |
 *   'max_total_time' (max_total_s, measured from the call including setup, ran out) |
 *   'secret_delivery_unavailable' (the member's stored credentials cannot be delivered
 *   without a command line -- relay member or SFTP disabled; deterministic, do not retry;
 *   no LLM call was made) |
 *   'project_redirects_model_traffic' (the work folder's own Claude settings change where
 *   requests and the sign-in go, or how the server is checked; do not retry; no LLM call) |
 *   'launch_settings_unavailable' (the member's Claude settings could not be read, or the
 *   launch settings file could not be written; no LLM call) |
 *   'secret_in_prompt' (prompt contains a {{secret.NAME}} token; no LLM call) |
 *   'invalid_arguments' (fork combined with session_id or a non-default resume, or neither
 *   member_id nor member_name given; no LLM call) |
 *   'substitution_failed' (substitutions key/placeholder validation failed; no LLM call) |
 *   'provider_none' (member has llm_provider none; use execute_command; no LLM call) |
 *   'agent_file_not_found' (the named `agent` file is missing on the member; no LLM call) |
 *   'interactive_failed' (interactive-session delivery failed, the session died, or the wait
 *   timed out; `dispatched:false` only when delivery itself failed) |
 *   'invalid_model' (the provider CLI refused the model, and no fallback was found or the
 *   fallback was refused too; carries requestedModel, fallbackModel when one was tried, and
 *   availableModels) | ...
 *   Early rejections that invoked no LLM carry `dispatched: false`.
 * @property {PermissionDenied} [permissionDenied] - Present when `reason === 'permission_denied'`:
 *   the member CLI refused tool calls (AGY headless mode auto-denies them and exits 0; Claude
 *   reports them in its result event's non-empty `permission_denials`). For Claude this needs the
 *   caller's `fail_on_permission_denial: true`; AGY fails this way either way. Pass
 *   `suggestedGrants` to compose_permissions `grant` to heal it; read it with
 *   {@link permissionDenialOf}. Any partial reply is in `response`. A healable:false Claude
 *   refusal (auto/bypass mode) on a complete reply is a `permissionWarning`, not this failure;
 *   on an incomplete one it fails here with `healable: false` and no suggested grants. Also
 *   present as an EXTRA field on a typed failure (max_turns_exhausted, auth, server,
 *   overloaded, ...) or a non-strict Claude failure whose turn carried refusals: the typed
 *   reason wins.
 * @property {'cheap'|'standard'|'premium'|null} [resolved_tier] - The tier that actually ran:
 *   the requested tier keyword ('standard' when `model` was omitted), or, when the member's
 *   model_tiers lacks the requested one, the nearest tier it serves -- rounding down first, then
 *   up (a premium request on a {cheap, standard} member reports 'standard'; a cheap request on a
 *   {premium} member reports 'premium'). null when the caller passed a literal model id. Present
 *   on every result that got as far as model resolution (success and later failures).
 * @property {string} [resolved_model] - The concrete model string actually passed to the
 *   provider (the model of resolved_tier), or the fallback that ran (see modelFallback).
 * @property {{requestedModel: string, fallbackModel: string, message: string}} [modelFallback] -
 *   Present when the provider CLI refused the requested model and the dispatch was retried once
 *   on the first model the CLI lists: names both models and the setting to fix (the member's
 *   model_tiers, or the defaults). A warning on whatever result follows.
 * @property {string} [requestedModel] - On an 'invalid_model' failure: the refused model.
 * @property {string} [fallbackModel] - On an 'invalid_model' failure: the fallback also refused.
 * @property {string[]} [availableModels] - On an 'invalid_model' failure: the models the CLI accepts.
 * @property {string[]} [warnings] - Warnings raised while preparing the dispatch (e.g. the member's
 *   agent project re-created on a fallback model, or `VCS sign-in <label> could not be renewed:
 *   ...` when a live-secret git sign-in failed to renew at dispatch start). Also in the text as
 *   [WARN] lines.
 * @property {PermissionDenied} [permissionWarning] - Present on a SUCCESSFUL dispatch whose
 *   session refused tool calls without failing it: a healable:false refusal (never grant it),
 *   or any Claude refusal when `fail_on_permission_denial` was not set. A logged warning.
 * @property {UsageLimitSignal} [usageLimit] - Present when `reason === 'usage_limit'`
 *   (apra-fleet-hzeb.2): the provider's detectUsageLimit() signal verbatim -- a 429/quota
 *   exhaustion that a fresh session cannot cure, so execute_prompt returns this INSTEAD of
 *   retrying via the stale-session or server-overloaded (529, reason: 'overloaded') retry
 *   paths. Read `usageLimit.resumeAt`/`resumeAtSource` to schedule a resume rather than
 *   re-parsing the failure text; `packages/apra-fleet-workflow` forwards this unchanged onto
 *   `AgentDispatchError.details.usageLimit`.
 * @property {false} [dispatched] - false on a failure where no prompt reached the member: an
 *   early rejection (see `reason`), a 'max_total_time' whose budget ran out during setup, or a
 *   stop_prompt, cancel ('dispatch_failed') or stall ('stalled') before the first launch. No
 *   agent ran, so there is no partial work to publish. Absent on every result of a launched
 *   dispatch (including a 'max_total_time' that stopped it); not every rejection sets it;
 *   `packages/apra-fleet-workflow` forwards it onto `AgentDispatchError.details.dispatched`.
 * @property {number[]} [reapSurvivors] - Present on a failure whose dispatch was stopped by a
 *   process-tree kill on the member ('max_total_time', 'stalled', 'agent_never_started', or a
 *   'dispatch_failed' after a timeout/cancel) when that kill left processes of the agent's tree
 *   alive: their pids on the member. Absent when the whole tree went down.
 * @property {Object} [detachedDispatch] - Present on a 'busy' rejection when the member is held by
 *   an execute_prompt whose MCP caller disconnected and that is still running:
 *   { tool, inv, disconnectedAt, sessionId? } (sessionId: the session it runs in, when known).
 *   Wait for it to end, then resume that session by explicit id rather than redoing the work.
 *   `packages/apra-fleet-workflow` forwards it onto `AgentDispatchError.details.detachedDispatch`.
 * @property {string} [response] - The LLM's actual reply text on success.
 * @property {string} [sessionId] - The session id this dispatch landed on, when known --
 *   present on success AND on every failure of a dispatch that was launched ('max_total_time',
 *   'stalled', 'max_turns_exhausted', 'dispatch_failed', 'nonzero_exit', 'empty_response', ...),
 *   so the SAME session can be continued with resume: "<sessionId>" instead of losing its context
 *   (prefer that over resume: true, which continues whatever the member stored last). After an
 *   internal retry it is the last attempt's id. Absent when nothing was launched, on
 *   'agent_never_started', and when a provider that creates its own id (AGY, OpenCode, Codex,
 *   Copilot) had not reported it yet. On 'session_not_found' it is the id that was asked for.
 * @property {string} [model] - The model id the dispatch ran on: the id the provider reported when it
 *   named one (Claude: the model keys of the result's per-model usage), else the id handed to the
 *   provider CLI after tier mapping (see `modelSource`). Present on success and on typed failures ('usage_limit',
 *   'max_turns_exhausted', ...) produced once the model was resolved; absent on results returned
 *   before that (busy, reserved, preflight) and from older servers.
 *   `packages/apra-fleet-workflow` forwards it via `onModelId` and `AgentDispatchError.details.model`.
 * @property {'reported'|'resolved'} [modelSource] - Whether `model` was named by the provider
 *   ('reported') or is only the resolved id/alias the server handed to the CLI ('resolved').
 * @property {ExecutePromptUsage} [usage]
 * @property {ToolErrorsReport} [toolErrors] - Present once a dispatch ran: the errors the
 *   member's error registry holds for that member in the dispatch window. An FYI;
 *   execute_prompt takes no action on it.
 */

/**
 * @typedef {Object} ExecutePromptUsage
 * @property {number} input_tokens - Uncached prompt tokens.
 * @property {number} output_tokens - Completion tokens.
 * @property {number} cache_read_input_tokens - Prompt tokens served from the provider's
 *   prompt cache; billed, and NOT included in input_tokens (0 when the provider reports none).
 * @property {number} cache_creation_input_tokens - Prompt tokens written to the provider's
 *   prompt cache; billed, and NOT included in input_tokens (0 when the provider reports none).
 * @property {number} total_tokens - input_tokens + output_tokens only (the context-window
 *   figure context admission reads); it deliberately EXCLUDES the cache counts, so a cost
 *   figure must price all four counts rather than total_tokens.
 * @property {number} [cost_usd] - USD this dispatch cost as the provider CLI reported it
 *   (Claude: the per-dispatch share of the cumulative total_cost_usd). Use it as-is when
 *   present; price the token counts only when it is absent.
 */

/**
 * @typedef {Object} ModelPrice
 * @property {string} model - Concrete model the tier resolves to.
 * @property {number} promptPrice - $/1M input_tokens.
 * @property {number} completionPrice - $/1M output_tokens.
 * @property {number} cacheReadPrice - $/1M cache_read_input_tokens (the model's own cache-hit rate).
 * @property {number} cacheWritePrice - $/1M cache_creation_input_tokens (Claude: the 1-hour
 *   cache-write rate, 2x input, which the Claude Code CLI uses).
 */

/**
 * @typedef {Object} MemberModelPricingResult
 * @property {string} member_id
 * @property {string} member_name
 * @property {string} llm_provider
 * @property {{cheap: ModelPrice|null, standard: ModelPrice|null, premium: ModelPrice|null}} pricing
 *   - null for a tier whose resolved model has no known price.
 */

/**
 * @typedef {Object} ExecuteCommandOptions
 * @property {string} command - The shell command to execute. Multi-line commands and heredocs
 *   are supported. On POSIX members (linux, macos, windows Git Bash) the server passes it to its
 *   wrapper as data (`eval '<command>'`), so the work-folder `cd` covers the whole command and a
 *   syntax error in it surfaces on stderr as `eval: line N: ...` (not `-c: line N: ...`).
 * @property {boolean} [long_running] - Run as background task. Supported on linux and windows
 *   members. Windows launches the task detached via `Invoke-CimMethod Win32_Process.Create`
 *   (WMI provider host / session 0), independent of the SSH session's job object, since a plain
 *   background launch dies with the SSH channel there. darwin gets an advisory warning (the
 *   wrapper script is designed for Linux) but is not blocked. The command runs in the shell a
 *   plain execute_command uses on the member (bash on a Windows Git Bash member, PowerShell on
 *   other Windows members); task.log has every form of each substituted secret value redacted.
 *   Matches src/tools/execute-command.ts's long_running branch exactly. The call returns the
 *   `Task launched: task_id=...` text only after the task wrapper started on the member;
 *   otherwise it is a failure with `structuredContent.reason: 'launch_failed'` and no task_id.
 *   Poll the task with the monitor_task tool (result shape: {@link MonitorTaskResult}).
 *   While the task runs, the member's live-secret git sign-ins are renewed by a timer, as
 *   during any dispatch; that stops once monitor_task reports the task finished or the
 *   timer finds its wrapper gone.
 * @property {number} [max_retries] - Max crash retries (long_running only)
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {string} [restart_command] - Command for retry runs, e.g. checkpoint resume
 * @property {string} [run_from] - Override directory to run from
 * @property {number} [timeout_s] - Inactivity timeout in seconds (default: 120). Resets on every
 *   stdout/stderr chunk, so it is NOT a total limit; use max_total_s for that.
 * @property {number} [max_total_s] - Hard wall-clock ceiling in seconds (max 2147483): the command is killed
 *   after this total elapsed time regardless of output, and the result reason is
 *   'max_total_time'. Omitted = no total limit. Refused together with long_running.
 * @property {number} [timeoutMs] - Client-side request timeout override (ms). Not sent to
 *   the server; consumed locally by McpClient.request(). When omitted, a default is derived
 *   from timeout_s (see deriveTimeoutMs in this file).
 * @property {AbortSignal} [signal] - Optional AbortSignal to cancel the client-side wait for
 *   a response. Not sent to the server. Aborting rejects the pending request locally; it
 *   cannot cancel a job already accepted by the remote fleet-server (see client.mjs).
 */

/**
 * @typedef {Object} SessionStatsOptions
 * @property {string} [member_id] - Member uuid to read; omit on a member session (the calling member is used), required on a non-member session
 */

/**
 * @typedef {Object} SessionStatsResult
 * @property {string} member_id - Member uuid the counts belong to
 * @property {string} since - ISO time counting started (server start); a change between two snapshots means the server restarted
 * @property {number} kb - kb_* calls counted
 * @property {number} code - code_* calls counted
 * @property {number} total - kb + code
 * @property {Object<string, number>} tools - Per-tool counts (tools called at least once)
 */

/**
 * @typedef {Object} QueryErrorsOptions
 * @property {string} member - Member uuid whose errors to read; on a member session it must be the calling member
 * @property {number} since_seconds - Window: errors recorded in the last this many seconds, by the server's clock
 * @property {string} [code] - Only entries with this code, e.g. 'E-KB-HTTP-AUTH'
 * @property {string} [tool] - Only entries for this tool name
 * @property {'engine'|'session'} [origin] - Only entries from this origin (default: both)
 * @property {number} [limit] - Most recent entries to return (default 100, max 1000)
 */

/**
 * @typedef {Object} SessionRecordOptions
 * @property {string} [member_id] - UUID of the member. Takes precedence over member_name
 * @property {string} [member_name] - Friendly name of the member
 * @property {string} session_id - The session, as execute_prompt returned it in structuredContent.sessionId
 * @property {boolean} [include_answers] - Also return what each tool call answered (default false)
 */

/**
 * What a session really did, read from the log its CLI keeps.
 * @typedef {Object} SessionRecordResult
 * @property {string} session_id - The session that was asked for
 * @property {string} started_at - ISO time of its first entry
 * @property {Array<{ tool: string, ok: boolean, refused: boolean, answer?: string }>} tool_calls - Every tool call, in order. refused: the CLI did not let it run
 */

/**
 * One recorded tool-call error. Never carries the call's arguments or message text.
 * @typedef {Object} ErrorEntry
 * @property {string} at - ISO time it was recorded (that server's clock)
 * @property {string|null} member - Member uuid of the calling session; null for a non-member session
 * @property {'tool-call'} source
 * @property {'engine'|'session'} origin - engine: a session the engine opened as the member
 *   (origin=engine, e.g. apra-fleet call); session: any other
 * @property {string} tool
 * @property {string} code - The typed E-* code, or 'E-UNTYPED' for any other thrown error
 * @property {string|null} reason - The typed error's short reason token (e.g. 'expired'), an
 *   enum or constant of the error class, never caller data; else null
 */

/**
 * @typedef {Object} QueryErrorsResult
 * @property {string} member
 * @property {number} since_seconds
 * @property {number} total - Matches before `limit` was applied
 * @property {ErrorEntry[]} entries - Oldest first; the most recent `limit` when more matched
 */

/**
 * execute_prompt's `toolErrors`: every error the member's server recorded for that member
 * during the dispatch window with origin `session` -- the agent's tool calls and concurrent
 * sessions of it, not the engine's own calls as that member. `available: false` (with `detail`) when they
 * could not be read -- e.g. an older member install without query_errors, or the read was
 * skipped near a caller deadline -- never an empty list then. Full rules: execute_prompt
 * in docs/mcp-tools.md.
 * @typedef {Object} ToolErrorsReport
 * @property {boolean} available
 * @property {number} sinceSeconds - The window queried: this call's elapsed seconds plus a few seconds of slack
 * @property {number} [total] - Present when available
 * @property {ErrorEntry[]} [entries] - Present when available
 * @property {string} [detail] - Present when not available: why
 */

/**
 * Result-side shape of execute_command's `structuredContent`. Mirrors
 * src/tools/execute-command.ts's ExecuteCommandStructured. A command that ran
 * reports its real `exitCode` (isError absent). A command that never produced an
 * exit code -- the exec timed out, the transport failed, a cloud member could
 * not be started, or the pre-dispatch check failed -- reports `isError: true`,
 * a `reason`, and `exitCode: -1` (never a fake 0). Read it with
 * {@link commandFailureOf}.
 * @typedef {Object} ExecuteCommandStructured
 * @property {number} exitCode - Exit code of the command; -1 when it never produced one.
 * @property {string} stdout - Command stdout (credential values redacted).
 * @property {string} stderr - Command stderr, or the failure detail when isError is true.
 * @property {boolean} [isError] - true when the command did not run to an exit code.
 * @property {string} [reason] - Present with isError: 'timeout' (inactivity timeout) |
 *   'max_total_time' (hard total-time cap) | 'transport_error' (connection/channel failure) |
 *   'launch_failed' (long_running only: the launch exited nonzero or the task wrapper
 *   never started on the member) | 'cloud_start_failed' | 'preflight_offline' |
 *   'preflight_auth_expired' | 'preflight_auth_missing' | 'secret_refused' (a
 *   {{secret.NAME}} was refused and nothing ran; see `code`). A secret refusal is also an
 *   MCP error result (result.isError) whose text starts with "[FAIL] <code>: ".
 * @property {'E-SECRET-NOT-FOUND' | 'E-SECRET-EXPIRED' | 'E-SECRET-MEMBER-NOT-ALLOWED' | 'E-SECRET-UNAVAILABLE' | 'E-SECRET-POLICY-DENY' | 'E-SECRET-RAW-HANDLE' | 'E-LIVE-SECRET'} [code] -
 *   Present with reason 'secret_refused': the secret is missing, expired (persistent or
 *   session), not shared with this member, a cloud secret that cannot be used now (the message says
 *   what fixes it), its deny policy met a network tool, a raw
 *   sec:// handle was passed, or a live secret's helper failed.
 * @property {'secret_delivery_unavailable'} [storedEnvNotDelivered] - Present when the
 *   command ran WITHOUT the member's stored credential env vars because no
 *   owner-only file channel exists to deliver them (SFTP disabled, relay member).
 */

/**
 * Parsed JSON text returned by the monitor_task tool for a long_running task.
 * Mirrors src/tools/monitor-task.ts.
 * @typedef {Object} MonitorTaskResult
 * @property {string} taskId - The task id passed in.
 * @property {'running'|'completed'|'failed'|'launch_failed'|'unknown'} status - The wrapper's
 *   status.json status; 'launch_failed' when the task directory or wrapper never appeared on the
 *   member (the task never started); 'unknown' when the task state could not be read.
 * @property {number|null} exitCode - Final exit code, or null while running / never started.
 * @property {number} retries - Crash retries used so far.
 * @property {string|null} started - ISO start time, or null.
 * @property {string|null} updated - ISO time of the last status update, or null.
 * @property {boolean} pidAlive - Whether the task process is alive.
 * @property {string} [reason] - Present with status 'launch_failed' or 'unknown': why.
 * @property {number} [gpuUtilization] - Cloud members only.
 * @property {string|null} logTail - Last lines of task.log (credential values, raw and escaped/encoded, redacted).
 * @property {boolean} [autoStopped] - Set when auto_stop stopped the cloud instance.
 * @property {Array<{name: string, change: 'rotated'|'deleted'|'expired', live?: true}>} [secretChanges] -
 *   Present only when a {{secret.NAME}} the task resolved at launch has since been rotated,
 *   deleted or has expired: the task still uses the old value. Never carries a value.
 *   A live secret (live: true) is reported only as expired, once the token minted at
 *   launch is past its expires_at; a relaunch mints a fresh one.
 * @property {string} [secretWarning] - Present with secretChanges: the warning, with the
 *   member-OS stop step and the relaunch instruction.
 */

/**
 * @typedef {Object} ExecuteCommandFailure
 * @property {string} reason - The structured reason, or 'unflagged_failure' for a failure
 *   recognized only from the text of an older server that sent no structuredContent.
 * @property {string} message - Human-readable failure text.
 * @property {string} [code] - The stable refusal code when reason is 'secret_refused'
 *   (see ExecuteCommandStructured.code).
 */

/**
 * @typedef {Object} ListMembersOptions
 * @property {"compact" | "json"} [format] - Output format
 * @property {string[]} [tags] - Filter members by tags (AND semantics)
 */

/**
 * @typedef {Object} FleetStatusOptions
 * @property {"compact" | "json"} [format] - Output format
 * @property {string} [repo_path] - Absolute path to a repo checkout; adds that repo's code-intelligence index health and its KB scope's bible drift. The server's own cwd is never used. KB health itself always covers every project KB scope plus the global KB.
 */

/**
 * Remote KB credential health, `kbHealth.credential` in fleet_status json
 * output (one compact `kb credential:` line in compact output). Present only
 * when the KB config selects the http provider; this host only. Never carries
 * the token value, nor any JWT claim other than exp.
 * @typedef {Object} FleetStatusKbCredential
 * @property {"secret" | "live" | "literal"} kind - "secret": token_ref names a fleet secret looked up per request; "live": token_ref names a live secret whose script the server runs to mint the token (cached); "literal": a stored literal token
 * @property {string} url - Remote KB URL
 * @property {string} [secretName] - kind "secret" / "live": the secret's name
 * @property {"ok" | "missing" | "expired" | "unreadable" | "denied" | "not run" | "refreshing" | "failed"} [resolves] - kind "secret": metadata lookup result (an expired record is kept); "unreadable" when the credential store cannot be read or the value cannot be decrypted. kind "live": "not run" (no mint yet in this server process), "refreshing", "ok", "failed" (the last mint failed), "expired" (the cached token has expired)
 * @property {string | null} [lastWritten] - kind "secret": the secret record's created_at; null when missing or the store is unreadable
 * @property {string | null} [tokenExpiry] - kind "secret" / "live": JWT exp decoded locally (ISO time); null for a non-JWT or unresolved value
 * @property {string | null} [lastMinted] - kind "live": when the script last returned a token in this server process; null when never
 * @property {string | null} [lastFailure] - kind "live": why the last mint failed (never the token or the script's output); null unless resolves is "failed"
 * @property {string | null} [retryAfter] - kind "live": inside the retry backoff, when the script may run again; null otherwise
 * @property {string | null} lastSuccessfulCall - Last KB call accepted by the remote server in this server process; null when none yet
 * @property {string | null} lastRejectedCall - Last KB call rejected with HTTP 401 in this server process; null when none yet
 * @property {string} [hint] - kind "literal": the token cannot be refreshed; how to switch to {{secret.NAME}}
 */

/**
 * One live secret, an entry of `liveSecrets` in fleet_status json output (one
 * compact `live secret NAME` line in compact output; the key is absent when
 * there are none). This host only. Never carries a token or a bound value:
 * script text keeps its placeholders.
 * @typedef {Object} FleetStatusLiveSecret
 * @property {string} name - The live secret's name
 * @property {string} [script] - An inline script, with {{secret.NAME}} placeholders
 * @property {string} [path] - A script file's absolute path
 * @property {string[]} [args] - A script file's arguments
 * @property {string[]} bindings - Each binding as ENV_VAR={{secret.NAME}}
 * @property {"not run" | "refreshing" | "ok" | "failed" | "expired"} state - This server process's state: "not run" until the first mint
 * @property {string | null} lastMinted - When the script last returned a token in this server process; null when never
 * @property {string | null} expiresAt - The cached token's expires_at; null when none is cached
 * @property {string | null} lastFailure - Why the last mint failed (never the token or the script's output); null unless state is "failed"
 * @property {string | null} retryAfter - Inside the retry backoff, when the script may run again; null otherwise
 */

/**
 * Local KB semantic-search (embedding model) state, `kbHealth.embedding` in
 * fleet_status json output (one compact `kb embedding:` / `semantic search`
 * line in compact output). Reading it never loads or downloads a model.
 * @typedef {Object} FleetStatusKbEmbedding
 * @property {"idle" | "downloading" | "loading" | "ready" | "disabled" | "failed"} state - idle: loads on first use; downloading/loading: in progress (keyword and anchor search serve meanwhile); ready: hybrid recall on; disabled: embedding.model none or APRA_FLEET_KB_EMBED=off; failed: download or load failed, retried on a backoff
 * @property {string} [modelId] - Model id of the active profile (absent when disabled)
 * @property {string} [revision] - Pinned model revision (absent when disabled)
 * @property {number} [dims] - Vector dimensions (state "ready")
 * @property {string} [reason] - downloading, failed and disabled: why
 * @property {string} [fix] - downloading, failed and disabled: the command that changes it (apra-fleet kb model import <folder>, apra-fleet kb embedding <name|none>)
 */

/**
 * @typedef {Object} SendFilesOptions
 * @property {string[]} local_paths - Array of local file paths to upload
 * @property {string} [dest_subdir] - Destination subdirectory relative to work_folder on the member
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {Record<string, string>} [substitutions] - Optional map of token name to replacement value
 */

/**
 * @typedef {Object} ReceiveFilesOptions
 * @property {string[]} remote_paths - Paths on the member to download. Files are written by basename and a batch with duplicate basenames returns invalid-input.
 * @property {string} local_dest_dir - Local directory to write the downloaded files into
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 */

/**
 * structuredContent of a failed send_files / receive_files call. The MCP result then has
 * isError true and its text is the human message; a full success is a plain text result with
 * no isError and no structuredContent.
 * @typedef {Object} TransferFailureStructuredContent
 * @property {"transfer-failed"} error
 * @property {"failed" | "partial" | "path-blocked" | "invalid-input" | "member-unavailable"} reason - failed: no file succeeded or the transfer threw; partial: some files failed; path-blocked: dest_subdir/remote_path outside the work folder; invalid-input: null bytes, basename collision, unreadable source, substitution failure; member-unavailable: member lookup/auth/key check failed
 * @property {string} [detail] - the human text
 */

/**
 * @typedef {Object} RegisterMemberOptions
 * @property {string} friendly_name - Human-friendly name for this member (required)
 * @property {string} work_folder - Working directory on the target machine (required). For remote members, must be a fully-qualified/absolute path -- "~" and relative paths are rejected. A folder may hold at most one LLM member and one LLM-less (llm_provider none) member.
 * @property {"local" | "remote"} [member_type] - Member type (default: "remote")
 * @property {string} [host] - IP address or hostname of the remote machine
 * @property {string} [username] - SSH username
 * @property {number} [port] - SSH port (default: 22)
 * @property {"password" | "key"} [auth_type] - Authentication method
 * @property {string} [password] - SSH password; a {{secret.NAME}} naming a live secret must be the whole value (stored by name, minted at each connect)
 * @property {string} [key_path] - Path to SSH private key
 * @property {"read" | "push" | "admin" | "issues" | "security" | "full"} [git_access] - Git access level for this member
 * @property {string[]} [git_repos] - Git repositories this member can access (e.g. ["Apra-Labs/ApraPipes"])
 * @property {"github" | "bitbucket" | "azure-devops" | "none"} [vcs_provider] - VCS provider this member pushes to and opens pull requests against. Omit to auto-detect it from the member's git "origin" remote; "none" declares the member deliberately has no VCS provider.
 * @property {"aws"} [cloud_provider] - Cloud provider. When set, cloud_instance_id and key_path are required.
 * @property {string} [cloud_instance_id] - EC2 instance ID (e.g. "i-0abc123def456789a"). Required when cloud_provider is set.
 * @property {string} [cloud_region] - AWS region (default: "us-east-1")
 * @property {string} [cloud_profile] - AWS CLI profile name (e.g. "apra")
 * @property {number} [cloud_idle_timeout_min] - Minutes of inactivity before auto-stop (default: 30)
 * @property {string} [cloud_activity_command] - Custom shell command for workload detection. Must output "busy" or "idle" on stdout.
 * @property {"claude" | "codex" | "copilot" | "agy" | "opencode" | "none"} [llm_provider] - LLM provider for this member (default: "claude")
 * @property {"gpt-oss-120b" | "gpt-120" | "gemini-4-hydrogen-medium" | "haiku" | "gpt-5.4-mini"} [model_cheap] - Custom cheap model choice from a curated list
 * @property {"gemini-4-neon-high" | "gemini-4-neon-medium" | "gpt-oss-120b" | "gpt-120" | "sonnet" | "gpt-5.4"} [model_standard] - Custom standard model choice from a curated list
 * @property {"sonnet" | "opus" | "gemini-4-neon-xhigh" | "claude-opus-5-5-high" | "gpt-oss-120b"} [model_premium] - Custom premium model choice from a curated list
 * @property {{cheap?: string, standard?: string, premium?: string}} [model_tiers] - Per-member model tier map. The tiers you list are the tiers this member serves; a one-entry map serves only that tier (direct dispatches of other tiers resolve to it via the nearest-tier rule: round down first, then up). For a partial map the result text adds a "Serves: <tiers>" line.
 * @property {"codebase-memory" | "gitnexus" | "none"} [code_intel_provider] - Code-intelligence provider for this member (default: fleet-wide config)
 * @property {string} [category] - Optional group label
 * @property {string[]} [tags] - Optional list of free-form labels
 * @property {"false" | "auto" | "dangerous"} [unattended] - Permission mode for unattended execution
 *   ("auto" on a Claude model without auto-mode support, such as Haiku, runs acceptEdits)
 * @property {boolean} [unreservable] - Mark this member as never exclusively reservable, so it can be shared by more than one sprint at once (e.g. fleet-sprint's shared "backlog" role)
 * @property {"auto" | "skip" | "replace-full"} [fleet_install] - Whether registration installs/updates apra-fleet on the member, writes its per-folder apra-fleet MCP entry and verifies it (default "auto"; local members only get the MEMBER-session probe; a full install without the member-install marker is never touched). "replace-full": also explicitly opts in to replacing such a full install with a member install (backup of data and fleet.key, uninstall, member install, self-register). "skip" performs no install and reports the probe result only. Registration succeeds either way; the result reports fleetMcp, plus a WARNING (consequence, exact reason, OS-correct manual install steps; also fleetMcp.manualInstall) when a requested install/upgrade did not happen.
 * @property {"gitbash" | "pwsh7" | "powershell5"} [shell] - Override the probed Windows shell for this member. Windows members only -- ignored for non-windows members.
 */

/**
 * @typedef {Object} UpdateMemberOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {"auto" | "skip" | "replace-full"} [fleet_install] - "auto": for a remote member, install/upgrade the member's own apra-fleet when missing or older (build-aware), self-register, write its per-folder apra-fleet MCP entry and verify, even when nothing else changed; an install/upgrade that ran (or an install that only now became available) also adds the member apra-fleet tool rules to a claude member's permission allow-list through compose_permissions grant mode, keeping its role and grants (a NOTICE says so; a failure is a WARNING); a full install without the member-install marker is never touched. "replace-full": "auto" plus an explicit opt-in to replace such a full install with a member install (backup of data and fleet.key, uninstall, member install, self-register). "skip": never install. Omit: install only on a provider change. An install/upgrade/replace requested with "auto" or "replace-full" that does not happen (including on a member whose provider gets no member install: only claude and opencode members get one; reason provider-unsupported or no-per-project-mcp) fails the call: the MCP result has isError true, its text starts with an ERROR line naming the reason (plus a WARNING with consequence and OS-correct manual install steps; also fleetMcp.manualInstall) and structuredContent is {error: "fleet-install-not-done", fleet_install, reason, detail?, memberUpdated: true, memberId, fleetMcp?}; the other settings were saved. Nothing to install (up to date) is a success; an install implied by a provider change that does not happen stays a WARNING. Unknown input keys are rejected by the server.
 * @property {string} [friendly_name] - New friendly name
 * @property {string} [work_folder] - New working directory. For non-local (remote/relay) members, must be a fully-qualified/absolute path -- "~" and relative paths are rejected. A folder may hold at most one LLM member and one LLM-less (llm_provider none) member.
 * @property {string} [host] - New host
 * @property {string} [username] - New SSH username
 * @property {number} [port] - New SSH port
 * @property {"password" | "key"} [auth_type] - New auth method
 * @property {string} [password] - New SSH password, as a {{secret.NAME}} token; omitting it when one is needed fails at once with the store-it instruction
 * @property {boolean} [rotate_password] - Rotate the password of a member already using password auth (needs password, a {{secret.NAME}} token). Ignored if auth_type is not password.
 * @property {string} [key_path] - New SSH private key path
 * @property {"read" | "push" | "admin" | "issues" | "security" | "full"} [git_access] - Git access level for this member
 * @property {string[]} [git_repos] - Git repositories this member can access (e.g. ["Apra-Labs/ApraPipes"])
 * @property {string} [icon] - Override the auto-assigned emoji icon. Use named aliases (e.g. blue-circle, green-square) or a raw emoji.
 * @property {string} [cloud_region] - AWS region for the cloud instance
 * @property {string} [cloud_profile] - AWS CLI profile name
 * @property {number} [cloud_idle_timeout_min] - Minutes of inactivity before auto-stop
 * @property {string} [cloud_activity_command] - Custom shell command for workload detection. Must output "busy" or "idle". Pass empty string to clear.
 * @property {"claude" | "codex" | "copilot" | "agy" | "opencode"} [llm_provider] - Change the LLM provider
 * @property {"gpt-oss-120b" | "gpt-120" | "gemini-4-hydrogen-medium" | "haiku" | "gpt-5.4-mini"} [model_cheap] - Change custom cheap model
 * @property {"gemini-4-neon-high" | "gemini-4-neon-medium" | "gpt-oss-120b" | "gpt-120" | "sonnet" | "gpt-5.4"} [model_standard] - Change custom standard model
 * @property {"sonnet" | "opus" | "gemini-4-neon-xhigh" | "claude-opus-5-5-high" | "gpt-oss-120b"} [model_premium] - Change custom premium model
 * @property {{cheap?: string, standard?: string, premium?: string}} [model_tiers] - Per-member model tier map with free-form model IDs. The tiers you list are the tiers this member serves; a one-entry map serves only that tier (direct dispatches of other tiers resolve to it via the nearest-tier rule: round down first, then up). For a partial map the result text adds a "Serves: <tiers>" line.
 * @property {"codebase-memory" | "gitnexus" | "none"} [code_intel_provider] - Change the code-intelligence provider for this member
 * @property {string} [category] - Group label
 * @property {string[]} [tags] - Free-form labels
 * @property {"false" | "auto" | "dangerous"} [unattended] - Permission mode ("auto" on a
 *   Claude model without auto-mode support, such as Haiku, runs acceptEdits)
 * @property {boolean} [unreservable] - Mark/unmark this member as shared/never exclusively reservable
 * @property {"gitbash" | "pwsh7" | "powershell5"} [shell] - Override the probed Windows shell for this member. Windows members only -- ignored for non-windows members.
 * @property {"github" | "bitbucket" | "azure-devops" | "none"} [vcs_provider] - Directly set (override) this member's VCS provider. An explicit operator value, never auto-detected -- use this to correct a wrong auto-detect from register_member, or to set the provider without provisioning credentials. "none" clears it.
 */

/**
 * A member's own apra-fleet MCP observation (src/types.ts FleetMcpStatus).
 * @typedef {Object} FleetMcpStatus
 * @property {"available" | "unavailable"} state
 * @property {string} [reason] - Machine-readable cause when unavailable (e.g. install-too-old, E-FOLDER-TAKEN, mcp-entry-missing, role-agents-hide-member-tools, no-per-project-mcp)
 * @property {string} [version] - apra-fleet version the member's own install reports
 * @property {string} checkedAt - ISO 8601 time of the probe
 * @property {string} [detail] - Human-readable diagnostic
 * @property {boolean} [unverified] - KB/code tools could not be verified (e.g. agy)
 * @property {string} [fleetInstalledAt] - ISO 8601 time this fleet's own install run last succeeded on the member; carried across later probes; absent when the fleet never installed it (a refusal or observation-only probe never sets it)
 * @property {{reason: string, detail?: string}} [installFailure] - A requested apra-fleet upgrade that failed before the member was touched while the older install stayed in use; present on available and unavailable statuses, also named in detail
 * @property {{state: "missing" | "broken" | "version-mismatch", detail: string, fix: string}} [beads] - Present only when the beads CLI (bd) is not usable on a remote member, or runs but is off the pinned major.minor (state "version-mismatch", E-BD-VERSION-MISMATCH); "missing" means neither on its PATH nor in <home>/.apra-fleet/bin; independent of state; absent when bd works or could not be probed
 * @property {number} [port] - Remote members: the port of the member's own apra-fleet install, resolved from its member-install marker; the member MCP URL (per-folder entry and per-session config) uses it
 * @property {"marker" | "default"} [portSource] - Where port came from: the member-install marker, or the built-in default because the install recorded no port (detail says so)
 * @property {{previousVersion: string, removed: string[], backupPath: string, notes?: string[]}} [replacedFullInstall] - Set by the probe that replaced a full install with a member install (fleet_install "replace-full"): replaced version, what was removed or moved, the timestamped backup directory on the member, and notes (e.g. the idle fleet-sprint supervisor stopped and restarted, or the command to restart it)
 * @property {string} [manualInstall] - Set when a requested apra-fleet install/upgrade on the member did not happen (any install reason, e.g. no-matching-release, checksum-unavailable, download-failed): OS-correct manual steps to install the orchestrator build on the member by hand (anonymous release download URL, SHA-256 check, member-mode install, then update_member); register_member prints them in a WARNING and still succeeds; update_member also fails the call (isError) when fleet_install "auto"/"replace-full" was requested
 * @property {{tag: string, wantedBuild: string, why: string}} [sameCoreFallback] - Set when no release carries the orchestrator's exact build and the member had no apra-fleet or an older core, so the signed stable release of the same core (tag) was installed instead of wantedBuild; register_member/update_member print a NOTICE
 */

/**
 * Code intelligence availability reported by member_detail.
 * @typedef {Object} CodeIntelStatus
 * @property {string|null} provider - 'gitnexus' | 'codebase-memory' | 'none' (null when it could not be resolved)
 * @property {boolean} available
 * @property {string} [cause] - Why it is unavailable; absent when available
 * @property {string} [remedy] - What to do about the cause; absent when available
 */

/**
 * Structured result returned by memberDetail() when called with format: 'json'
 * (src/tools/member-detail.ts). When format is 'compact' (the default), memberDetail()
 * instead returns a plain multi-line text summary, not this shape.
 * @typedef {Object} MemberDetailResult
 * @property {string} server_version - Fleet server version string
 * @property {string} name - Friendly name of the member
 * @property {string} icon - Emoji icon for this member
 * @property {string} id - UUID of the member
 * @property {"local" | "remote"} type - Member type
 * @property {string} host - "(local)" for local members, or "host:port" for remote members
 * @property {string} [username] - SSH username (remote members)
 * @property {string} os - Detected/registered operating system
 * @property {"gitbash" | "pwsh7" | "powershell5"} [shell] - Registered Windows shell for this member (Windows members only)
 * @property {string} folder - Working directory on the target machine
 * @property {string} [repo_remote_url] - Origin URL of the git repo in `folder`, when known
 * @property {string} [vcsProvider] - VCS provider configured for this member
 * @property {Array<{label: string, provider: string, scopeUrl: string|null, expiresAt: string|null,
 *   memberScoped: boolean, liveSecret?: string, cloudSecret?: string, removalPending?: {reason: string, since: string}}>} [vcsCredentials] - Every VCS credential label the member holds (never
 *   the token). memberScoped: the helper is the member's own per-member file
 *   (`.fleet-git-credential-<label>.<member id>` in the member home), not the shared legacy one.
 *   liveSecret: the name of the live secret its token comes from; the server renews it, also after expiresAt.
 *   cloudSecret: the name of the cloud secret it was made from. removalPending: it is no longer used
 *   and its file is still to be removed from the member.
 * @property {Array<{provider: "github", label: string, scopeUrl: string, expiredAt: string,
 *   madeBy: "github-app"}>} [expiredAppSignIns] - GitHub App sign-ins the server removed when they
 *   expired. NOT credentials: nothing is left on the member. A new sign-in for the same provider and
 *   scope or label, or revoke_vcs_auth, removes the entry. Absent on older servers.
 * @property {"read" | "push" | "push+pr" | "admin" | "issues" | "security" | "full"} [gitAccess] - Git access level
 *   this member's VCS credentials are minted at (register_member/update_member's git_access). Absent
 *   when the member was registered without an explicit level. Consumers that need to know whether a
 *   minted token carries a given permission (e.g. GitHub's 'workflows', required to push any
 *   .github/workflows/** change) must read THIS, not their own provisioning default -- the two differ
 *   exactly for the members at risk.
 * @property {string[]} [permissionConfigPaths] - The member's provider permission config file(s)
 *   that compose_permissions writes (work-folder-relative, or home-anchored "~/..."), e.g.
 *   ['.claude/settings.local.json'] for Claude. [] when the provider cannot name them yet (agy before
 *   its project is provisioned). Reported even for an offline member. Absent on older servers.
 * @property {Object} connectivity - Connectivity check result (status, latencyMs, auth, keyPath, or error)
 * @property {boolean} [offline] - Set when the member could not be reached
 * @property {string} llmProvider - LLM provider for this member (default: "claude")
 * @property {{cheap?: string, standard?: string, premium?: string}|null} [modelTiers] - The member's model_tiers as
 *   declared: the keys present are the tiers it serves (fleet-sprint routes by them). null = no map, every tier.
 * @property {string|null} [agyProjectId] - agy members only: id of the member's own agy project
 *   (~/.gemini/config/projects/<id>.json), passed as `--project <id>` on every dispatch; null until
 *   provisioned (compose_permissions/execute_prompt provision it on first use)
 * @property {FleetMcpStatus|null} fleetMcp - Last recorded state of the member's own apra-fleet MCP
 *   server (null when never probed). Recoverable: `member_detail { refresh: true }` re-probes and records.
 * @property {string|null} [fleetMcpFix] - One-line operator fix for `fleetMcp` when the member's KB/code tools are
 *   not usable (state "unavailable" or `unverified`); null when available and verified
 * @property {CodeIntelStatus|null} [codeIntel] - Whether code intelligence (code_* tools) can run for this member,
 *   with the cause and remedy when it cannot (e.g. npx/node missing from the apra-fleet service PATH). null for
 *   remote members: their code tools run on the member host, not on this server.
 * @property {Object} [llm_cli] - LLM CLI info: { version, auth, authNote }. auth names the
 *   credential sources present: "none", or a "+"-joined list in this fixed order of "api-key" (an
 *   API-key env var), "oauth-token" (an OAuth/setup-token env var, e.g. CLAUDE_CODE_OAUTH_TOKEN),
 *   "oauth-login" (the provider's OAuth credentials file) -- e.g. "oauth-token",
 *   "api-key+oauth-login". Same value as list_members llm_auth. authNote: with more than one source,
 *   which one the CLI uses (e.g. "api-key takes precedence over oauth-login"); null otherwise.
 * @property {Object|string} [tokenUsage] - Cumulative token usage, or "compute only" for llmProvider "none"
 * @property {Object} [session] - Session info: { id, lastActivity, lastLlmActivityAt, status,
 *   statusSource, busyPid, idleSecs }. status is "busy", "idle", "idle (unrelated <cli> processes
 *   running)" or "unknown". statusSource names the signal that produced busy and is null otherwise:
 *   "in-flight-dispatch" (this server has an execute_prompt running for the member; busyPid = its
 *   stored dispatch pid) or "fleet-process" (the member-side probe found a fleet-launched CLI process
 *   -- argv carries the dispatch prompt file plus this member's session id or quoted work folder;
 *   busyPid = the matched pid). busyPid is null when no pid was captured. Processes of the same CLI
 *   name that fleet did not launch never make a member busy. detachedDispatch (when present): the
 *   latest execute_prompt/execute_command whose MCP caller disconnected and that kept running --
 *   { tool, inv, disconnectedAt, finishedAt?, outcome?: 'ok'|'failed', exitCode?, reason?, sessionId? };
 *   finishedAt is absent while it still runs. No output. In server memory only.
 * @property {Object} [resources] - System resource snapshot: { cpu, memory, disk, gpu }
 * @property {string} [branch] - Current git branch in `folder`, when it is a git repo
 * @property {Object} [cloud] - Cloud instance details, for cloud-backed members only
 */

/**
 * @typedef {Object} RemoveMemberOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {boolean} [force] - Remove even if the member is currently busy
 */

/**
 * @typedef {Object} StopPromptOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {string} [sprint_id] - Stop the running prompt only if its execute_prompt carried this
 *   sprint_id. A server that does not know the parameter ignores it and stops ANY prompt: check its
 *   tools/list entry first.
 */

/**
 * @typedef {Object} StopPromptStructured
 * Present only when sprint_id was given.
 * @property {'stopped'|'not_running'|'not_confirmed'|'member_not_found'} outcome - "stopped": the
 *   prompt was shown to have ended; "not_running": no prompt of this sprint runs on the member (another
 *   one is left alone); "not_confirmed": it may still be running and the member stays busy until it ends
 * @property {string} [detail] - One sentence saying why
 * @property {number} [pid] - The process that was killed, when known
 */

/**
 * @typedef {Object} MemberReservationOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {"reserve" | "release" | "force_release"} action - "reserve" claims the member for
 *   sprint_id (fails if already reserved by someone else); "release" clears it only if sprint_id
 *   matches the current holder; "force_release" clears it regardless of owner.
 * @property {string} [sprint_id] - Sprint/session id claiming or releasing the reservation.
 *   Required for "reserve" and "release", ignored for "force_release".
 */

/**
 * @typedef {Object} MemberReservationStructured
 * @property {"reserved" | "reservation_refreshed" | "released" | "force_released" |
 *   "already_reserved_by_other" | "not_reserved" | "unreservable" | "invalid_input" |
 *   "member_not_found" | "failed"} outcome - Machine-readable outcome discriminator. Branch on
 *   this field; never string-match the human-readable summary text.
 * @property {boolean} ok - True when the requested operation took effect (or was already true).
 * @property {"reserve" | "release" | "force_release"} action - The action that was requested.
 * @property {string|null} memberId - Registry id of the resolved member, null when none resolved.
 * @property {string|null} memberName - Friendly name of the resolved member, null when none resolved.
 * @property {string|null} sprintId - The sprint id supplied by the caller, null when none.
 * @property {string|null} ownerSprintId - The sprint that held the reservation when the call
 *   arrived, null when the member was unreserved. On "already_reserved_by_other" this is the
 *   blocking owner.
 *
 * Mirrors src/tools/member-reservation.ts's MemberReservationStructured field-for-field
 * (apra-fleet-3swo.7.1). The tool still returns the same human-readable summary in
 * `content[0].text`; this shape is the machine-readable half of the same response.
 */

/**
 * @typedef {Object} ProvisionLlmAuthOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {string} [api_key] - AI provider API key or Claude Code OAuth token
 *   (sk-ant-oat..., from `claude setup-token`; routed to CLAUDE_CODE_OAUTH_TOKEN). If
 *   omitted, a credential already stored for the member is re-deployed, else the local
 *   OAuth session is copied to the member. Supports {{secret.NAME}} token -- resolved
 *   from the credential store server-side before use.
 * @property {boolean} [force_oauth_copy] - Only without api_key: copy the local OAuth
 *   session even when the member has a stored env credential, and clear that credential
 *   (ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN) so the copied login applies.
 * @property {boolean} [clear_stored_credentials] - Remove ALL credential env vars stored for
 *   the member in the fleet registry and do nothing else (registry only; works for relay,
 *   offline and local members). The recovery for reason secret_delivery_unavailable.
 *   Cannot be combined with api_key or force_oauth_copy.
 */

/**
 * @typedef {Object} VcsCredentialExecOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {string} command - The credential-requiring command to run on the member. MUST
 *   contain at least one of two placeholders where the credential belongs (both may appear in
 *   the same command): {{vcs_token}}, referenced BARE (never inside your own quotes) -- the
 *   server substitutes it with the value ALREADY escaped AND quoted for that member's shell, so
 *   wrapping it in your own quotes double-escapes it and surfaces as a false 401; or
 *   {{vcs_token_inline}}, referenced INSIDE your own single quotes -- the server substitutes it
 *   with the value escaped for the interior of a single-quoted string, with no quotes of its
 *   own, for interpolating the token into a larger already-quoted value (e.g. an Authorization
 *   header) where a bare, self-quoting substitution cannot compose.
 *   Bitbucket REST uses the token as a Bearer value
 *   (-H 'Authorization: Bearer {{vcs_token_inline}}'), with no username and no email.
 *   Two further OPTIONAL placeholders substitute the credential helper's git username under
 *   exactly the same two dialects (for Bitbucket always x-bitbucket-api-token-auth, a git-only
 *   username, never a REST login): {{vcs_username}}, referenced BARE -- already escaped AND
 *   quoted for that member's shell; and {{vcs_username_inline}}, referenced INSIDE your own
 *   single quotes -- escaped for the interior of a single-quoted string, with no quotes of its
 *   own. A username placeholder may not appear on
 *   its own: a token placeholder is still required, or the call is refused with
 *   reason "placeholder_missing". If the command references a username placeholder and the
 *   helper prints no username= line, the call fails with reason "username_empty" and dispatches
 *   nothing.
 * @property {string} [label] - Credential label provision_vcs_auth deployed the helper under
 *   (it defaults to the provider name there, e.g. "github" or "azure-devops"). Mutually
 *   exclusive with url. Omit both for the unlabelled helper.
 * @property {string} [url] - The repository URL the command acts on (https, ssh or scp-like
 *   git remote form). The server picks the member credential git would use for it: the
 *   member's credentials for the URL's provider whose scope covers it, most specific scope
 *   first, then the provider-named label, then alphabetical; a machine-wide legacy helper is
 *   never used when the member has its own credential on that host. Mutually exclusive with
 *   label (both -> reason "invalid_arguments"); no covering credential -> reason
 *   "no_matching_credential", whose text names the provision_vcs_auth call that fixes it.
 * @property {number} [timeout_s] - Inactivity timeout in seconds for the command (default: 120).
 *   On expiry the command's remote process tree is killed and the result is reason
 *   'dispatch_failed' with a "Command timed out" message.
 */

/**
 * @typedef {Object} VcsCredentialExecStructured
 * @property {boolean} ok - True when the credential-requiring command was dispatched. Read
 *   exitCode for the command's own outcome.
 * @property {"ok" | "member_not_found" | "placeholder_missing" | "unsupported_member_os" |
 *   "credential_read_failed" | "credential_empty" | "username_empty" |
 *   "dispatch_failed" | "invalid_arguments" | "no_matching_credential"} reason - Machine-readable
 *   outcome code. Branch on this, never on the text.
 * @property {number|null} exitCode - Exit code of the dispatched command, null if it never ran.
 * @property {string} stdout - Command stdout, with every occurrence of the credential redacted.
 * @property {string} stderr - Command stderr, with every occurrence of the credential redacted.
 * @property {number} tokenRedactions - How many times credential material had to be redacted out
 *   of stdout+stderr -- the token, plus the helper git username when the command substituted one. Each is replaced by the plain marker [REDACTED]; no secret name or type label appears.
 *   Normally 0; nonzero means the command echoed its own credential back.
 * @property {string|null} credentialLabel - Credential label used, or null for the unlabelled helper.
 * @property {string|null} credentialScopeUrl - Scope URL recorded for the credential used, or null.
 * @property {string|null} credentialProvider - Provider recorded for the credential used, or null.
 * @property {boolean|null} credentialMemberScoped - True for the member's own helper, false for a
 *   legacy shared one, null when unknown.
 * @property {string|null} credentialExpiresAt - ISO expiry recorded for the credential used, or null.
 * @property {"label" | "url" | "url-provider-default" | "default"} credentialResolvedBy - How the
 *   credential was chosen: named by label, resolved from url by scope, the URL provider's
 *   provider-named label (the member records no labelled credential), or the unlabelled helper.
 * @property {string|null} requestedUrl - The url argument without userinfo, or null.
 * @property {string|null} credentialFix - The provision_vcs_auth call that would (re)deploy a
 *   credential for the URL when chosen by url; null otherwise.
 * @property {string|null} memberId - Registry id of the resolved member, or null.
 * @property {string|null} memberName - Friendly name of the resolved member, or null.
 * @property {string[]} [warnings] - Present when a live-secret git sign-in of the member could
 *   not be renewed before the command ran (`VCS sign-in <label> could not be renewed: ...`).
 *   The command still ran; the same lines end the text as [WARN] lines.
 *
 * Mirrors src/tools/vcs-credential-exec.ts's VcsCredentialExecStructured field-for-field
 * (apra-fleet-3swo.7.3). The plaintext credential appears in NO field of this payload.
 */

/**
 * @typedef {Object} ProvisionAuthStructured
 * @property {boolean} ok - True when credentials were deployed (verified or not).
 * @property {"ok" | "deployed_unverified" | "deployed_with_errors" | "skipped_local_member" |
 *   "member_not_found" | "member_offline" | "secret_variable_not_found" |
 *   "secret_variable_denied" | "secret_variable_expired" | "oauth_not_supported" |
 *   "oauth_token_expired_no_refresh" | "oauth_credential_file_missing" |
 *   "oauth_credential_write_failed" | "oauth_settings_merge_failed" | "oauth_copy_failed" |
 *   "secret_delivery_unavailable" | "stored_credentials_cleared" |
 *   "invalid_arguments"} reason - Machine-readable outcome code.
 *   Branch on this, never on the text. secret_delivery_unavailable: the member has no channel
 *   that delivers the key without a command line (relay member, SFTP unavailable).
 *   stored_credentials_cleared: clear_stored_credentials removed the stored env vars (ok=true).
 * @property {string|null} provider - The resolved ProviderAdapter's own name (claude, codex,
 *   copilot, agy, opencode or none -- there is no gemini adapter), null when unresolved.
 * @property {string|null} credentialLabel - What was deployed, never the secret: the env var
 *   name for the API-key flow (e.g. ANTHROPIC_API_KEY) or "oauth" for the file-copy flow.
 * @property {string|null} expiresAt - Credential expiry as an ISO timestamp, or null meaning
 *   "no expiry tracked -> OK".
 * @property {boolean} verified - True when the post-deploy auth check confirmed working auth.
 * @property {string|null} memberId - Registry id of the resolved member, or null.
 * @property {string|null} memberName - Friendly name of the resolved member, or null.
 *
 * Mirrors src/tools/provision-auth.ts's ProvisionAuthStructured field-for-field
 * (apra-fleet-3swo.7.2). Carries no plaintext credential of any kind.
 */

/**
 * @typedef {Object} LegacyGlobalHelperOutcome
 * @property {string} scopeUrl - Scope whose global key `credential.<scopeUrl>.helper` was looked at.
 * @property {"removed" | "not_present" | "kept_for_member" | "failed"} outcome - "removed": fleet's
 *   legacy value was removed, so git run outside fleet dispatches no longer gets the fleet token
 *   for that scope. "not_present": no fleet value on the key; nothing changed. "kept_for_member":
 *   left because another member runs as the same host user; fleet no longer refreshes it.
 *   "failed": the cleanup failed or its result could not be confirmed; check the key.
 * @property {number} removedValues - Fleet's own values removed from the key.
 * @property {number} keptValues - Values fleet did not write (counted, never echoed); always kept.
 * @property {string|null} keptForMember - Member the legacy helper was kept for, else null.
 * @property {string|null} notice - The warning line also shown in the text, or null.
 *
 * Mirrors src/tools/provision-vcs-auth.ts's LegacyGlobalHelperOutcome.
 */

/**
 * @typedef {Object} ProvisionVcsAuthStructured
 * @property {boolean} ok - True when the credential was actually deployed onto the member.
 * @property {"ok" | "deployed_unverified" | "deployed_verification_skipped" |
 *   "member_not_found" | "member_offline" | "secret_variable_not_found" |
 *   "secret_variable_denied" | "secret_variable_expired" | "live_secret_failed" |
 *   "credential_missing" | "credential_assembly_unsupported" | "credential_assembly_failed" |
 *   "deploy_threw" | "deploy_failed" | "app_not_configured" | "scope_url_invalid"} reason - Machine-readable outcome
 *   code. Branch on this, never on the text. "credential_missing": the secret field is absent
 *   (message names it and carries the store-it instruction; nothing was prompted). "scope_url_invalid":
 *   scope_url is not a plain scheme://host[:port][/path] URL; nothing was deployed.
 *   "credential_assembly_failed": a required field is absent, or the token cannot be written on
 *   the member (a line break or control character in it; message names the field and the secret).
 *   "app_not_configured": github-app mode was asked for but this server has no GitHub App;
 *   nothing on the member was touched.
 * @property {string} provider - The VCS provider requested.
 * @property {string} credentialLabel - Credential label the helper was deployed under
 *   (defaults to the provider name).
 * @property {string|null} scopeUrl - Git credential scope URL the helper was registered for.
 * @property {string|null} expiresAt - Token expiry as an ISO timestamp, or null meaning "no
 *   expiry tracked -> OK" (the reading checkVcsTokenExpiry applies server-side). Read this
 *   instead of scraping an "expiresAt:" line out of the summary text.
 * @property {boolean} verified - True only when testConnectivity() actually ran AND succeeded.
 * @property {boolean} verificationSkipped - True when the connectivity check was not performed.
 * @property {string|null} verificationReason - The provider's machine-readable verification
 *   cause naming which channel failed, when it reports one (Bitbucket: "ok",
 *   "rest_unauthorized", "rest_failed", "git_auth_failed", "git_failed"); null when the
 *   provider reports none or the check was skipped.
 * @property {Record<string, string>|null} metadata - The provider's own deploy metadata,
 *   filtered through a server-side key allowlist before it reaches this field (an unrecognised
 *   key is dropped, never passed through). Providers additionally mask the token value here to
 *   its first four characters plus asterisks, so this never carries the plaintext token.
 * @property {string|null} expiryWarning - Near-expiry warning text when one applies, else null.
 * @property {string|null} fileWarning - Set when the sign-in file was written on the member but
 *   could not be restricted to its user (other accounts there may read the token), else null.
 * @property {LegacyGlobalHelperOutcome|null} legacyGlobalHelper - Upgrade migration of a legacy
 *   helper this label held (an older release registered it in the per-OS-user global git
 *   config), or null when there was none. See LegacyGlobalHelperOutcome.
 * @property {string|null} memberId - Registry id of the resolved member, or null.
 * @property {string|null} memberName - Friendly name of the resolved member, or null.
 * @property {string|null} message - Human-readable cause of a non-ok outcome (e.g. "No repos
 *   specified and none on agent config."), or null when ok is true. Previously this text only
 *   reached the caller inside the tool's `text` content, so a caller reading only
 *   structuredContent saw nothing but the bare `reason` code. Read this instead of parsing the
 *   `[FAIL] ...` prefix out of `text`.
 *
 * Mirrors src/tools/provision-vcs-auth.ts's ProvisionVcsAuthStructured field-for-field
 * (apra-fleet-3swo.7.2).
 */

/**
 * @typedef {Object} ProvisionKbAuthOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {string} secret - NAME of a static or live secret on the orchestrator that holds or
 *   mints the KB token (not a value, not a placeholder). Must not be deny and must be shared with
 *   the member.
 * @property {string} remote - KB server URL, http(s), as the member reaches it. For a local member
 *   it must be the remote the orchestrator KB config already names.
 * @property {"rejected"} [reason] - The KB server refused the token this secret last gave out: a
 *   cached live token is dropped and a new one minted before the push.
 * @property {boolean} [keep_member_kb] - Remote member: never rewrite a member KB config that names
 *   another remote, names this remote with its own token source, uses its local store or cannot be
 *   read; such a member is refused (member-kb-other-remote, member-kb-other-token,
 *   member-kb-local-store, member-kb-unreadable) before any mint or push.
 * @property {boolean} [overwrite_member_secret] - Remote member: replace a member secret of this
 *   name that a provision push did not store (its user set it, or it is a live secret). Default
 *   false: refused as member-secret-exists, nothing on the member changed.
 */

/**
 * @typedef {Object} ProvisionKbAuthStructured
 * @property {boolean} ok - True when the token reached the member and was verified.
 * @property {{id: string, name: string}} member - The member provisioned.
 * @property {"kb"} kind - Always "kb".
 * @property {string} secret - The secret name.
 * @property {string|null} expiresAt - The token expiry pushed with it, or null for none.
 * @property {"live"|"static"} secretKind - live: minted on the orchestrator; static: a stored
 *   value that only an operator renews.
 * @property {string|null} refreshAt - When to push again to keep the member's copy fresh:
 *   expiresAt minus T (config.json liveSecrets.*); null when expiresAt is null.
 * @property {{status: "verified"} | {status: "failed", reason: "rejected" | "unreachable" |
 *   "not-configured" | "unverified", detail: string}} verification - Outcome of the one KB
 *   call on the member (remote) or the resolve on the orchestrator (local, no KB call).
 * @property {{reason: "kb-config-created" | "kb-config-replaced-sqlite" |
 *   "kb-config-replaced-remote" | "kb-config-replaced-token" | "kb-config-replaced-unreadable",
 *   detail: string} | null} memberChange - What the member's KB config was before this call
 *   wrote it, or null when it already named this remote and secret. Kept when verification
 *   failed: the new config stays.
 *
 * A refusal or failure is an error result instead (isError), whose structuredContent is
 * `{ok: false, code: "E-PROVISION-AUTH", reason, message, expiresAt?}`. reason is one of
 * member-not-found, unknown-kind, bad-input, secret-not-found, secret-unreadable,
 * secret-expired, member-not-allowed, policy-deny, mint-failed, relay-unsupported,
 * member-unreachable, install-too-old, not-member-install, kb-not-configured, kb-other-remote,
 * member-kb-other-remote, member-kb-other-token, member-kb-local-store, member-kb-unreadable,
 * secret-file-unavailable, delivery-failed, member-secret-exists, kb-setup-failed.
 * kb-setup-failed means the secret was stored on the member but its KB was not set up to use it;
 * expiresAt is then the expiry of that stored copy.
 * No field carries a value. Mirrors src/tools/provision-kb-auth.ts.
 */

/**
 * @typedef {Object} ProvisionVcsAuthOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {"github" | "bitbucket" | "azure-devops"} provider - VCS provider to configure
 * @property {string} [label] - Credential label (slug, e.g. "work-github"). Defaults to provider name.
 * @property {boolean} [non_interactive] - Accepted and ignored: nothing waits for a secret any more.
 *   A missing secret field (api_token / pat / token) always returns ok=false with reason
 *   "credential_missing" naming the field, with the store-it instruction.
 * @property {string} [scope_url] - Git credential scope URL (e.g. "https://github.com/my-org").
 *   Must be a plain scheme://host[:port][/path] URL, else reason "scope_url_invalid".
 *   Defaults to "https://<host>". For an Azure DevOps repo on the legacy host, pass
 *   "https://ORG.visualstudio.com" so the PAT is bound to the host the member pushes to.
 * @property {"github-app" | "pat"} [github_mode] - GitHub auth mode: github-app (mint via
 *   configured app) or pat (personal access token)
 * @property {string} [token] - Personal access token (GitHub PAT or Azure DevOps PAT).
 *   Supports {{secret.NAME}} token -- resolved from the credential store server-side before use.
 * @property {"read" | "push" | "push+pr" | "admin" | "issues" | "security" | "full"} [git_access] - GitHub App mode
 *   only: what the token may do. Use "push+pr" to create pull requests and dispatch workflows (see
 *   docs/api-reference.md for every level). GitHub App access
 *   level override
 * @property {string[]} [repos] - GitHub App repository list override
 * @property {boolean} [gh_login] - GitHub only: also log the gh CLI in with the new token. gh
 *   keeps ONE login per OS user, so this replaces the token every other process of that user
 *   runs gh with. Default: only for label "github" on a remote member no other registered
 *   member shares; otherwise skipped and metadata.ghCliAuth says why. true: always; false: never. A gh login
 *   made this way is not refreshed; for unattended operator automation run gh as
 *   `apra-fleet operator-auth exec -- gh ...`.
 * @property {string} [email] - OPTIONAL Bitbucket account email. Ignored for authentication
 *   (git uses the fixed token username x-bitbucket-api-token-auth, REST uses a Bearer token);
 *   kept only as metadata if given.
 * @property {string} [api_token] - Bitbucket API token (required for bitbucket). Store it as the
 *   fleet secret bitbucket_api_token and pass {{secret.bitbucket_api_token}} -- resolved from
 *   the credential store server-side before use.
 * @property {string} [workspace] - Bitbucket workspace slug (required for bitbucket).
 * @property {string} [org_url] - Azure DevOps organization URL (e.g. https://dev.azure.com/myorg,
 *   or the legacy https://myorg.visualstudio.com)
 * @property {string} [pat] - Azure DevOps personal access token. Supports {{secret.NAME}}
 *   token -- resolved from the credential store server-side before use.
 * @property {string} [pat_expires_at] - ISO 8601 date/time the Azure DevOps PAT expires, as
 *   chosen when creating the token. Propagated to the member registry so provisioning can
 *   warn when the PAT is nearing expiry. Must be parseable by Date.parse -- the server
 *   REJECTS an unparseable value rather than storing it, because a NaN expiry silences the
 *   warning entirely (the credential-cleanup timer skips auto-revoke scheduling when no
 *   real expiry is known, rather than falling back to any default TTL).
 */

/**
 * @typedef {Object} VcsPullRequestResponseMapping
 * @property {string} idField - Body field carrying the PR identifier
 *   (GitHub: 'number', Azure DevOps: 'pullRequestId').
 * @property {string|null} webUrlField - Body field carrying the browsable PR
 *   URL, or null when the body carries none (Azure DevOps).
 * @property {string|null} webUrlTemplate - Template to CONSTRUCT the
 *   browsable URL when webUrlField is null, or null when the URL is read
 *   straight from the body.
 *
 * Mirrors the `pullRequestResponse` descriptor hook (apra-fleet-lzfv.4) from
 * packages/apra-fleet-se/fleet-sprint/vcs-providers/index.mjs and the
 * canonical src/services/vcs/types.ts `VcsPullRequestResponseMapping`
 * field-for-field, so the fleet-sprint provider registry, the server-side
 * VCS contract and this client never drift. Declaration-only: the
 * executable `map(body, ctx)` the JS descriptor also carries is
 * deliberately NOT restated here, because index.mjs's own contract comment
 * says a mirroring consumer restates `idField`/`webUrlField`/
 * `webUrlTemplate` while `map` stays the single executable source of truth
 * that reads those same declared fields. This typedef is declarative-only
 * today: no MCP tool in this client yet returns a create-pull-request
 * response for a caller to map.
 */

/**
 * @typedef {Object} ComposePermissionsOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 * @property {"doer" | "reviewer"} [role] - Base profile. Provide at least one of role or tags.
 * @property {string[]} [tags] - Member tags; "doer"/"reviewer" sets the primary mode
 *   and wins over role when both are given. Other tags load tag-<name>.json profiles.
 * @property {string} [project_folder] - Local folder holding the permissions.json
 *   ledger (grants, stacks, the role last composed); its basename is also tried as a
 *   work-folder subfolder for stack detection. Omit to use the member's default
 *   ledger folder in the fleet server's data directory.
 * @property {string[]} [grant] - Reactive mode: additional permissions to grant.
 *   Each entry is checked against the NEVER_AUTO_GRANT denylist, which is
 *   wildcard-matched (not exact-matched) against a normalized form of the
 *   request: sudo/su/doas, `bash -c`/`sh -c`/eval, env/printenv, nc/nmap,
 *   `chmod 777`, process-killing commands (kill, pkill, killall, taskkill,
 *   tskill, Stop-Process, wmic process delete/terminate -- Bash or PowerShell
 *   form, any case, path or .exe), any catch-all such as `Bash(*)`, and any
 *   payload containing a shell-chaining metacharacter (| ; && backtick $() are
 *   rejected outright, for every caller. A refused process-kill grant's text
 *   says so. Every composed config also carries deny rules for
 *   process-killing commands; they reduce the risk of a role killing
 *   processes it did not start but cannot rule it out while other
 *   interpreters (e.g. `Bash(bash:*)`) are allowed.
 * @property {string} [grant_reason] - Reason for the grant (stored in ledger)
 * @property {string[]} [stacks] - Stacks to grant even when no marker file is detected
 *   (profile names, e.g. node, python, rust, go, jvm, cpp, dotnet). Persisted in the
 *   ledger. Each declared stack's main tool must exist on the member, else the call
 *   fails with a `[FAIL] declared stack ...` line. A repo can also declare them in a
 *   checked-in `.fleet/stacks.json` (`{"stacks":["node"]}`).
 * @property {boolean} [reset] - Replace the member's allow list with the composed one
 *   instead of adding to it. Without it, a compose under the same role keeps every
 *   existing allow rule (`Kept N existing rules ...` line); a role or tag change resets
 *   to the new policy plus ledger grants. Every removed rule is named
 *   (`Removed N rules (...)` line).
 * @property {boolean} [dry_run] - Compose only: return the allow list the role/tags
 *   (plus detected and declared stacks, plus the ledger) would deliver, as JSON text
 *   {@link ComposePermissionsDryRunResult}, without writing anything to the member.
 *   Ignored with `grant`. Use it to check whether a grant is within the member's
 *   composed policy.
 */

/**
 * @typedef {Object} ComposePermissionsDryRunResult
 * The JSON text a `compose_permissions` `dry_run` returns.
 * @property {true} dry_run
 * @property {"doer" | "reviewer"} mode - The primary mode composed.
 * @property {string[]} stacks - Detected and declared stacks.
 * @property {string[]} allow - The allow list a proactive compose would deliver.
 * @property {string[] | null} current_allow - A claude member's delivered allow list
 *   (`.claude/settings.local.json`), or null when the file is missing or not valid JSON,
 *   or the provider is not claude.
 */

/**
 * @typedef {Object} KbExportOptions
 * No scope key: the KB is the calling session's own. The removed repo_path, repo and
 * repo_remote_url are refused with E-SCOPE-KEY-REMOVED (client-side and by the server).
 * @property {"project" | "global"} [scope] - project (default): export the project KB to
 *   .fleet/kb-canonical.json. global: export the GLOBAL KB to .fleet/kb-canonical-global.json.
 * @property {string} [baseBranch] - The target base branch (the branch the entries merge
 *   into), written to provenance.branch. Omitted: the export folder HEAD branch.
 * @property {string} [baseCommit] - The base commit the entries were verified against,
 *   recorded as a Verified-Against trailer on the auto-commit (never in the file, so two
 *   branches that each add entries merge without a text conflict). Omitted: the export
 *   folder HEAD commit.
 */

/**
 * @typedef {Object} KbBibleCommitOptions
 * @property {string[]} ids - Ids of the entries confirmed this round. Ids that are not
 *   live CONFIRMED entries are skipped (reason not_confirmed_or_unknown); a CONFIRMED id
 *   whose cited files at the repo's HEAD commit no longer match its recorded basis (the
 *   same rule kb_export applies; uncommitted edits never change the verdict) is skipped
 *   with reason basis_mismatch, and a CONFIRMED id citing no source file is skipped with
 *   reason no_source_files. An id the bible file carries a withdrawn tombstone for is
 *   skipped with reason withdrawn_tombstone (tombstone kept) unless restore_ids undoes that
 *   branch-added tombstone in the same call. An id the file carries a demoted tombstone for
 *   is merged only when its local trust time is strictly after the tombstone's at (a real
 *   re-promotion); otherwise it is skipped with reason demoted_tombstone and the tombstone
 *   is kept. An id found in both entries and demotions loses its entry on every call
 *   (removed, reason tombstoned). Skips are reported in the result's skipped list.
 *   Independently of ids, bible entries the KB holds as superseded or invalidated are
 *   removed and reported in the result's removed list, and existing bible entries with
 *   no source_file_hashes gain the KB's stored basis for the same id when it passes the
 *   same rule (counted in the result's backfilled); an empty list with nothing to remove
 *   or backfill makes no commit.
 * @property {string} baseBranch - The target base branch, written to provenance.branch.
 * @property {string} baseCommit - The base commit the entries were verified against,
 *   recorded as a Verified-Against trailer on the local commit (never in the file).
 * @property {string[]} [demoted_ids] - Ids demoted this round (kb_demote). An id whose
 *   local row carries a demoted_at and is now below CONFIRMED is REMOVED from entries and
 *   recorded as an explicit tombstone {id, at, reason} in the bible's optional top-level
 *   demotions array; any other id is skipped with reason not_demoted_or_unknown. The
 *   tombstone is written only when the bible at baseCommit carries the id (entry or
 *   tombstone): an entry the branch added is removed with no tombstone, any other id is
 *   skipped with reason not_in_base_bible (also when baseCommit does not resolve or its
 *   bible is unreadable -- no new demoted tombstone is written then, and the result
 *   carries base_bible_error). An id the bible file carries a withdrawn tombstone for is
 *   skipped with reason withdrawn_tombstone and that tombstone is kept: a demoted
 *   tombstone never replaces a withdrawn one (the every-call demotion rule passes over
 *   it too), so a later ids re-promotion cannot clear the withdrawal. Existing
 *   tombstones are preserved, and re-committing a demoted-tombstoned id through ids (a
 *   re-promotion) restores its entry and clears its tombstone; a withdrawn tombstone is
 *   never cleared by ids (see ids).
 * @property {{id: string, note: string, evidence_files: string[]}[]} [withdrawals] - Bible
 *   entries withdrawn this round. note must be at least 20 characters after whitespace is
 *   collapsed (stored collapsed); evidence_files needs at least one repo-relative path (no
 *   absolute path, no ".." segment). An id the bible holds as an entry, or one the KB holds
 *   CONFIRMED, not superseded and not a user-directive, is removed from entries and
 *   recorded as a tombstone {id, at, reason: "withdrawn", note, evidence_files}; the local
 *   entry is NOT changed. Any other id (or one merged or demoted by the same call) is
 *   skipped with reason not_withdrawable. Admitted ids are reported in the result's
 *   withdrawn list.
 * @property {string[]} [restore_ids] - Ids whose tombstone this branch added and should be
 *   undone: removed only when the bible at baseCommit carries no tombstone for the id, and
 *   the base bible's entry for it (if any) is re-added byte-identical; anything else is a
 *   no-op. Restored ids are reported in the result's restored list.
 */

/**
 * Options shared by the code_* tools the client wraps (codeReindex, codeStatus).
 * @typedef {Object} CodeRepoFolderOptions
 * @property {string} [repo_folder] - Folder of the repository this call is about, absolute or
 *   relative to the folder the client opened. Needed when the session was opened in a folder
 *   that holds several repositories; all other paths in the call are relative to that
 *   repository. Must be inside a folder the client opened (E-REPO-FOLDER-INVALID otherwise);
 *   not for member sessions (E-REPO-FOLDER-UNSUPPORTED). The MCP connection must declare the
 *   roots capability and answer roots/list; this package's connect helpers do not, so on their
 *   connection it fails with E-REPO-FOLDER-UNSUPPORTED.
 */

/**
 * @typedef {Object} KbCapabilitiesOptions
 *   The removed scope keys (repo_path, repo, repo_remote_url) are refused
 *   client-side with E-SCOPE-KEY-REMOVED.
 * @property {string} [repo_folder] - Folder of the repository this call is about, absolute or
 *   relative to the folder the client opened. Needed when the session was opened in a folder
 *   that holds several repositories; all other paths in the call are relative to that
 *   repository. Must be inside a folder the client opened (E-REPO-FOLDER-INVALID otherwise);
 *   not for member sessions (E-REPO-FOLDER-UNSUPPORTED).
 */

/**
 * @typedef {Object} KbCapabilitiesResult
 * @property {string} contract - Contract version the KB serves, e.g. "v1".
 * @property {string[]} routes - Route names the KB serves. Over an http KB this is the
 *   server's own GET /api/kb/capabilities body passed through as sent (unknown route
 *   names and extra fields kept; a query_filters that is not an array of strings, or a
 *   semantic that is not a boolean, is dropped); a server without the route yields the default set
 *   (capture, query, promote, context, prime, invalidate, feedback, list -- no demote
 *   or withdraw). Over a local SQLite KB it is the set the sample kb-server answers.
 * @property {boolean} branch_aware - Whether the KB is branch aware.
 * @property {string[]} [query_filters] - Optional kb_query filters the KB honours
 *   (files, symbols); absent when the server does not list any.
 * @property {boolean} [semantic] - True when the KB ranks kb_query with semantic
 *   (embedding) recall as well as keywords; a local SQLite KB answers true while embedding is
 *   on in the fleet server and false when it is off (APRA_FLEET_KB_EMBED=off or
 *   embedding.model none), as the sample kb-server does. Absent (read
 *   it as false) when a server does not report it: such a server answers kb_query
 *   keyword-only and the call never fails because of it.
 * @property {{version: string, bible_rules: number}} [fleet_build] - The answering
 *   fleet server's own build (not the KB server's): its version string and the
 *   integer revision of the bible format / kb_bible_commit rules it implements.
 *   Added on both providers by servers that report it; a caller about to run
 *   kb_bible_commit refuses a missing or lower bible_rules than it requires.
 */

/**
 * @typedef {Object} KbPromoteOptions
 * @property {string} id - ID of the KB entry to promote.
 * @property {string} [reason] - The evidence checked for this promotion; appended to the
 *   entry content as the audit trail (the server refuses a promotion without a non-trivial
 *   reason). Promoting an already-CONFIRMED entry is an explicit re-verification: a basis
 *   that drifted from HEAD is re-stamped at HEAD and reported as rebased.
 */

/**
 * @typedef {Object} KbPromoteResult
 * @property {string} id - The promoted entry.
 * @property {string} previous_confidence - Tier before the call.
 * @property {string} new_confidence - Tier after the call (unchanged for an already-CONFIRMED entry).
 * @property {boolean} [basis_stamped] - True when the source-file basis was (re)written from
 *   the cited files at the repo HEAD commit; false outside a git work tree, when no cited file
 *   could be stamped, or for a CONFIRMED entry whose basis already matched HEAD.
 * @property {boolean} [rebased] - Only for an already-CONFIRMED entry: true when its drifted
 *   basis was re-stamped at HEAD, false when it already matched.
 * @property {string[]} [previous_basis_files_changed] - Stamped files whose stored basis was
 *   missing or differed from HEAD before the call.
 * @property {{path: string, reason: string}[]} [unstamped_files] - Cited files NOT stamped,
 *   keeping their previous basis hash: reason absent_at_head (no blob at HEAD) or
 *   uncommitted_edit (the work tree differs from HEAD).
 * @property {string} [basis_stamp_unsupported] - Remote (http) KB only: an
 *   E-KB-HTTP-UNSUPPORTED message when the KB server's reply carries no basis_stamped.
 * @property {boolean} [deferred] - Remote (http) KB only: true when the KB server accepted
 *   the promote but deferred the tier change (previous_confidence equals new_confidence).
 * @property {string} [deferred_reason] - Remote (http) KB only: why the server deferred it.
 */

/**
 * @typedef {Object} KbDemoteOptions
 * @property {string} id - ID of the KB entry to demote.
 * @property {string} reason - Why trust is being withdrawn -- at least 20 characters
 *   after newlines are collapsed to spaces and the result trimmed. Appended to the
 *   entry content as the audit trail; a reason made only of whitespace or newlines
 *   is refused.
 * @property {string[]} evidence_files - At least one repo-relative file backing the
 *   demotion; an absent or empty list is refused by input validation before the
 *   tool runs. A path that is ABSOLUTE or contains a ".." segment is refused with
 *   E-DEMOTE-EVIDENCE-UNRESOLVED and nothing is written. Over a local SQLite KB each
 *   must also resolve to a real file (not a directory) inside the calling session's
 *   repo; over a remote (http) KB the KB server validates the rest of the evidence.
 */

/**
 * kb_query options. At least one of query, files, symbols, tag or
 * flagged_only is required (E-QUERY-NO-SELECTOR otherwise).
 * @typedef {Object} KbQueryOptions
 * @property {string} [query] - Free-text keyword search.
 * @property {('context-cache'|'learning'|'knowledge'|'runbook')} [type] - Only entries of this content type.
 * @property {string} [tag] - Only entries carrying this exact tag; may be used alone to list them.
 * @property {number} [limit] - Max L1 results. Default 20 full rows plus the content of the
 *   top 5 in l2_expanded; a member session that omits it gets at most 6 summary rows and an
 *   empty l2_expanded (unless own_scope is set).
 * @property {boolean} [include_stale] - Include stale and superseded entries (default false).
 * @property {string[]} [files] - Look up by file: only entries whose source_files cite one of
 *   these repo-relative paths, or a file under one of them when the path is a directory
 *   ("src/services" matches "src/services/a.ts", not "src/services-old/a.ts"). A hard filter,
 *   not a ranking signal; may be used without query. Over a remote (http) KB it is sent only
 *   when the server lists "files" in query_filters of GET /api/kb/capabilities, otherwise the
 *   call fails with E-KB-HTTP-UNSUPPORTED and nothing is read.
 * @property {string[]} [symbols] - Only entries whose symbols name one of these (exact match).
 *   A hard filter like files; with both, an entry matching either is kept. Same http rule
 *   ("symbols" in query_filters).
 * @property {boolean} [flagged_only] - List the contradiction-flagged entries instead
 *   (result {flagged_entries, total, note}); files, symbols and the trust filters are ignored.
 * @property {boolean} [expand_related] - Also return related_claims (refines /
 *   contradiction_of neighbours of the top hits).
 * @property {Array<'CONFIRMED'|'INFERRED'|'UNVERIFIED'>} [confidence] - Tier allow-list.
 *   Default ["CONFIRMED"] with exclude_disputed true.
 * @property {boolean} [exclude_disputed] - Drop both halves of an unresolved contradiction.
 * @property {boolean} [own_scope] - Member session only: read the member's own captures
 *   (every requested tier) from the per-repo KB instead of the checkout bible.
 * @property {string} [repo_folder] - Folder of the repository this call is about, absolute or
 *   relative to the folder the client opened. Needed when the session was opened in a folder
 *   that holds several repositories; all other paths in the call are relative to that
 *   repository. Must be inside a folder the client opened (E-REPO-FOLDER-INVALID otherwise);
 *   not for member sessions (E-REPO-FOLDER-UNSUPPORTED).
 */

/**
 * One entry of the bible file (.fleet/kb-canonical.json) kb_export and
 * kb_bible_commit write and kb_import reads -- bible format v3, described by
 * memory-contract/v1/bible/kb-canonical.schema.json. The file itself is
 * {version: 3, provenance: {branch}, entries: KbBibleEntry[], demotions?}; a bible
 * written before the merge-friendly layout also carries provenance.commit and
 * provenance.entry_count, which readers ignore (the count is entries.length).
 * Readers also accept v2 (same envelope, no hashes) and v1 (a bare entry array).
 * @typedef {Object} KbBibleEntry
 * @property {string} id - Entry id (unique within the bible; writers refuse a duplicate id).
 * @property {string} type - Content type (knowledge, learning, runbook, context-cache, user-directive).
 * @property {string} title - Entry title.
 * @property {string} summary - Entry summary.
 * @property {string[]} symbols - Symbols the entry is about.
 * @property {string[]} source_files - Repo-relative files the entry cites.
 * @property {string} confidence - CONFIRMED, INFERRED or UNVERIFIED.
 * @property {string} updated_at - Promotion (or creation) timestamp.
 * @property {Object<string, string>} [source_file_hashes] - v3: the per-file hash basis
 *   (repo-relative path -> hash) the entry was admitted against, copied from the
 *   exporting KB's stored basis. kb_import stores it as the entry's basis exactly
 *   (never re-hashing local files); an entry without it gets a local
 *   freshness-only basis (it can go stale) that is never exported, so it is not
 *   re-published until recaptured.
 *   Because kb_import keeps an entry's bible confidence and carried basis, an
 *   import from an explicit `path` is equivalent to kb_promote: a member session
 *   without the kb_maintainer grant is refused one (E-KB-MAINTAINER-REQUIRED,
 *   nothing imported) unless the path is its own .fleet/kb-canonical.json. Even
 *   then (and without path) such a session imports its own bible only as
 *   committed at HEAD, never the work-tree file; the result adds
 *   bible_source "HEAD" and worktree_ignored, and with no committed copy the
 *   import fails with E-KB-MAINTAINER-REQUIRED. A committed copy is trusted
 *   only when the maintainer side recorded its git blob id in the hub-side KB
 *   (kb_bible_commit, or kb_import from the kb_maintainer or a FULL session,
 *   records every bible it writes or imports); a bible committed only in the
 *   member's own checkout fails with E-KB-MAINTAINER-REQUIRED (the message
 *   names the unrecorded blob id) and nothing is imported. The blob's bytes
 *   are hashed in-process and must equal the trusted id (a replace ref or
 *   overwritten object in the member's .git is refused).
 *   kb_import also takes an optional `ref` (a plain git ref name, e.g.
 *   "refs/remotes/origin/main"): the bible is then read as committed at that
 *   ref (hash-verified) instead of from disk, in any session; the result's
 *   bible_source is the ref, a ref without the bible fails with
 *   E-BIBLE-NOT-FOUND, and a kb_maintainer or FULL session records that
 *   verified blob as trusted. The engine's sprint-start priming seeds trust
 *   this way from the base branch, never from the maintainer's work tree.
 *   kb_import also takes an optional `base_branch` (a plain branch name): the
 *   base branch the bible is expected to belong to, which gates its withdrawn
 *   tombstones (see KbImportWithdrawals).
 */

/**
 * The result of kb_bible_commit (parse the text content with parseToolJson).
 * @typedef {Object} KbBibleCommitResult
 * @property {string} path - The bible file written (or that would have been).
 * @property {string[]} merged - Ids merged from `ids`.
 * @property {string[]} demoted - Ids removed from entries as demoted; tombstoned "demoted" when
 *   the bible at baseCommit carries the id (an entry the branch added gets no tombstone).
 * @property {string[]} withdrawn - Ids admitted from `withdrawals`: removed from entries and
 *   tombstoned "withdrawn"; the local entry is not changed.
 * @property {string[]} restored - Ids from `restore_ids` whose branch-added tombstone was removed.
 * @property {{id: string, reason: string, changed_files?: {path: string, reason: string}[]}[]} skipped - Ids not merged, demoted or withdrawn, with
 *   reason not_confirmed_or_unknown, no_source_files, basis_mismatch, not_demoted_or_unknown,
 *   not_withdrawable, withdrawn_tombstone (an `ids` id the bible file carries a withdrawn
 *   tombstone for, not restored by the same call, or a demoted_ids id with a withdrawn
 *   tombstone in the file -- a demoted tombstone never replaces a withdrawn one; the
 *   tombstone is kept) or not_in_base_bible (a demoted_ids id the bible at baseCommit does
 *   not carry), or demoted_tombstone (an `ids` id the file carries a demoted tombstone for whose
 *   trust time is not after the tombstone; the tombstone is kept). A basis_mismatch item
 *   carries changed_files: each cited or basis file behind it with reason changed (differs
 *   at HEAD), absent (no blob at HEAD) or no_basis (no stored hash); re-verify the entry with
 *   kbPromote to re-stamp its basis at HEAD.
 * @property {{id: string, reason: string}[]} removed - Entries removed because the KB holds them
 *   superseded or invalidated, or (reason tombstoned) because the file also carries a
 *   tombstone for the id (the tombstone wins).
 * @property {number} entry_count - Entries in the resulting bible (a tombstone is not an entry).
 * @property {number} backfilled - Legacy entries that gained source_file_hashes.
 * @property {boolean} committed - True only when a local commit of the bible path was made.
 * @property {true} [bible_skipped] - Present under an http KB provider (no entry merge).
 * @property {string} [reason] - With bible_skipped: why.
 * @property {string} [base_bible_error] - Why the bible at baseCommit could not be read
 *   (baseCommit does not resolve, or its bible does not parse), when a rule needed it (a
 *   demotion gate or a restore). Absent when the base was read fine or never needed. The
 *   call still fails closed: no new demoted tombstone, no drop, no restore.
 */

/**
 * What a bible's "withdrawn" tombstones did on kb_import (KbImportResult.withdrawals).
 * They take effect only for the merged base bible: read with `ref` equal to
 * refs/remotes/<remote>/<base> (<remote> any remote configured in the clone, such as
 * origin) where <base> is the kb_import `base_branch` (without it, the branch
 * refs/remotes/<remote>/HEAD names) AND the bible's provenance.branch is that same
 * <base> (provenance.branch alone is never trusted).
 * @typedef {Object} KbImportWithdrawals
 * @property {number} sent - Tombstones applied locally (SQLite) or sent in one
 *   POST /api/kb/withdraw (http); 0 when deferred or unsupported.
 * @property {string[]} withdrawn - Rows lowered CONFIRMED -> INFERRED.
 * @property {string[]} repromoted - Rows promoted after the tombstone; left CONFIRMED.
 * @property {string[]} already - Rows already below CONFIRMED (a repeat import).
 * @property {string[]} not_found - No such row (none is created).
 * @property {string[]} unsupported - Not applied: the KB server does not serve the withdraw route.
 * @property {string[]} deferred - Not applied: the bible was not read from the merged base bible.
 * @property {string} [warning] - With unsupported: the E-KB-HTTP-UNSUPPORTED message naming the route.
 *   With deferred: why, when the ref read belongs to no configured remote (naming the
 *   expected ref) or the base branch could not be established.
 */

/**
 * The result of kb_import (parse the text content with parseToolJson).
 * @typedef {Object} KbImportResult
 * @property {number} imported - Entries added.
 * @property {number} skipped - Entries skipped (malformed, id already present, or duplicate).
 * @property {number} linked - Entries linked to a same-topic predecessor (both stay live).
 * @property {number} flagged - Entries flagged as a contradiction.
 * @property {number} rejected - Entries refused by the capture basis check.
 * @property {number} demoted - Local rows lowered by a "demoted" tombstone.
 * @property {{checked: number, staled: number, unstaled: number}} sweep - The post-import freshness sweep.
 * @property {string} [bible_source] - The git ref the bible was read at, when read from git.
 * @property {boolean} [worktree_ignored] - With bible_source: the work-tree copy differed.
 * @property {true} [bible_skipped] - Present under an http KB provider (no entry imported).
 * @property {string} [reason] - With bible_skipped: why.
 * @property {KbImportWithdrawals} withdrawals - What the bible's "withdrawn" tombstones did.
 */

/**
 * @typedef {Object} SetupSshKeyOptions
 * @property {string} [member_id] - UUID of the member
 * @property {string} [member_name] - Friendly name of the member
 */

/**
 * @typedef {Object} SendEmailOptions
 * @property {"sendgrid" | "smtp"} [provider] - Email provider to use (default "sendgrid").
 *   Secrets are resolved server-side from the credential store ("sendgrid_api_key" / "smtp_password").
 * @property {string} from - Sender email address (required)
 * @property {string} [host] - SMTP server hostname (required for smtp provider)
 * @property {number} [port] - SMTP server port (default 587, or 465 when secure is true)
 * @property {string} [user] - SMTP username (required for smtp provider)
 * @property {boolean} [secure] - Use implicit TLS, e.g. port 465 (default false).
 *   When false, STARTTLS is required; plaintext AUTH is refused.
 * @property {string | string[]} to - Recipient email address, or list of addresses
 * @property {string} subject - Email subject line
 * @property {string} body - Plain-text email body
 * @property {string} [html] - Optional HTML email body
 * @property {string[]} [cc] - CC recipient addresses
 * @property {string[]} [bcc] - BCC recipient addresses
 * @property {{ filename: string, content: string, contentType?: string }[]} [attachments] - Optional file attachments (base64-encoded content)
 */


// Grace margin added on top of the payload's own timeout hint (timeout_s /
// max_total_s) so the client doesn't race the server's own deadline -- the
// server should have a chance to reply with its own timeout/error first.
//
// This single-budget (max_total_s * 1) + grace shape relies on the server
// (src/tools/execute-prompt.ts, apra-fleet-y8q.1) sharing ONE max_total_s
// deadline budget across an original dispatch attempt AND any single retry it
// runs on its own (e.g. the fresh-session retry after an SSH inactivity
// exception) -- a retry's own maxTotalMs/timeoutMs is capped to whatever
// remains of max_total_s since the dispatch started, and skipped entirely
// once that budget is exhausted. Without that server-side sharing, a retry
// could burn a second full max_total_s budget and the client's hard timeout
// here would fire before the server's own clean retry-and-report path ever
// gets a chance, surfacing a raw client transport timeout instead of the
// server's typed error. Do not widen this to max_total_s * 2 unless that
// server-side sharing invariant is removed.
const TIMEOUT_GRACE_MS = 30 * 1000;

/**
 * Maximum `max_turns` the execute_prompt tool accepts. Mirrors the upper bound
 * of the `max_turns` field in the server's execute_prompt input schema; a root
 * test pins the two together. Callers that compute a turn budget (for example
 * by doubling a base on resume) MUST clamp to this value before dispatch,
 * otherwise the server rejects the call at schema validation.
 */
export const EXECUTE_PROMPT_MAX_TURNS = 500;

/**
 * Derives a client-side McpClient.request() timeout (ms) from a payload's
 * own timeout hints. Intentionally prefers max_total_s (a hard ceiling) over
 * timeout_s (the stall-detector inactivity baseline) when both are present.
 * This reflects the post-apra-fleet-25yl.2 contract: max_total_s is the
 * primary exec deadline for Claude/AGY, while timeout_s drives only the stall
 * detector's per-dispatch baseline (other providers have different exec-timer
 * mappings per their own adapters). The client's own deadline thus uses the
 * appropriate upper bound for the dispatch. Adds a grace margin to account
 * for server-side retry overhead.
 * Returns undefined when neither hint is present, letting McpClient fall
 * back to its own conservative default (never infinite).
 *
 * See the TIMEOUT_GRACE_MS comment above: this budget is only sufficient
 * because the server shares a single max_total_s deadline across an attempt
 * and its own internal retry, rather than granting each a fresh full budget.
 *
 * @param {{ max_total_s?: number, timeout_s?: number }} payload
 * @returns {number | undefined}
 */
export function deriveTimeoutMs(payload = {}) {
    const hintSeconds = payload.max_total_s ?? payload.timeout_s;
    if (typeof hintSeconds !== 'number' || !Number.isFinite(hintSeconds) || hintSeconds <= 0) {
        return undefined;
    }
    return hintSeconds * 1000 + TIMEOUT_GRACE_MS;
}

/**
 * Extract the JSON payload from a raw MCP tool-call result.
 *
 * Every ApraFleet wrapper returns the raw callTool() result --
 * `{ content: [{ type: 'text', text }, ...] }` -- NOT a JSON string, so
 * `JSON.parse(result)` on it throws. Tool results can also carry
 * display-only items (e.g. an `<apra-fleet-display>` onboarding block)
 * AHEAD of the payload, so content[0] is not reliable either. This helper
 * returns the first content item that parses as JSON.
 *
 * @param {{ content?: { text?: string }[] }} result - raw callTool() result
 * @returns {any} the parsed JSON payload
 * @throws {Error} when no content item contains valid JSON
 */
export function parseToolJson(result) {
    for (const item of result?.content ?? []) {
        try { return JSON.parse(item.text); } catch { /* not the payload */ }
    }
    throw new Error('No JSON payload in tool result');
}

const isStringArray = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string');

/**
 * The pre-redesign kb_* scope keys. Every kb_* tool acts on the calling
 * session's own KB, so the server refuses a call carrying any of these with
 * E-SCOPE-KEY-REMOVED (src/services/knowledge/kb-removed-scope-keys.ts). The
 * kb_* wrappers below refuse them client-side with the same code, so a stale
 * caller fails fast and identically whichever side catches it.
 */
export const KB_REMOVED_SCOPE_KEYS = Object.freeze(['repo_path', 'repo', 'repo_remote_url']);

/**
 * Throw E-SCOPE-KEY-REMOVED when `options` carries a removed kb_* scope key
 * (any value other than undefined).
 * @param {string} tool - the kb_* tool name, for the message
 * @param {Record<string, unknown>} [options]
 */
export function assertNoRemovedKbScopeKeys(tool, options) {
    if (!options || typeof options !== 'object') return;
    const present = KB_REMOVED_SCOPE_KEYS.filter((k) => options[k] !== undefined);
    if (present.length === 0) return;
    const err = new Error(
        `E-SCOPE-KEY-REMOVED: ${tool} no longer accepts ${present.map((k) => `'${k}'`).join(', ')} ` +
        '(removed in the KB redesign); the call was not sent. Remediation: drop it -- every kb_* call acts on the ' +
        "calling session's own KB (a member session's registered work folder; a FULL session's first MCP client root inside a git repository with an origin remote, or the fleet server working folder when the client offers no roots). " +
        'To act on another repository, a session that is not a member session can pass repo_folder on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback or kb_capabilities.',
    );
    err.code = 'E-SCOPE-KEY-REMOVED';
    throw err;
}

/**
 * Typed read of an execute_prompt permission denial. Accepts the raw executePrompt()
 * result or its `structuredContent`; returns the {@link PermissionDenied} block when
 * `reason === 'permission_denied'` and the block is well-formed, else null.
 *
 * @param {{structuredContent?: ExecutePromptStructured} | ExecutePromptStructured | null | undefined} result
 * @returns {PermissionDenied | null}
 */
export function permissionDenialOf(result) {
    const sc = result && typeof result === 'object' && 'structuredContent' in result ? result.structuredContent : result;
    if (!sc || sc.reason !== 'permission_denied') return null;
    const d = sc.permissionDenied;
    if (!d || typeof d !== 'object') return null;
    if (!isStringArray(d.actions) || !isStringArray(d.suggestedGrants) || typeof d.hint !== 'string') return null;
    if (!Array.isArray(d.denials) || !d.denials.every((x) => x && typeof x.action === 'string' && (x.target === undefined || typeof x.target === 'string'))) return null;
    return {
        actions: [...d.actions],
        denials: d.denials.map((x) => ({
            action: x.action,
            ...(x.target === undefined ? {} : { target: x.target }),
            ...(isStringArray(x.suggestedGrants) ? { suggestedGrants: [...x.suggestedGrants] } : {}),
        })),
        suggestedGrants: [...d.suggestedGrants],
        hint: d.hint,
        signals: isStringArray(d.signals) ? [...d.signals] : [],
        ...(typeof d.permissionMode === 'string' ? { permissionMode: d.permissionMode } : {}),
        ...(typeof d.healable === 'boolean' ? { healable: d.healable } : {}),
        ...(d.cause === 'policy_deny' ? { cause: 'policy_deny' } : {}),
    };
}

/**
 * Anchored text shapes of a fleet tool failure that reached the caller WITHOUT
 * a structured error flag (an older server, or a plain-string tool result).
 * Each pattern matches only at the START of the result text, so a genuine
 * LLM reply that merely mentions "connection refused" mid-body never matches
 * (a successful execute_prompt reply is display-wrapped or carried in
 * structuredContent.response, never bare).
 */
const FLEET_TOOL_FAILURE_TEXT_RES = Object.freeze([
    /^\s*(?:\[FAIL\]\s*)?Failed to execute (?:command|prompt) on "/,
    /^\s*\(SSH\)\s/,
    /^\s*(?:Error:\s*)?(?:connect\s+)?(?:ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE)\b/,
    /^\s*(?:Error:\s*)?(?:Timed out while waiting for handshake|Connection lost before handshake|All configured authentication methods failed|Not connected)\b/,
]);

/**
 * Typed read of a fleet TOOL/TRANSPORT failure on a raw callTool() result --
 * as opposed to a successful tool call whose payload is the member's (or the
 * LLM's) answer. Returns null for a successful result.
 *
 * Signals, strongest first:
 *   - 'isError': the MCP-level `result.isError === true` flag. This is what the
 *     MCP server returns when a tool handler THROWS (e.g. an SSH channel that
 *     could not be opened): `{ content: [{ text: err.message }], isError: true }`
 *     with no structuredContent, so the text is the bare transport error.
 *   - 'text': fallback for a result carrying no structured flag and no
 *     `structuredContent.response`, whose text starts with a recognisable
 *     fleet failure shape (FLEET_TOOL_FAILURE_TEXT_RES).
 *
 * A result whose `structuredContent.isError` is set is NOT reported here:
 * that is the tool's own classified failure (it carries a `reason`), which
 * callers already read directly.
 *
 * @param {{ isError?: boolean, content?: { text?: string }[], structuredContent?: Record<string, any> } | null | undefined} result
 * @returns {{ source: 'isError' | 'text', text: string } | null}
 */
export function fleetToolFailureOf(result) {
    if (!result || typeof result !== 'object') return null;
    const sc = result.structuredContent;
    if (sc && sc.isError) return null;
    const text = Array.isArray(result.content)
        ? result.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n')
        : '';
    if (result.isError === true) return { source: 'isError', text };
    if (sc && typeof sc.response === 'string') return null;
    if (FLEET_TOOL_FAILURE_TEXT_RES.some((re) => re.test(text))) return { source: 'text', text };
    return null;
}

// Older servers (before execute_command carried isError on its failure
// paths) returned a bare text with no structuredContent for a command that
// never ran. These are that text's two shapes.
const UNFLAGGED_COMMAND_FAILURE_RE = /^Failed to (execute command|launch task) on "/;

/**
 * Typed read of an execute_command failure that never produced an exit code.
 * Accepts the raw executeCommand() result. Returns `{ reason, message }` when the
 * result is an isError failure (structuredContent.isError, or the MCP-level
 * isError flag), or when an older server sent the bare "Failed to execute
 * command on ..." / "Failed to launch task on ..." text with no
 * structuredContent. Returns null for a command that ran (any exit code --
 * callers check a non-zero exitCode separately).
 *
 * @param {{content?: {text?: string}[], structuredContent?: ExecuteCommandStructured, isError?: boolean} | null | undefined} result
 * @returns {ExecuteCommandFailure | null}
 */
export function commandFailureOf(result) {
    if (!result || typeof result !== 'object') return null;
    const text = Array.isArray(result.content) && result.content.length > 0 && typeof result.content[0]?.text === 'string'
        ? result.content[0].text
        : '';
    const sc = result.structuredContent;
    if (sc && typeof sc === 'object' && sc.isError) {
        const reason = typeof sc.reason === 'string' && sc.reason ? sc.reason : 'unknown';
        const detail = typeof sc.stderr === 'string' ? sc.stderr : '';
        const failure = { reason, message: text || detail || `execute_command failed (${reason})` };
        return typeof sc.code === 'string' && sc.code ? { ...failure, code: sc.code } : failure;
    }
    if (result.isError) {
        return { reason: 'unknown', message: text || 'execute_command failed' };
    }
    if (!sc && UNFLAGGED_COMMAND_FAILURE_RE.test(text)) {
        return { reason: 'unflagged_failure', message: text };
    }
    return null;
}

export class ApraFleet {
    /**
     * @param {{ callTool: (name: string, args: Record<string, any>, opts?: { timeoutMs?: number, signal?: AbortSignal }) => Promise<any> }} mcpClient
     */
    constructor(mcpClient) {
        this.mcpClient = mcpClient;
    }

    /**
     * Run an AI prompt on a member. A claude member's session gets the
     * member-scoped `apra-fleet` server per session (`--mcp-config`); see
     * docs/api-reference.md.
     * @param {ExecutePromptOptions} options
     * @returns {Promise<{content?: {type: string, text: string}[], structuredContent?: ExecutePromptStructured}>}
     *   the raw callTool() result -- see the {@link ExecutePromptStructured} typedef above
     *   for the structuredContent shape (reason, usageLimit, sessionId, usage, ...).
     */
    async executePrompt(options) {
        const { timeoutMs, signal, ...payload } = options;
        return this.mcpClient.callTool('execute_prompt', payload, {
            timeoutMs: timeoutMs ?? deriveTimeoutMs(payload),
            signal
        });
    }

    /**
     * Run a shell command on a member.
     * @param {ExecuteCommandOptions} options
     * @returns {Promise<{content?: {type: string, text: string}[], structuredContent?: ExecuteCommandStructured}>}
     *   the raw callTool() result. A command that never produced an exit code carries
     *   `structuredContent.isError` and `reason` -- read it with {@link commandFailureOf}.
     */
    async executeCommand(options) {
        const { timeoutMs, signal, ...payload } = options;
        return this.mcpClient.callTool('execute_command', payload, {
            timeoutMs: timeoutMs ?? deriveTimeoutMs(payload),
            signal
        });
    }

    /**
     * End the LLM prompt running on a member; with sprint_id, only a prompt of that sprint.
     * @param {StopPromptOptions & { timeoutMs?: number, signal?: AbortSignal }} options
     * @returns {Promise<{ content: Array<{type: string, text: string}>, structuredContent?: StopPromptStructured }>}
     */
    async stopPrompt(options) {
        const { timeoutMs, signal, ...payload } = options;
        return this.mcpClient.callTool('stop_prompt', payload, { timeoutMs, signal });
    }

    /**
     * List all fleet members and their current status. Each member's llm_auth is "N/A" (local and
     * relay members), "offline", or the credential label member_detail reports as llm_cli.auth
     * ("none", or "+"-joined "api-key" / "oauth-token" / "oauth-login"). With format "json" each
     * member also carries modelTiers: its model_tiers as declared (the tiers it serves), or null
     * (every tier).
     * @param {ListMembersOptions} [options]
     */
    async listMembers(options = {}) {
        return this.mcpClient.callTool('list_members', options);
    }

    /**
     * Get status of all fleet members. With format "json" the result's
     * kbHealth.credential is a {@link FleetStatusKbCredential} when the KB
     * config selects the http provider, kbHealth.toolProfileWarning is a
     * string when the configured KB tool profile is invalid,
     * kbHealth.embedding is a {@link FleetStatusKbEmbedding}: the local KB
     * semantic-search model state, and liveSecrets is an array of
     * {@link FleetStatusLiveSecret} when any live secret is registered.
     * @param {FleetStatusOptions} [options]
     */
    async fleetStatus(options = {}) {
        return this.mcpClient.callTool('fleet_status', options);
    }

    /**
     * Cheap read-only fleet view for status displays (the Claude Code
     * fleet-status mod polls it). The result text is the JSON of a
     * {@link FleetSnapshot}: every member's last-known status from local
     * state only -- no SSH probes, no writes. Use fleetStatus for a live check.
     */
    async fleetSnapshot() {
        return this.mcpClient.callTool('fleet_snapshot', {});
    }

    /**
     * Get detailed status for one member: connectivity, session, work folder, provider, registered shell (Windows).
     * @param {{ member_id?: string, member_name?: string, format?: 'compact'|'json', refresh?: boolean }} options
     * @returns {Promise<string|MemberDetailResult>} A compact text summary when format is
     *   "compact" (default), or the structured MemberDetailResult object when format is "json".
     */
    async memberDetail(options) {
        return this.mcpClient.callTool('member_detail', options);
    }

    /**
     * Get a member's cheap/standard/premium tier resolved to a concrete
     * model and its real per-1M-token price (apra-fleet-dv5.5/dv5.6).
     * The tool result text is the JSON of a {@link MemberModelPricingResult}.
     * @param {{ member_id?: string, member_name?: string }} options
     */
    async getMemberModelPricing(options) {
        return this.mcpClient.callTool('get_member_model_pricing', options);
    }

    /**
     * Transfer local files to a member. A failed, partial or refused transfer has isError true
     * with a {@link TransferFailureStructuredContent}.
     * @param {SendFilesOptions} options
     */
    async sendFiles(options) {
        return this.mcpClient.callTool('send_files', options);
    }

    /**
     * Download files from a member to a local directory. A failed, partial or refused transfer
     * has isError true with a {@link TransferFailureStructuredContent}.
     * @param {ReceiveFilesOptions} options
     */
    async receiveFiles(options) {
        return this.mcpClient.callTool('receive_files', options);
    }

    /**
     * Add a machine to the fleet. A `{{secret.NAME}}` password naming a live
     * secret is accepted when it is the whole value: only its name is stored and a
     * token is minted at each SSH connect (a failed mint refuses the registration with
     * `E-LIVE-SECRET`; text around the placeholder is refused). One the secret's policy
     * refuses is an MCP error (isError).
     * A password (or {{secret.NAME}} naming a secret that is not stored) that is
     * missing fails at once with the store-it instruction (`apra-fleet secret
     * --set NAME`); nothing is registered.
     * @param {RegisterMemberOptions} options
     */
    async registerMember(options) {
        return this.mcpClient.callTool('register_member', options);
    }

    /**
     * Change a member's settings. Changing `llm_provider` or `work_folder`
     * removes the composed permission/MCP config written for the old
     * provider/folder and re-composes for the member as updated (see
     * docs/api-reference.md).
     * The MCP result has `isError: true` (and the reason in its text and
     * structuredContent) when a requested `fleet_install` did not happen, or
     * when a `{{secret.NAME}}` password is refused by the secret's policy
     * (structuredContent.error 'secret_variable_denied'), is a live secret with text
     * around it, or its live helper fails (structuredContent.error 'E-LIVE-SECRET').
     * A live secret as the whole password is stored by name and minted at each connect.
     * @param {UpdateMemberOptions} options
     */
    async updateMember(options) {
        return this.mcpClient.callTool('update_member', options);
    }

    /**
     * Remove a member from the fleet. Member-side composed config (the
     * per-folder `apra-fleet` MCP entry, permission keys) is removed first;
     * what could not be removed is reported as a warning. The member-side registration on the
     * member's own apra-fleet install is removed only when that install carries the
     * member-install marker; otherwise (unmarked, or the marker probe failed) it is
     * skipped and the output says so and why.
     * @param {RemoveMemberOptions} options
     */
    async removeMember(options) {
        return this.mcpClient.callTool('remove_member', options);
    }

    /**
     * Reserve, release or force-release exclusive ownership of a member for a
     * sprint (src/tools/member-reservation.ts).
     *
     * The MCP result carries BOTH halves: `content[0].text` is the unchanged
     * human-readable summary, and `structuredContent` is a
     * MemberReservationStructured. Programmatic callers must branch on
     * `structuredContent.outcome` -- string-matching the prose is exactly what
     * apra-fleet-3swo.7.1 removed the need for.
     *
     * @param {MemberReservationOptions} options
     * @returns {Promise<{ content: Array<{type: string, text: string}>,
     *   structuredContent: MemberReservationStructured }>}
     */
    async memberReservation(options) {
        return this.mcpClient.callTool('member_reservation', options);
    }

    /**
     * Provision LLM auth (OAuth session copy or API key) onto a member.
     *
     * The MCP result carries both halves: `content[0].text` is the
     * human-readable summary (ASCII markers -- [OK]/[WARN]/[FAIL]/[SKIP], no
     * emoji) and `structuredContent` is a ProvisionAuthStructured. Branch on
     * `structuredContent.ok` / `.reason`, never on the summary text.
     *
     * @param {ProvisionLlmAuthOptions} options
     * @returns {Promise<{ content: Array<{type: string, text: string}>,
     *   structuredContent: ProvisionAuthStructured }>}
     */
    async provisionLlmAuth(options) {
        return this.mcpClient.callTool('provision_llm_auth', options);
    }

    /**
     * Provision VCS (git host) auth -- GitHub App token / PAT, Bitbucket API
     * token, or Azure DevOps PAT -- onto a member.
     *
     * A `{{secret.NAME}}` token (`token`, `api_token`, `pat`) may name a live secret
     * when it is the whole value of the field: the token is minted, deployed, and the
     * fleet server writes a new one to the member before it expires (at the start of
     * each dispatch, and from a timer while one runs). The token is never returned
     * or logged; `structuredContent.expiresAt` is the token's expiry. A failed helper
     * returns reason "live_secret_failed".
     *
     * Same two-halves result shape as provisionLlmAuth: read
     * `structuredContent.ok`/`.reason` for the outcome and
     * `structuredContent.expiresAt` for the token expiry, instead of parsing
     * an "expiresAt:" line out of the prose.
     *
     * @param {ProvisionVcsAuthOptions} options
     * @returns {Promise<{ content: Array<{type: string, text: string}>,
     *   structuredContent: ProvisionVcsAuthStructured }>}
     */
    async provisionVcsAuth(options) {
        return this.mcpClient.callTool('provision_vcs_auth', options);
    }

    /**
     * Give a member the KB token from a secret on the orchestrator (provision_kb_auth).
     * A remote member gets it as a static secret with its expiry, its KB pointed at it
     * and one KB call to check it; a local member gets nothing pushed and the shared KB
     * config checked. Branch on `structuredContent.ok` and `.verification`; a refusal is
     * an error result whose `structuredContent.reason` names it.
     *
     * @param {ProvisionKbAuthOptions} options
     * @returns {Promise<{ content: Array<{type: string, text: string}>,
     *   structuredContent: ProvisionKbAuthStructured }>}
     */
    async provisionKbAuth(options) {
        return this.mcpClient.callTool('provision_kb_auth', options);
    }

    /**
     * Run a credential-requiring git/VCS command on a member WITHOUT the
     * caller ever learning the credential (src/tools/vcs-credential-exec.ts).
     *
     * This is the server-side replacement for reading a token back out of the
     * deployed git-credential-helper: the server reads the credential
     * in-process, substitutes whichever placeholder(s) the command contains
     * -- {{vcs_token}} (bare, already quoted for the member's shell) and/or
     * {{vcs_token_inline}} (for use inside the caller's own single quotes,
     * escaped for that interior with no quotes of its own) -- dispatches the
     * command, and redacts the value from the returned stdout/stderr. The
     * plaintext appears in no field of the result.
     *
     * Bitbucket REST takes the token as a Bearer value (no username, no
     * email). The optional {{vcs_username}} / {{vcs_username_inline}} pair
     * substitutes the credential helper's git username (for Bitbucket always
     * x-bitbucket-api-token-auth) under the same two dialects, and is
     * redacted on the same footing as the token. A username placeholder
     * never stands alone -- the command must still carry a token one.
     *
     * @param {VcsCredentialExecOptions} options
     * @returns {Promise<{ content: Array<{type: string, text: string}>,
     *   structuredContent: VcsCredentialExecStructured }>}
     */
    async vcsCredentialExec(options) {
        return this.mcpClient.callTool('vcs_credential_exec', options);
    }

    /**
     * Compose and deliver a scoped permission profile to a member. Also writes
     * the member's per-folder `apra-fleet` MCP entry (`?member=<uuid>`) through
     * the member provider's own per-project config (not for a local claude
     * member, whose dispatches get it per session: an entry an older compose
     * wrote for it is removed instead), with deny rules for every
     * fleet tool outside the member allowlist (claude, agy), merged by union
     * with any existing deny rules. The result states why a member config was
     * not edited (tracked by git, not strict JSON, unreadable) and when a stale
     * fleetMcp unavailable status was cleared; see docs/api-reference.md.
     * A proactive compose under the same role keeps the member's existing allow
     * rules; `reset: true` or a role/tag change replaces them and names each
     * removed rule. Every grant is recorded in a ledger (the member's default
     * one without `project_folder`).
     * @param {ComposePermissionsOptions} options
     */
    async composePermissions(options) {
        return this.mcpClient.callTool('compose_permissions', options);
    }

    /**
     * Export the calling session's CONFIRMED KB entries to the canonical bible
     * file and auto-commit it locally (never pushed). Pass baseBranch/baseCommit
     * to record the target base branch (provenance.branch) and base commit (a
     * Verified-Against trailer on the auto-commit, never in the file). Writes
     * bible format v3: each added project entry is a KbBibleEntry carrying its
     * source_file_hashes basis; a bible holding a duplicate id is refused.
     * Result JSON: {exported, path, scope, committed}; extract with parseToolJson().
     * The removed scope keys (repo_path, repo, repo_remote_url) are refused
     * with E-SCOPE-KEY-REMOVED before anything is sent.
     * @param {KbExportOptions} [options]
     */
    async kbExport(options = {}) {
        assertNoRemovedKbScopeKeys('kb_export', options);
        return this.mcpClient.callTool('kb_export', options);
    }

    /**
     * Merge exactly the given confirmed entry ids into the bible at entry level
     * (existing entries kept unless this KB holds them as superseded or
     * invalidated -- those are removed, also when ids is empty; each merged
     * entry is a v3 KbBibleEntry carrying its source_file_hashes basis; a bible
     * holding a duplicate id is refused), write baseBranch to provenance.branch,
     * and make a local commit scoped to the bible path whose message lists each
     * removal and carries baseCommit as a Verified-Against trailer. Never pushes; re-running with the
     * same ids after resetting to a newer HEAD re-merges, so a rejected push can
     * be retried. Result JSON: {path, merged, demoted, skipped, removed,
     * entry_count, backfilled, committed}; extract with parseToolJson(). backfilled counts the
     * existing bible entries with no source_file_hashes (carried over from a
     * v1/v2 bible) that gained this KB's stored basis for the same id, because
     * it passes the same basis rule at HEAD and cites the same files (legacy
     * backfill; only that field changes, nothing is dropped); a backfill alone
     * makes a commit. Each skipped item is
     * {id, reason} with reason not_confirmed_or_unknown, no_source_files (a
     * CONFIRMED id citing no source file), basis_mismatch (with changed_files:
     * [{path, reason: changed|absent|no_basis}]) or
     * not_demoted_or_unknown (a demoted_ids id). Each removed item is {id, reason}
     * with reason superseded or invalidated. A member session without the
     * kb_maintainer grant cannot retire a CONFIRMED entry through the kb_* tools:
     * kb_invalidate leaves CONFIRMED entries untouched, and kb_capture with
     * supersedes links to a CONFIRMED target (refines, both live) instead of
     * retiring it; both list such ids in their response's refused list. The
     * kb_maintainer session and FULL sessions are not limited, and the grant is
     * a routing guard for agent sessions, not a boundary against a local process
     * that can open a FULL session or write the KB directly.
     * A CONFIRMED id is admitted only if it passes the same basis rule as kb_export.
     * demoted_ids records EXPLICIT demotion tombstones: an admitted id is removed from
     * entries and tombstoned as {id, at, reason}; entry_count counts entries only.
     * The removed scope keys (repo_path, repo, repo_remote_url) are refused
     * with E-SCOPE-KEY-REMOVED before anything is sent.
     * Under an http KB provider the entry merge is skipped, never an error: the
     * result is {path, merged: [], skipped: [], removed, entry_count: <entries
     * in the parseable bible as left by the call, else 0>, backfilled: 0, committed,
     * bible_skipped: true, reason, withdrawn, restored}; the KB is not read. With
     * no withdrawals and no restore_ids nothing is written or committed; with
     * them, only the tombstones are written to .fleet/kb-canonical.json (a
     * tombstone-only bible is created when absent, existing entries stay
     * byte-identical except that an id the file ends up tombstoning loses its
     * entry; one already tombstoned is listed in removed with reason
     * tombstoned) and committed may be true.
     * @param {KbBibleCommitOptions} options
     */
    async kbBibleCommit(options) {
        assertNoRemovedKbScopeKeys('kb_bible_commit', options);
        return this.mcpClient.callTool('kb_bible_commit', options);
    }

    /**
     * Two-level knowledge bank search (kb_query). Result JSON:
     * {l1_results, l2_expanded, related_claims?}, or {flagged_entries, total, note}
     * with flagged_only; extract with parseToolJson(). Pass files and/or symbols to
     * look up by file: only the entries citing them come back.
     * The removed scope keys (repo_path, repo, repo_remote_url) are refused
     * with E-SCOPE-KEY-REMOVED before anything is sent.
     * @param {KbQueryOptions} options
     */
    async kbQuery(options) {
        assertNoRemovedKbScopeKeys('kb_query', options);
        return this.mcpClient.callTool('kb_query', options);
    }

    /**
     * Raise a KB entry one tier (UNVERIFIED -> INFERRED -> CONFIRMED), appending
     * the reason as the audit trail. In a git work tree the entry's source-file
     * basis is stamped from the cited files at HEAD (a file absent at HEAD or
     * with an uncommitted edit keeps its previous hash, listed in
     * unstamped_files); on an already-CONFIRMED
     * entry a basis that drifted from HEAD is re-stamped (rebased: true), so a
     * following kbBibleCommit admits it. Result JSON: KbPromoteResult; extract
     * with parseToolJson(). A member session is served kb_promote only with the
     * kb_maintainer grant. The removed scope keys (repo_path, repo,
     * repo_remote_url) are refused with E-SCOPE-KEY-REMOVED before anything is sent.
     * @param {KbPromoteOptions} options
     */
    async kbPromote(options) {
        assertNoRemovedKbScopeKeys('kb_promote', options);
        return this.mcpClient.callTool('kb_promote', options);
    }

    /**
     * Withdraw trust from a CONFIRMED entry, lowering it to INFERRED (the
     * inverse of kb_promote). Not a ladder: an INFERRED/UNVERIFIED target is
     * REFUSED with E-DEMOTE-NOT-CONFIRMED rather than returned as a no-op.
     * Appends the reason and the required evidence files as an audit note; promoted_at
     * and source are left untouched. Result JSON:
     * {id, previous_confidence, new_confidence}; extract with parseToolJson().
     * The removed scope keys (repo_path, repo, repo_remote_url) are refused
     * with E-SCOPE-KEY-REMOVED before anything is sent.
     * @param {KbDemoteOptions} options
     */
    async kbDemote(options) {
        assertNoRemovedKbScopeKeys('kb_demote', options);
        return this.mcpClient.callTool('kb_demote', options);
    }

    /**
     * Report what the calling session's project KB serves: {contract, routes,
     * branch_aware, query_filters?, semantic?} (KbCapabilitiesResult), the shape of the KB
     * server's GET /api/kb/capabilities body. Over an http KB it is that body
     * passed through; a server without the route yields the documented default
     * set. Read-only. Extract with parseToolJson(). The removed scope keys are
     * refused with E-SCOPE-KEY-REMOVED before anything is sent.
     * @param {KbCapabilitiesOptions} [options]
     */
    async kbCapabilities(options = {}) {
        assertNoRemovedKbScopeKeys('kb_capabilities', options);
        return this.mcpClient.callTool('kb_capabilities', options);
    }

    /**
     * Convert a remote member from password to SSH key authentication.
     * @param {SetupSshKeyOptions} options
     */
    async setupSshKey(options) {
        return this.mcpClient.callTool('setup_ssh_key', options);
    }

    /**
     * Send a message to a connected member session. member_id is a member
     * UUID, or "orchestrator" for the operator's own channel-capable
     * orchestrating session (operator notifications). With probe: true the
     * server sends nothing and only reports whether a session holds the
     * target ({ probe: true, member_id, connected, channel_capable }).
     * @param {{ member_id: string, content: string, reply_to?: string, probe?: boolean }} options
     */
    async sendMessage(options) {
        return this.mcpClient.callTool('send_message', options);
    }

    /**
     * Read-only check of a message target: send_message with probe: true.
     * Sends nothing. The result text is JSON
     * { probe: true, member_id, connected, channel_capable }; only a
     * channel_capable session can receive a message.
     * @param {string} memberId a member UUID or "orchestrator"
     */
    async probeMessageTarget(memberId) {
        return this.mcpClient.callTool('send_message', { member_id: memberId, content: '', probe: true });
    }

    /**
     * Send an email. Pass provider config inline (provider, from, and for
     * SMTP: host, port, user, secure). Secrets resolve from the credential
     * store (sendgrid_api_key / smtp_password).
     * @param {SendEmailOptions} options
     */
    async sendEmail(options) {
        return this.mcpClient.callTool('send_email', options);
    }

    /**
     * Takes no value and stores nothing: returns at once (an MCP error result,
     * isError) the instruction to store the secret at the fleet machine with
     * `apra-fleet secret --set NAME` (add --persist:false for a memory-only
     * secret), after which {{secret.NAME}} works in other calls. Fleet never opens
     * a window or waits for a secret. Live-name and persist false on a bound or
     * persistent secret are refused first, as before (docs/secret-variables.md).
     * prompt is accepted and ignored.
     * @param {{ name: string, prompt: string, persist?: boolean,
     *           network_policy?: 'allow'|'deny', members?: string,
     *           ttl_seconds?: number }} options
     */
    async credentialStoreSet(options) {
        return this.mcpClient.callTool('credential_store_set', options);
    }

    /**
     * code_reindex -- rebuild the code index of the calling session's own repo
     * (a member session's work folder, otherwise
     * the first MCP client root (roots/list) inside a git repository with an origin remote, or the server working folder when the client offers no roots;
     * or the repository named with repo_folder). Starts gitnexus analyze detached, always as
     * a full rebuild (--force; an incremental analyze can corrupt unchanged
     * symbol rows), with its
     * output captured to <data>/code-index/<slug>/analyze.log and returns
     * after the first tick. Extract the JSON with parseToolJson(): `outcome`
     * is 'started' | 'up-to-date' | 'starting' | 'already-running' |
     * 'not-started'; a not-started result carries a typed `reason`
     * ('npx-not-found' | 'gitnexus-not-found' | 'analyze-failed' |
     * 'spawn-failed' | 'remote-member' | 'gitnexus-too-old' |
     * 'provider-not-supported'); 'gitnexus-too-old' means the installed
     * gitnexus rejects --index-only and its `detail` names the upgrade fix.
     * Every result also carries `injectedBlockFiles` (repo-relative agent docs
     * still holding a gitnexus block injected by an earlier plain analyze run;
     * detection only, the work tree is never edited). Only the
     * gitnexus provider is supported: provider 'none' makes the tool fail with
     * E-CODE-INTEL-DISABLED, and any other provider (e.g. codebase-memory)
     * yields { outcome: 'not-started', reason: 'provider-not-supported',
     * provider, indexedCommit: null, detail }. Every result carries
     * `indexedCommit` (the commit the index is built at, or null when there
     * is no index or the folder is remote). Poll codeStatus() for completion.
     * @param {CodeRepoFolderOptions} [options] - Pass repo_folder when the session was opened
     *   in a folder that holds several repositories (see CodeRepoFolderOptions); pass the same
     *   repo_folder to the following codeStatus() call.
     */
    async codeReindex(options = {}) {
        return this.mcpClient.callTool('code_reindex', options);
    }

    /**
     * code_status -- the calling session's own code index state: the last
     * analyze run (`analyze`: phase, result 'indexed' | 'up-to-date' |
     * 'incomplete' | 'failed', lastLine, ...), live `readiness`
     * ('ready' | 'building' | 'interrupted' | 'inconsistent' | 'missing';
     * 'building' also covers an analyze rewriting an existing index, which is
     * never served meanwhile; 'interrupted' = an analyze died mid-write and
     * none is running; 'inconsistent' = the gitnexus registry or the fleet
     * record of its last build names a different commit than meta.json, with
     * the reason in `inconsistency` (null otherwise) -- for both, the next
     * code_* call starts a rebuild), `indexedCommit`, `lockHeld`, and `logPath` (null
     * when no analyze log exists yet), and `autoReindexPaused` (null, or the
     * { result, lastLine, logPath, finished } of a failed automatic run --
     * automatic rebuilds stay paused until codeReindex() or a server
     * restart), `injectedBlockFiles` / `injectedBlockWarning` (agent docs still
     * holding a previously injected gitnexus block, and the one-line WARN with
     * the fix; [] / null when clean), and on a failed run
     * `analyze.failureCause` ('gitnexus-too-old' when gitnexus rejected
     * --index-only). A remote work folder returns { remote: true, repo,
     * indexedCommit: null, detail }. Same provider gate as codeReindex():
     * provider 'none' fails with E-CODE-INTEL-DISABLED; a non-gitnexus
     * provider returns the not-supported shape { outcome: 'not-started',
     * reason: 'provider-not-supported', provider, indexedCommit: null,
     * detail } rather than gitnexus readiness. Extract the JSON with
     * parseToolJson().
     * @param {CodeRepoFolderOptions} [options] - Pass repo_folder to name the repository.
     */
    async codeStatus(options = {}) {
        return this.mcpClient.callTool('code_status', options);
    }

    /**
     * session_stats -- a member's kb_* / code_* tool call counts on this
     * server, aggregated across that member's sessions (engine-origin
     * sessions excluded). On a member session the calling member is reported
     * and `member_id` may be omitted; a non-member session must pass it.
     * Extract the JSON with parseToolJson(): a SessionStatsResult.
     *
     * @param {SessionStatsOptions} [options]
     */
    async sessionStats(options = {}) {
        return this.mcpClient.callTool('session_stats', options);
    }

    /**
     * query_errors -- a member's recorded tool-call errors on this server in
     * the last `since_seconds` seconds. A member session may read only its own
     * member. Extract the JSON with parseToolJson(): a QueryErrorsResult.
     *
     * @param {QueryErrorsOptions} options
     */
    async queryErrors(options) {
        return this.mcpClient.callTool('query_errors', options);
    }

    /**
     * session_record -- when a session on a member began and which tools it used,
     * read from the log its CLI keeps. Claude members only for now; an error
     * result when there is no record. Extract the JSON with parseToolJson():
     * a SessionRecordResult.
     *
     * @param {SessionRecordOptions} options
     */
    async sessionRecord(options) {
        return this.mcpClient.callTool('session_record', options);
    }

    /**
     * List stored credentials (names and metadata only -- no values).
     * The result payload is a JSON array of { name, scope, ... } entries;
     * extract it with parseToolJson(). An entry stored with the removed network
     * policy confirm (now allow) also carries migrated_from: 'confirm' until its
     * policy is set explicitly.
     * A live secret (kind: 'live') has expiry 'per token: <remaining>' from its cached
     * token, or 'per token (none cached)' before one is minted; never 'none'.
     * On a device with cloud device sync on (joined, cloud.deviceSync=true),
     * a persistent secret uploaded to the unlocked workspace is removed
     * locally once its cloud copy was read back and matched. The secrets the
     * cloud gives this device follow the local ones, with scope 'cloud'. When a
     * local secret has the same name, both entries carry wins: 'cloud' | 'local';
     * unavailable (a text) says why a secret cannot be used now, and
     * temporary: true marks a cloud secret that is kept in memory only.
     */
    async credentialStoreList() {
        return this.mcpClient.callTool('credential_store_list', {});
    }

    /**
     * Delete a named credential from the store. A live secret, or a secret
     * bound to one, is refused with an MCP error result (isError).
     * On a device with cloud device sync on (joined, cloud.deviceSync=true),
     * deleting the name of a cloud secret attached to this device detaches it
     * here (it stops resolving on this device) and reports it deleted; the
     * cloud copy stays.
     * @param {{ name: string }} options
     */
    async credentialStoreDelete(options) {
        return this.mcpClient.callTool('credential_store_delete', options);
    }

    /**
     * Update metadata (members, TTL, network policy) on an existing
     * credential without re-entering the secret. A live secret, or an expired
     * bound secret, is refused with an MCP error result (isError).
     * @param {{ name: string, members?: string, ttl_seconds?: number,
     *           network_policy?: 'allow'|'deny' }} options
     */
    async credentialStoreUpdate(options) {
        return this.mcpClient.callTool('credential_store_update', options);
    }

    /**
     * Fleet-server-hosted global dolt push mutex (apra-fleet-f34.2,
     * src/tools/dolt-push-mutex.ts). Serializes cross-sprint `bd dolt push`
     * for sprints launched WITHOUT a supervisor to coordinate through.
     *
     * `acquire` is ticketed (an MCP call cannot long-poll): it returns
     * `{ granted, ticket, token? }` after a bounded wait, and the caller
     * re-`poll`s the SAME ticket until granted. Polling never dequeues the
     * waiter, so FIFO order is preserved. Pass the caller's real `pid` so a
     * crashed holder is reclaimed by the dead-pid probe.
     *
     * @param {{ action: 'acquire'|'poll'|'release'|'renew'|'cancel'|'status',
     *           sprint_id?: string, ticket?: string, token?: string,
     *           pid?: number, wait_ms?: number }} options
     */
    async doltPushMutex(options) {
        return this.mcpClient.callTool('dolt_push_mutex', options);
    }

    /**
     * Fleet-server-hosted global child-bead-id allocator (apra-fleet-f34.2,
     * src/tools/child-id-allocator.ts). Mints globally-distinct child ids under
     * a shared parent for sprints launched WITHOUT a supervisor, so two sprints
     * creating children under the same parent never derive the same id.
     * `floor` (allocate) is the parent's highest existing child seq: the
     * counter is never below it and released ids at or below it are dropped
     * from the reuse pool on every allocate.
     *
     * @param {{ action: 'allocate'|'confirm'|'release'|'status',
     *           parent_id?: string, token?: string, sprint_id?: string,
     *           pid?: number, floor?: number }} options
     */
    async childIdAllocator(options) {
        return this.mcpClient.callTool('child_id_allocator', options);
    }

    /**
     * Gracefully shut down the fleet server this client is connected to.
     * Self-terminates the server process (deletes the singleton pointer,
     * closes the HTTP transport and all SSH connections) -- does not touch
     * the OS service-manager layer at all, so it works even when service
     * registration (systemd/schtasks) never succeeded.
     *
     * The server closing its own transport as part of shutting down can race
     * this very request's response -- callers should treat ANY outcome
     * (resolve, reject, or timeout) as inconclusive on its own and verify via
     * a direct status check instead. opts.timeoutMs (default 5000) keeps a
     * lost response from hanging the caller up to the SDK's normal 15-minute
     * default.
     * @param {{ timeoutMs?: number }} [opts]
     */
    async shutdownServer(opts = {}) {
        return this.mcpClient.callTool('shutdown_server', {}, { timeoutMs: opts.timeoutMs ?? 5000 });
    }
}
