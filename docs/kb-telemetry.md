# KB telemetry and the KB-off switch

fleet-sprint measures whether the knowledge bank (KB) actually helps, and can run
a sprint with the KB disabled to give a "no KB" baseline.

## Role-reported usage

`doer-output.json` and `reviewer-output.json` carry two optional fields:

- `kb_used` - KB entry ids the role found useful.
- `kb_wrong` - KB entry ids that proved wrong in practice.

The role prompts ask for them in generic wording. `kb-usage.mjs` vets each value
(`vetKbUsage`): a malformed value is dropped with a WARN, never failing the
dispatch. The engine logs one line per dispatch
(`[kb-usage] role= beads= queries= used=[] wrong=[]`), keeps per-entry counts on
`sprintState.kbUsage`, and publishes them to the run viewer under the
`kb-usage` namespace. The counts cover one run: a relaunch starts at zero.
`queries` is the current dispatch's KB query count, read from the dispatch
accounting record, which is stored before the post-result KB step runs.

Reporting alone never mutates the KB: nothing in this path calls `kb_demote` or
`kb_feedback`.

### Reported-wrong entries and demotion

`kb_wrong` ids join the final-review demotion candidates, marked
`reported_wrong_by_a_role`. They face the same eligibility, re-verify exclusion
and cap checks as every other candidate. An id that is not offered gets a log
line with the id and the reason, including when `kb_demotion_loop` is off. The
final verdict summary lists offered, demoted, held and no-verdict ids.

### PR body section

`buildKbUsageSection` adds a KB usage section to the PR body through the
sections hook (priority just below notes). Within its 3500-char budget it drops
reason text first and keeps counts; it returns nothing when empty. It is ASCII
only and carries no bead ids.

## Honest usage counts

Usage counters (`use_count`, `last_accessed`) must reflect real agent use, not
the engine's own reads. The decision is made by the server from the caller kind,
never by a tool argument an agent could set:

- `wrapTool` runs engine-origin calls inside `runWithoutUsageCounting`.
- `SqliteProvider.query` (FTS and id paths) and `touch` skip the bump there.
- `HttpKbProvider` sends `count_usage=false` and `kb-server.ts` honours it.

This is specified in memory-contract v1 (spec section 4.6, `methods.json`, the
`kb_stats` binding, INVENTORY), and the client docs follow.

## Call log

The central `wrapTool` emits one `kb_call` line per `kb_*` call: ids only, with
clipped query and id lists. Errors log their error code, including `E-KB-OFF`.

## KB-off switch

Launch a sprint with `kb=off` (validated in the sprint-args contract, the CLI,
the spawner and the supervisor; the supervisor answers 400 before any spawn).
When off:

- every KB client is built without a member channel and injection is a stub;
- `withoutKbSchemaFields` strips `kb_*` fields and `toolUse.kb` from role schemas;
- member-init skips its KB probes;
- one launch log line records the setting;
- every `execute_prompt` dispatch carries `kb_off`, and its prompt opens with
  `KB_OFF_DISPATCH_NOTICE` (`kb-off.mjs`). Each role agent definition gates its
  `kb_*` steps and output fields on that notice; the `code_*` steps still apply.

`execute_prompt` `kb_off` holds a per-member marker for exactly the call's
duration and releases it in a `finally` (detached callers, `max_total` kills and
throws all release it; overlapping holds are counted). While held, non-engine
sessions opened for that member list no `kb_*` tools and an older session's
`kb_*` call fails with `E-KB-OFF`. See [mcp-tools.md](mcp-tools.md).

### Caveats

- The marker is per member, not per session: while a KB-off dispatch runs, every
  other non-engine session on that member (for example an operator's
  interactive session) also loses `kb_*` tools. Member reservation keeps sprint
  dispatches from overlapping.
- The role agent definitions keep their KB prose; a KB-off dispatch skips it
  through the notice above, so the baseline still pays its prompt tokens.
