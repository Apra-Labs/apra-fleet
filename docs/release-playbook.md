# Release Playbook

How to cut a release. That's it.

## 0. Pre-release check: Windows standard (non-admin) account

Windows CI runners are admin, so the user-level service path is verified by hand before every
release that touches install/start/stop/status or `src/services/service-manager/windows.ts`: on a
real STANDARD account (Windows Sandbox or a standard user on a fleet member), with the release
candidate binary, run `apra-fleet install` (no elevation; status `installed (enabled)`), kill the
server tree (`taskkill /F /T`) and confirm the task revives it within the trigger interval with no
console window, `apra-fleet stop` keeps it stopped across two intervals (status shows stopped by
user), `apra-fleet start` re-enables and starts it, and `apra-fleet uninstall` removes the task (stop the server first with `apra-fleet stop`, or run
`apra-fleet uninstall --force`: a plain uninstall right after start refuses with "server is currently
running").
Attach the evidence to the release PR.

## 1. Bump the version -- in both package.json AND version.json

Both files must be bumped together, in the same commit. This is not
optional: CI does NOT commit a version bump back to git for you. It only
injects the tag value into these files transiently, inside the release
runner, for the artifact it's building at that moment (see
the "Inject version from tag" steps in
`.github/actions/build-installer/action.yml` and in the `npm-publish` job of
`.github/workflows/ci.yml`) -- that injected value is never
pushed back to the repo. If you skip this step, the committed
`version.json`/`package.json` stay stale for anyone building from source at
that commit.

```json
// package.json
"version": "X.Y.Z"
```

```json
// version.json
{ "version": "X.Y.Z" }
```

Commit the bump:

```bash
git add package.json package-lock.json version.json
git commit -m "chore: bump version to X.Y.Z"
git push
```

## 2. Update CHANGELOG.md

Right before tagging, in a PR to main titled `docs(changelog): X.Y.Z`, move
`CHANGELOG.md`'s `[Unreleased]` content into a new `## [X.Y.Z] - YYYY-MM-DD`
section condensed from the draft release notes (upgrade notes,
Added/Changed/Fixed/Security/Removed, release link), and leave `[Unreleased]`
empty. Only the release cut edits this file: feature PRs and sprints never do
(CI refuses a CHANGELOG.md change in any PR whose title does not start with
`docs(changelog)`). ASCII only.

## 3. Tag and push

Before tagging, the push run of CI for the release commit itself must be green on
main. It is the only run of the Intel macOS tests and installer before the tag:
pull requests skip them. A merge queue group gives one run, for its last commit,
so tag a commit that has its own run.

The release commit also needs a green Apple silicon run
(`macos-arm-nightly.yml`: the full test lane, and the installer build with its
smoke tests): dispatch it on main (`gh workflow run
macos-arm-nightly.yml --ref main`) and check that the run's headSha is the
release commit (`gh run list --workflow=macos-arm-nightly.yml --limit 1 --json headSha,conclusion`).

Stable releases are gated on the regression proof run: a stable `vX.Y.Z` tag
publishes only when the latest `regression.yml` run on the release commit is
green (`scripts/ci/check-release-regression.mjs`, job `release-regression-gate`
in `ci.yml`; `npm-publish-tag.yml` runs the same check). Dispatch it before
tagging (`gh workflow run regression.yml --ref main`) and check that the run's
headSha is the release commit (`gh run list --workflow=regression.yml --limit 1
--json headSha,conclusion`). The newest run
on the commit counts: a missing, running or red one refuses the release, also when
an earlier run was green (a nightly can land on the same commit after yours). Fix
or re-run it on that commit, then re-run the release. Prerelease tags (with an
underscore, `vX.Y.Z_<sha>`) are not gated.

Releases are tag-triggered. Pushing a `v*` tag kicks off the `release` job
in `.github/workflows/ci.yml`, which builds the binaries and creates the
GitHub release.

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

## 4. Wait for CI

```bash
gh run list --workflow=ci.yml --branch vX.Y.Z --limit 3
```

Wait until it shows `completed / success`. A tag build runs the full test
lane (every test file, all 3 OS). Tag only a main commit whose own push
run, also the full lane, is green.

## 5. Clean up the release notes

`generate_release_notes: true` makes GitHub auto-write draft notes from the
raw commit log the moment the release is created. Those are a placeholder,
not the final notes -- always replace them with a short, human-written
summary:

```bash
gh release view vX.Y.Z                 # see the auto-generated draft
gh release edit vX.Y.Z --notes "..."   # replace with a clean summary
```

Keep the summary short: what changed and why, and in agreement with the
`CHANGELOG.md` section (fix the CHANGELOG in a PR to main if the notes change
after tagging). It's fine to leave GitHub's
"Full Changelog" link at the bottom for anyone who wants the raw commit diff.

## 6. Pin the new release as the upgrade baseline

The nightly install/upgrade proof (`regression.yml`) starts its upgrade
passes from the newest baseline in `tests/integration/fresh-install/pins.json`
and reports INCONCLUSIVE once a newer release exists. Add the new release
there (its installer digests from
`gh api repos/Apra-Labs/apra-fleet/releases/tags/vX.Y.Z --jq '.assets[] | "\(.name) \(.digest)"'`)
in a PR to main.

## 7. Move main to the next patch version

Right after the tag, bump `package.json`, `package-lock.json` and
`version.json` on main to the next patch (X.Y.Z+1) in a PR. Main pushes
publish prereleases named `v<version.json>_<sha>`; without the bump they are
labelled with the version just released.

## 8. Announce the release in Discussions

Post two discussions in the **Announcements** category, modelled on the
previous release's pair:

- **`Apra Fleet X.Y.Z -- what changes and how to upgrade`**: for users on
  the previous release. Numbered upgrade steps first (every required action:
  stopping sprints/supervisor, re-provisioning, API or config changes), then
  one section per user-visible change.
- **`Apra Fleet X.Y.Z is released`**: short. Links the release page and the
  npm command, lists what is new, and links the upgrade post.

Then add both links to the top of the release list in the pinned FAQ Index
discussion (`FAQ Index -- Start Here`).

The owner approves both drafts before they are posted. The release is not
done until this step is.

Done.
