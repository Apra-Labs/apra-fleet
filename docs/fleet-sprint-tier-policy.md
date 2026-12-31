# fleet-sprint tier policy

A sprint chooses which model tier ('cheap', 'standard' or 'premium') each
dispatch requests. The choice is a launch-time **tier policy**: a preset plus
optional overrides. The default preset is `balanced`.

## Launch fields

`POST /api/sprints` accepts two optional fields (the CLI equivalents are
`--tier-policy` and `--tier-overrides`, see
`packages/apra-fleet-se/docs/cli-reference.md`):

```jsonc
{
  "tierPolicy": "balanced",              // balanced (default) | economy | quality
  "tierOverrides": { "premiumCapPct": 15, "planner": "standard" } // optional, see below
}
```

`tierOverrides` keys:

| Key | Values | Effect |
|---|---|---|
| `planner`, `re-planner`, `plan-reviewer`, `reviewer-round`, `final-review`, `deployer`, `integ-test-runner`, `regression-test-runner`, `harvester`, `streakAssignment` | `cheap` / `standard` / `premium` | Pins that role's tier. A pinned `reviewer-round` applies to every round, with or without premium beads. |
| `doerDefault` | `cheap` / `standard` / `premium` | Tier of a doer dispatch whose beads declare none. Unset in every preset, so the member's default (standard) applies. |
| `doerCeiling` | `cheap` / `standard` / `premium` | Escalation never raises a bead above it (default `premium`). It does not lower a tier the planner declared. |
| `premiumCapPct` | integer 0..100, or `null` | Replaces the preset's premium cap; `null` means no cap. |
| `tierFallback` | `up` / `down` / `fail` | What a dispatch does when no member assigned to its role serves its tier (default `up`). See "Tier-eligible members". |

An invalid preset, an unknown override key or an invalid value is rejected
with a 400 naming the field.

## Presets

| Preset | Premium cap | Planner | Reviewer round | Escalation |
|---|---|---|---|---|
| `balanced` (default) | 20% of task beads | premium | premium only when the round holds a premium or escalated bead, else standard | on |
| `economy` | 10% of task beads | standard | same rule as balanced | on |
| `quality` | none | premium | always premium | off |

In every preset the plan-reviewer and the final review are premium; the
deployer, integ-test-runner, regression-test-runner and harvester are standard;
the streak-assignment call is cheap; the re-planner runs at the planner's tier.
`quality` reproduces the engine tiers sprints had before tier policies existed.
The planner and plan-reviewer tier rules (`tierReason`, single-tier lanes)
apply under every preset, `quality` included, so `quality` does not restore the
earlier planner tier choices or plan-review behaviour.

The premium cap allows `ceil(premiumCapPct x counted task beads / 100)` premium
task beads. Counted are the in-scope task beads this run plans: open beads and
beads closed during this run. Beads already closed when the run started (for
example an epic relaunched after an upgrade) are not counted. An escalated bead
stays in the total but never counts as premium, so an escalation never triggers
a re-plan. Over the cap the engine runs up to two scoped re-plans, which may
only lower open premium beads, then raises an operator decision before Develop.

## Per-bead tiers and tierReason

The planner records each task's tier in its bead metadata (`model`). A bead the
planner marks premium also carries a `tierReason` naming which hard-bucket
criterion justified it. The criteria themselves are defined in the planner
contract; this page does not repeat them. Lanes are single-tier under
`balanced` and `economy`. A mixed-tier lane is split at its tier boundaries
into consecutive segments in lane order, logged as `[tier-lanes] tier.split`.
The segments run strictly in order, one per Develop round: a later segment
waits until the earlier one is done, so lane order is kept. Test beads ride
the tier of the impl bead before them.

## Escalation

Under `balanced` and `economy` a bead is escalated one tier, at most once per
sprint, when the reviewer reopens it or its verify step fails. The original
tier is kept in the bead metadata `tierEscalatedFrom` and the redo runs one tier
up, never above `doerCeiling`. When doers declare `model_tiers`, the redo runs
at the next tier above the bead's that some doer serves (across a gap: doers
`{cheap}` + `{premium}` take cheap to premium, recorded as `tierEscalatedTo`).
A bead that cannot rise is logged with
`tier.escalation_at_ceiling`. `quality` never escalates.

## The tier log line and the mismatch WARN

Every dispatch, whatever its role (including doer resumes and streak
assignment), logs one line:

```
[tier] dispatch 7: role=doer member=dev1 beads=b-1,b-2 requested_tier=premium resolved_tier=premium resolved_model=<model> tierReason=b-1:<reason> escalation=b-2 standard->premium
```

`resolved_tier` and `resolved_model` are what `execute_prompt` reports it
actually ran. When the resolved tier differs from the requested tier, or the
result carries no `resolved_tier` although a tier was requested, a WARN line
follows naming the member, the requested and the resolved value:

