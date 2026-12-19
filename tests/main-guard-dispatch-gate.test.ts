import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
// @ts-expect-error -- plain .mjs helper
import { checkDispatchable } from '../scripts/ci/main-guard-dispatch-gate.mjs';

// main-guard dispatches a failed nightly on the autofix branch, whose code is
// agent-written and unreviewed. It may do that automatically only when the
// default-branch workflow exposes nothing to that code.

const base = `name: nightly
on:
  schedule:
    - cron: '0 3 * * *'
  workflow_dispatch:
permissions:
  contents: read
jobs:
  t:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;
const refused = (text: string, reason: RegExp) => {
  const r = checkDispatchable(text);
  expect(r.ok).toBe(false);
  expect(r.reasons.join('; ')).toMatch(reason);
};

describe('main-guard dispatch gate', () => {
  it('allows a read-only, secret-free workflow on hosted runners (GITHUB_TOKEN is fine)', () => {
    expect(checkDispatchable(base)).toEqual({ ok: true, reasons: [] });
  });

  it('refuses a workflow without a workflow_dispatch trigger', () => {
    refused(base.replace('  workflow_dispatch:\n', ''), /no workflow_dispatch/);
  });

  it('refuses any secret other than GITHUB_TOKEN, also by computed name', () => {
    refused(base.replace('secrets.GITHUB_TOKEN', 'secrets.NPM_TOKEN'), /uses secrets: NPM_TOKEN/);
    refused(base.replace('secrets.GITHUB_TOKEN', "secrets['NPM_TOKEN']"), /computed name/);
  });

  it('refuses secrets: inherit', () => {
    refused(`${base}  r:\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n`, /secrets: inherit/);
  });

  it('refuses a deployment environment', () => {
    refused(base.replace('    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n    environment: prod\n'), /environment/);
  });

  it('refuses an OIDC id-token', () => {
    refused(base.replace('  contents: read\n', '  contents: read\n  id-token: write\n'), /id-token/);
  });

  it('refuses any write permission, including write-all and job-level ones', () => {
    refused(base.replace('  contents: read\n', '  contents: write\n'), /write permission/);
    refused(base.replace('permissions:\n  contents: read\n', 'permissions: write-all\n'), /write permission/);
    refused(base.replace('    runs-on: ubuntu-latest\n', '    permissions:\n      pull-requests: write\n    runs-on: ubuntu-latest\n'), /write permission/);
  });

  it('refuses a self-hosted runner, also through a matrix', () => {
    refused(base.replace('runs-on: ubuntu-latest', 'runs-on: [self-hosted, linux]'), /self-hosted/);
    refused(base.replace('runs-on: ubuntu-latest', "runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: ['ubuntu-latest', 'Self-Hosted']"), /self-hosted/);
  });

  it('ignores plain comments but not an expression GitHub would expand inside one', () => {
    expect(checkDispatchable(`# needs secrets.FOO on a self-hosted runner some day\n${base}`).ok).toBe(true);
    refused(base.replace('      - run: npm test\n', '      - run: |\n          # ${{ secrets.NPM_TOKEN }}\n          npm test\n'), /NPM_TOKEN/);
  });

  it('passes the watched nightlies and refuses the secret-bearing e2e workflows of this repo', () => {
    const read = (f: string) => fs.readFileSync(`.github/workflows/${f}`, 'utf8');
    for (const f of ['regression.yml', 'regression-nightly.yml', 'macos-arm-nightly.yml']) {
      expect(checkDispatchable(read(f)), f).toEqual({ ok: true, reasons: [] });
    }
    for (const f of ['fleet-e2e.yml', 'pm-e2e.yml', 'fleet-lite-e2e.yml']) {
      expect(checkDispatchable(read(f)).ok, f).toBe(false);
    }
  });
});
