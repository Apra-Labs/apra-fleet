# Contributing to apra-fleet

Thank you for your interest in contributing! This document explains how to get involved.

## Reporting Bugs

Use the [Bug Report](https://github.com/Apra-Labs/apra-fleet/issues/new/choose) issue template on GitHub. Include as much detail as possible -- reproduction steps, environment info, and error output are especially helpful.

## Requesting Features

Use the [Feature Request](https://github.com/Apra-Labs/apra-fleet/issues/new/choose) issue template. Describe the problem you're trying to solve, your proposed solution, and any alternatives you've considered.

## Development Setup

**Prerequisites:** Node.js 22.16+, npm

```bash
git clone https://github.com/Apra-Labs/apra-fleet.git
cd apra-fleet
npm install
npm run build
```

`npm install` auto-installs the git pre-commit hook via the `prepare` script. To install manually, run `node scripts/install-hooks.mjs`. The hook lives at `.github/hooks/pre-commit`.

## Running Tests

```bash
npm test                       # core lane: what every pull request runs
APRA_TEST_LANE=full npm test   # full lane: every test file
```

`scripts/test-lanes.mjs` defines the lanes. The core lane leaves out the
apra-fleet-se real bd/git/repo files, a few slow end-to-end files, and, on
Windows and macOS, a reviewed list of OS-agnostic KB, memory-contract and
code-index files. A new test file runs on all 3 OS unless listed there.
CI runs the full lane on all 3 OS after each merge to main, so a break there
shows up one merge later. To run one of those files directly, set
`APRA_TEST_LANE=full`, or the lane excludes it.

Pull requests and the merge queue run the tests on Linux and Windows only:
hosted Macs are scarce, and a job that gets none fails the run. CI's macOS test
jobs run after each merge to main, on Intel (`macos-15-intel`), in 2 shards, so a
macOS-only break appears on main. For a change that behaves differently on
macOS, run them on your branch before merging
(`gh workflow run ci.yml --ref <branch>`). That run reports the same check names
on the commit, so if it gets no Mac the macOS check can turn red: re-run its
failed jobs. On Apple silicon
(`macos-15`), `macos-arm-nightly.yml` runs the full lane and builds and
smoke-tests the installer, nightly and on demand; a failure of either fails the
run. CI itself builds both macOS installers only on pushes to main and
`stabilize_*` and on `v*` tags, where they are published, so a packaging break
that only macOS shows appears after the merge, not on the pull request: for a
packaging change, dispatch the nightly on your branch
(`gh workflow run macos-arm-nightly.yml --ref <branch>`).
`macos-capacity-retry.yml` re-runs the failed jobs of that run, or of a
push-to-main CI run, when a macOS job in it was cancelled before any step
started (no runner) and nothing else really failed. It also sweeps the watched
nightlies hours later, and main-guard raises an issue when a nightly gets no Mac
two scheduled runs in a row (docs/main-ci-autofix.md).

A vitest test or hook may take 30 s (`vitest.config.ts`). That limit only ends a
hang; a test of a deadline asserts the elapsed time itself.

For watch mode during development:

```bash
npm run test:watch
```

Every suite runs in a per-run sandbox (`scripts/test-sandbox.mjs`): HOME, USERPROFILE,
APPDATA/LOCALAPPDATA, XDG dirs and `APRA_FLEET_DATA_DIR` point at a temp dir, and a guard
preloaded into every node process refuses to run if the real profile would be used. The same
guard refuses a node:fs write into the checkout's git dir (hooks, config) or the real profile's
fleet and tool dirs; a vitest test fails even if the code caught that error. Run package
suites through their `npm test` scripts (or `node scripts/with-test-sandbox.mjs <cmd>`), never a bare
`node --test`, so tests can never touch your real `~/.apra-fleet` (fleet.key, server.json, bin/).

The sandbox also gives the whole run one TMP/TEMP/TMPDIR. Never point TMP/TEMP/TMPDIR at a
directory that is deleted while bash may run: Git Bash maps /tmp once per Windows user and keeps
that mapping while any bash lives. For private scratch, use a subdir of the inherited temp dir.
On Windows the runner fails a suite that leaves a Git Bash process running.

vitest runs test files in parallel, by default on all cores but one (`APRA_TEST_MAX_WORKERS=<n>`
overrides it; CI sets 2 on the 4-core macOS Intel and Windows runners). Each file gets its own HOME, USERPROFILE, APPDATA/LOCALAPPDATA, XDG dirs and
`APRA_FLEET_DATA_DIR` inside the run sandbox (`tests/setup.ts`), so files never share
registry.json, fleet.key or git config. Use OS-assigned ports (`listen(0)`). A file that shares
something per-file isolation cannot separate (a literal port, a per-user named pipe), or times a
tight real-time deadline that CPU contention breaks, goes on
`SERIAL_VITEST` in `scripts/test-lanes.mjs` with its reason; those files run one at a time, after
the rest.

## Branch Naming

| Type | Pattern | Example |
|------|---------|---------|
| Feature | `feat/<short-description>` | `feat/ec2-support` |
| Bug fix | `fix/<short-description>` | `fix/ssh-timeout` |
| Docs | `docs/<short-description>` | `docs/contributing-guide` |

Always branch from `main`.

## Commit Message Convention

Use the [Conventional Commits](https://www.conventionalcommits.org/) format:

```
<type>(<scope>): <short summary>
```

Common types: `feat`, `fix`, `docs`, `chore`, `refactor`, `test`

Examples:
- `feat(members): add EC2 instance support`
- `fix(ssh): handle connection timeout gracefully`
- `docs: update contributing guide`

## Pull Request Process

1. Fork the repo and create your branch from `main`.
2. Make your changes, following the code style notes below.
3. Run `npm run build` and `npm test` -- both must pass.
4. Open a PR against `main` using the PR template.
5. A maintainer will review your PR. Address any feedback.
6. Once approved, a maintainer will merge it.

## Code Style

- **Language:** TypeScript. Match the style of surrounding code.
- **Formatting:** No enforced formatter currently -- keep indentation and style consistent with existing files.
- **No unnecessary abstractions:** Prefer simple, direct code over premature generalization.
- **Error handling:** Only handle errors at real system boundaries (user input, SSH, external APIs). Don't add fallbacks for scenarios that can't happen.
- **ASCII only:** No non-ASCII characters in committed files. Use `--` for em-dashes, `->` for arrows, `[OK]` for checkmarks. Enforced automatically by `npm test` (`scripts/check-ascii-only.mjs`) against a checked-in baseline of pre-existing violations -- a new file must have zero, and a baselined file must not exceed (or silently drop below) its recorded count.

## For AI Agents

If you are an AI agent (or a human using an AI agent) contributing to this project, this section covers the patterns and conventions that matter most.

### Dev-mode install

Build and install from source without touching the packaged binary:

```bash
npm run build && node dist/index.js install
```

This registers the MCP server from your local `dist/` build. Skill files are read from `skills/` on disk -- no rebuild needed to iterate on them.

### File map

| Path | What it contains |
|------|-----------------|
| `src/` | TypeScript source for the MCP server, CLI commands, and providers |
| `skills/fleet/` | Fleet skill -- tools for managing members, tasks, and files |
| `packages/apra-fleet-se/apra-pm/skills/pm/` | PM skill -- orchestration patterns, doer-reviewer loop, deploy flows |
| `packages/apra-fleet-se/apra-pm/agents/` | Role agent definitions (planner, doer, reviewer, deployer, ...) |
| `hooks/` | Shell hooks that run on Claude Code events (statusline, pre-push, etc.) |
| `CLAUDE.md` | Shared project context; the source AGENTS.md and AGY.md are generated from by `node scripts/sync-agent-docs.mjs` |

### Testing skill changes

Skills are Markdown files -- edits take effect immediately without a rebuild. After editing a skill under `skills/` or `packages/apra-fleet-se/apra-pm/skills/`:

1. Save the file.
2. In Claude Code, run `/mcp` to reload the MCP server.
3. The updated skill content is live.

Run `npm test` before committing to catch any regressions in the TypeScript layer.

### Doer-reviewer loop

The PM agent delegates tasks to doer members and assigns a separate reviewer. Code is never self-reviewed. When implementing multi-step work:

- All task state lives in the beads (`bd`) task DB -- there is no `PLAN.md` and no `progress.json`.
- The PM reads `bd ready` and hands the doer explicit bead ids, one task at a time.
- Each doer commits and closes its bead.
- A reviewer member inspects the diff before the PM proceeds.

### Sprint branch naming

| Type | Pattern | Example |
|------|---------|---------|
| Feature sprint | `feat/<desc>` | `feat/install-ux-and-docs` |
| Sprint (generic) | `sprint/<desc>` | `sprint/q2-hardening` |

Agent-driven work always happens on a sprint branch -- never directly on `main`.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE) that covers this project.