```
[tier] WARN: dispatch 7 to member 'dev1' requested tier 'premium' but it resolved to 'standard' (requested=premium, resolved=standard).
```

When a member's `model_tiers` has no entry for the requested tier,
`execute_prompt` runs the nearest tier it serves (round down first, then up),
and `resolved_tier` names the tier that ran, so the WARN fires. Inside a
sprint the engine routes first (next section), so this only happens for a
request the routing did not cover. An
escalated redo that ran below its escalated tier also logs
`[tier] WARN tier.escalation_unavailable`.

Budget accounting prices a dispatch at its resolved tier. The sprint summary
has a "Tier decisions" section with dispatch counts per requested tier, the
number of escalations, mismatches and unavailable escalations.

## Tier-eligible members

A member serves the tiers that are keys of its `model_tiers`
(register_member / update_member store the map as declared; missing tiers are
never filled). A one-entry map (e.g. `{standard: ...}`) serves only that tier.
A map with all three keys serves every tier, whatever models it names (the
same model in every key included), and so does a member without `model_tiers`.
Routing is active only when some assigned member serves fewer than every
tier. Eligibility is decided once at launch from these declarations, never from
load: an eligible member that is busy is waited for.

- Doers: each streak runs at its tier (the rules above); it is packed only onto
  doers that serve that tier, even when another doer is idle. A doer holds one
  worklist (one tier) per Develop round; a tier whose doers are all taken that
  round waits for the next one.
- Every other role (planner, plan-reviewer, reviewer, deployer, test runners,
  harvester, streak assignment) dispatches to its member at a tier that member
  serves.
- When no member of a role serves a tier, `tierFallback` decides: `up` runs it
  at the nearest higher served tier (cost rises); `down` at the nearest lower
  one (quality may drop); either uses the other direction when its own has no
  served tier. `fail` refuses, naming each role and tier.
- Only tiers in play are checked. Fixed roles: the tiers the policy gives
  them, at launch. Doers: the tier each open task bead will run at (Develop's
  own lane/segment rule, so a `[test]` bead rides its lane's tier), once the
  plan is final and again before every Develop round (reviewer newTasks and
  re-plans can change the open beads); under
  `fail` the sprint stops there, naming each bead tier and the doers' served
  tiers. A doer pool serving `{cheap, standard}` with no premium bead runs
  normally.
- The supervisor (POST /api/sprints) checks fixed roles up front: under
  `fail`, a fixed role whose member does not serve its tier is a 400 on
  `tierOverrides` naming the role and tier, before any spawn.
- The member tiers come from one `list_members` read at launch. If it fails,
  `fail` refuses the launch; `up`/`down` run without tier routing, with
  `[tier-routing] WARN: tier routing disabled: could not read member tiers
  (<reason>)` and a matching line in the sprint summary.

Warnings, for every fallback in play:

```
[tier-routing] WARN: tier 'premium' is not served by any doer (dev1); premium streaks will run at 'standard' (tierFallback=up).
[tier] dispatch 7: role=doer member=dev1 beads=b-1 requested_tier=premium effective_tier=standard resolved_tier=standard resolved_model=<model>
```

The sprint summary "Tier decisions" section adds `Tier fallbacks: premium->standard 4`.
A fallback is not a mismatch: the mismatch WARN compares the resolved tier with
the effective tier.

Example: doer `local1` with `model_tiers {cheap, standard}` and doer `big1`
with `{premium}`. Cheap and standard streaks only run on `local1`, premium only
on `big1`. With only `local1`, premium streaks run on it at standard (`up` finds
no higher tier) with the warnings above; `tierFallback: "fail"` stops the
sprint after planning instead, if the plan has a premium bead.

Known limits:

- The engine reads the member list once more at launch (`list_members`), on
  top of the supervisor's own read. That read probes every registered member
  (seconds when members are offline); the fleet has no registry-only read.
- A cross-tier `blocks` chain takes one Develop round per tier change.
- One worklist per doer per round can push work into a later round when a doer
  serves several tiers that are in use.
- `fail` covers the tiers the launch and plan checks see. A dispatch outside
  them (the sync conflict-resolution agent, which names no tier and is checked
  as standard) on a member that does not serve its tier is not refused: it
  logs `[tier-routing] WARN: <role> on member '<name>' asks for tier '<tier>',
  which it does not serve ...` once and runs at the member's nearest served
  tier.

## One account, one 5-hour window

This section is documentation only. Every tier on one provider account draws
on the same 5-hour usage window, so a cheaper tier mix (`economy`, or
`balanced` instead of `quality`) makes that window last longer. It does not add
capacity.

## Upgrade notes

fleet-sprint default tier policy is now balanced; launch with tierPolicy:
quality to restore the previous engine tiers (the new planner and plan-reviewer
tier rules apply under every policy).
