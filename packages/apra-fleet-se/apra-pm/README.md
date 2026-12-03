# apra-pm

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/Apra-Labs/apra-pm)

A project management package for AI coding harnesses: the provider-agnostic
`pm` skill (Claude, AGY, OpenCode, ...) plus the role agents in `agents/` it
drives. Invoke `/pm` in your harness and it runs the full plan -> develop ->
harvest lifecycle via natural language, with beads + git as the state store.

### Cost estimation and calibration

After the plan is approved, the skill produces a cost quote for the sprint --
three scenarios (optimistic / expected / pessimistic) -- using per-task complexity
buckets and the model tier each task was assigned. All arithmetic is pure
JavaScript in `skills/pm/cost.js`; no agent does any calculation (see
`skills/pm/cost.md`).

At sprint end, actual token spend is compared against the quote and the harvester
updates `sprint-logs/calibration.json` with rolling-average actuals, so each
successive sprint produces tighter estimates. Models are referred to by
provider-agnostic tier name (`cheap` / `standard` / `premium`). Default
prices used for estimation: cheap $5/M, standard $15/M, premium $25/M output
tokens.

## pm skill (all providers)

The `pm` skill drives the same agents via natural language from any harness.
See `skills/pm/SKILL.md` and its sub-docs for the full workflow.

### Fleet member selection: tag-based dispatch

When running in fleet mode, the pm skill selects members by tags
(`tags: ['doer']` / `tags: ['reviewer']`); `list_members` has no `role`
parameter. Multi-tag queries narrow selection by capability (e.g.
`list_members(tags: ['reviewer', 'bitbucket'])`); fall back to the single-tag
query when no member matches. `compose_permissions` must be called before every
fleet dispatch, and a tag switch always requires a fresh dispatch
(`resume=false`). See `docs/pm-tag-dispatch.md` for the full design and
invariants.

## Layout

```
skills/pm/               the pm skill (SKILL.md + sub-docs + cost.js)
agents/                  agent definitions
agents/schemas/          machine-readable input/output contracts per role
agents/_shared/          prompt fragments included by several agents
test/                    node --test suites (npm test)
sprint-logs/             calibration.json + per-sprint JSONL cost logs (durable)
install.mjs              installer: copies skill + agents into provider config dir
e2e/                     end-to-end suite: drive the skill headless on the toy repo
docs/                    design intent and dispatch notes
.githooks/               pre-commit (ASCII-only guard)
```

The cost arithmetic lives in `skills/pm/cost.js`, a plain-JS module the
installer copies verbatim with the rest of the skill; `test/sprint-cost.test.mjs`
exercises it directly.

## Install

Installs the skill and agents into your harness config.

```
node install.mjs --llm claude     # or: agy | opencode   (default: claude)
```

This writes:
- `<configDir>/skills/pm/` -- the pm skill, including `cost.js`
- `<configDir>/agents/*.md` -- every agent definition in `agents/`
- `<configDir>/agents/schemas/` and `<configDir>/agents/_shared/` -- role contracts
  and shared prompt fragments
- `<configDir>/settings.json` (`opencode.json` for OpenCode) -- minimal permissions
  (merged, non-destructive)

Requires `git`, `gh` (GitHub CLI), and beads (`bd`) on PATH.

## Use

Invoke the pm skill:

```
/pm implement the auth overhaul sprint goals (BD-12, BD-15) on branch feat/auth-overhaul
```

## E2E

`e2e/run-e2e.mjs` clones the toy repo, renders the scenario with the repo path and
a unique branch, invokes the provider CLI headless with the skill installed, and
reads the `checkpoints.json` the orchestrator writes. The sprint runs the full
lifecycle -- it pushes the branch and raises a real PR on the toy (no merge); the
runner closes that PR and deletes the branch afterward (use `--keep-pr` to retain).

```
node install.mjs --llm claude
node e2e/run-e2e.mjs --provider claude          # all claude suites
node e2e/run-e2e.mjs --suite s1                 # one suite
```

Suites are defined in `e2e/suites.json` and are OS-independent (the runner is chosen
by the CI workflow's `runner` input):

| Suite | Provider | Scenario |
|---|---|---|
| `s1` | Claude | `e2e/scenario.md` (pm skill) |
| `s8` | AGY | `e2e/scenario.md` (pm skill) |
| `s9` | OpenCode | `e2e/scenario-opencode.md` (pm skill) |

CLI flags vary by tool; override a provider's command with e.g.
`PMLITE_E2E_CMD_CLAUDE="claude -p {PROMPT} --permission-mode acceptEdits"`.

Pushing the branch and opening the PR needs write access to the toy: set
`GH_TOKEN` / `E2E_GH_TOKEN`, or rely on the runner's ambient git + gh credentials.

CI: the monorepo's `.github/workflows/pm-e2e.yml` (manual trigger, one suite per run;
needs a runner with the provider CLI authenticated, plus node 20+, `bd`, and
`secrets.E2E_GH_TOKEN`).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Enable the ASCII pre-commit guard once after
cloning (run from the repository root -- `core.hooksPath` is repo-wide):

```
git config core.hooksPath packages/apra-fleet-se/apra-pm/.githooks
```

Please also read the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues
per the [Security Policy](SECURITY.md).

## License

[Apache License 2.0](LICENSE).
