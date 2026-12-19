import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
// @ts-expect-error -- plain .mjs helper
import { checkDispatchable, DISPATCH_ALLOWLIST, HOSTED_LABELS } from '../scripts/ci/main-guard-dispatch-gate.mjs';

// main-guard dispatches a failed nightly on the autofix branch, whose code is
// agent-written and unreviewed. The gate fails closed: only allowlisted files
// whose default-branch copy parses into a recognised read-only, hosted,
// secret-free shape are dispatched.

const NAME = 'regression.yml';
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
      - uses: actions/checkout@v5
      - run: npm test
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;
const check = (text: string, file = NAME) => checkDispatchable(text, file);
const refused = (text: string, reason: RegExp, file = NAME) => {
  const r = check(text, file);
  expect(r.ok).toBe(false);
  expect(r.reasons.join('; ')).toMatch(reason);
};
const withJob = (job: string) => base.replace(/jobs:\n[\s\S]*$/, `jobs:\n${job}`);

describe('main-guard dispatch gate', () => {
  it('allows a read-only, secret-free, hosted workflow on the allowlist (GITHUB_TOKEN is fine)', () => {
    expect(check(base)).toEqual({ ok: true, reasons: [] });
  });

  it('refuses every file not on the allowlist, however harmless', () => {
    refused(base, /not on the dispatch allowlist/, 'harmless.yml');
    expect(DISPATCH_ALLOWLIST).toEqual(['regression.yml', 'regression-nightly.yml', 'macos-arm-nightly.yml']);
  });

  it('refuses unparseable or unrecognised files', () => {
    refused('on: [\n  : :', /does not parse/);
    refused('name: x\non: workflow_dispatch\npermissions: {}\n', /no recognisable jobs/);
    refused(`${base}permissions:\n  contents: read\n`, /does not parse/); // duplicate key
  });

  it('refuses a workflow without a workflow_dispatch trigger, and accepts its flow forms', () => {
    refused(base.replace('  workflow_dispatch:\n', ''), /no workflow_dispatch/);
    expect(check(base.replace(/on:\n[\s\S]*?permissions:/, 'on: [schedule, workflow_dispatch]\npermissions:')).ok).toBe(true);
    expect(check(base.replace('  workflow_dispatch:', "  'workflow_dispatch':")).ok).toBe(true);
  });

  it('refuses the whole secrets context, also via toJSON(secrets), computed names and inherit', () => {
    refused(base.replace('secrets.GITHUB_TOKEN', 'secrets.NPM_TOKEN'), /secrets context/);
    refused(base.replace('secrets.GITHUB_TOKEN', 'toJSON(secrets)'), /secrets context/);
    refused(base.replace('secrets.GITHUB_TOKEN', "secrets['NPM_TOKEN']"), /secrets context/);
    refused(withJob('  r:\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n'), /secrets context/);
  });

  it('refuses secrets and vars hidden by YAML escapes (checked on decoded scalars and keys)', () => {
    const run = (expr: string) => base.replace('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}', `GH_TOKEN: "${expr}"`);
    // \u0073ecrets decodes to secrets; the raw text never says it.
    expect(check(run('${{ toJSON(\\u0073ecrets) }}'))).toEqual({ ok: false, reasons: ['it references the secrets context'] });
    expect(check(run('${{ toJSON(\\x76ars) }}'))).toEqual({ ok: false, reasons: ['it references the vars context'] });
    // An escaped line break inside a double-quoted scalar joins the halves.
    expect(check(run('${{ toJSON(sec\\\n            rets) }}'))).toEqual({ ok: false, reasons: ['it references the secrets context'] });
    expect(check(run('${{ va\\\n            rs.X }}'))).toEqual({ ok: false, reasons: ['it references the vars context'] });
    // In a key too.
    expect(check(base.replace('          GH_TOKEN:', '          "\\u0073ecrets": x\n          GH_TOKEN:')).ok).toBe(false);
  });

  it('refuses the vars context', () => {
    refused(base.replace('secrets.GITHUB_TOKEN', 'vars.API_URL'), /vars context/);
    refused(base.replace('secrets.GITHUB_TOKEN', 'toJSON(vars)'), /vars context/);
  });

  it('refuses reusable workflows, local or remote, at job or step level', () => {
    refused(withJob('  r:\n    uses: ./.github/workflows/fleet-e2e.yml\n'), /reusable workflow/);
    refused(withJob('  r:\n    uses: some-org/some-repo/.github/workflows/e.yml@v1\n'), /reusable workflow/);
    refused(base.replace('actions/checkout@v5', './.github/workflows/e.yml'), /uses a workflow file/);
  });

  it('refuses custom (self-hosted) labels, expressions, runner groups and lists with any of them', () => {
    refused(base.replace('runs-on: ubuntu-latest', 'runs-on: fleet-linux'), /not a GitHub-hosted label: fleet-linux/);
    refused(base.replace('runs-on: ubuntu-latest', 'runs-on: [self-hosted, linux]'), /non-GitHub-hosted/);
    refused(base.replace('runs-on: ubuntu-latest', 'runs-on: ${{ vars.RUNNER }}'), /vars context|not a GitHub-hosted/);
    refused(base.replace('runs-on: ubuntu-latest', 'runs-on: ${{ github.event.inputs.r }}'), /not a GitHub-hosted/);
    refused(base.replace('runs-on: ubuntu-latest', 'runs-on:\n      group: fleet\n      labels: [linux]'), /runs-on is missing or not/);
    refused(base.replace('runs-on: ubuntu-latest', 'runs-on: [ubuntu-latest, fleet-linux]'), /fleet-linux/);
  });

  it('accepts only exact GitHub-hosted labels, not look-alike custom labels', () => {
    for (const l of ['ubuntu-gpu', 'macos-fleet', 'windows-build', 'ubuntu-latest-gpu', 'Ubuntu-latest']) {
      refused(base.replace('runs-on: ubuntu-latest', `runs-on: ${l}`), new RegExp(`not a GitHub-hosted label: ${l}`));
    }
    for (const l of ['ubuntu-latest', 'windows-latest', 'macos-latest', 'windows-2022', 'macos-15', 'macos-15-intel', 'ubuntu-24.04-arm']) {
      expect(HOSTED_LABELS).toContain(l);
      expect(check(base.replace('runs-on: ubuntu-latest', `runs-on: ${l}`)).ok, l).toBe(true);
    }
  });

  it('resolves a matrix runs-on and refuses a non-hosted matrix value, including in include:', () => {
    const matrix = (m: string) => base.replace('    runs-on: ubuntu-latest\n', `    strategy:\n      matrix:\n${m}    runs-on: \${{ matrix.os }}\n`);
    expect(check(matrix('        os: [ubuntu-latest, windows-2022, macos-15]\n')).ok).toBe(true);
    refused(matrix('        os: [ubuntu-latest, fleet-windows]\n'), /fleet-windows/);
    refused(matrix('        os: [ubuntu-latest]\n        include:\n          - os: fleet-macos\n'), /fleet-macos/);
    refused(matrix('        os: ${{ fromJSON(github.event.inputs.m) }}\n'), /not a literal list/);
    refused(base.replace('    runs-on: ubuntu-latest\n', '    strategy:\n      matrix: ${{ fromJSON(x) }}\n    runs-on: ${{ matrix.os }}\n'), /not a literal mapping/);
  });

  it('requires a read-only top-level permissions block in any YAML form', () => {
    refused(base.replace('permissions:\n  contents: read\n', ''), /no top-level permissions/);
    refused(base.replace('permissions:\n  contents: read\n', 'permissions: { contents: write }\n'), /contents: write/);
    refused(base.replace('  contents: read\n', "  contents: 'write'\n"), /contents: write/);
    refused(base.replace('permissions:\n  contents: read\n', 'permissions: write-all\n'), /not a mapping/);
    refused(base.replace('permissions:\n  contents: read\n', 'permissions: read-all\n'), /not a mapping/);
    expect(check(base.replace('permissions:\n  contents: read\n', 'permissions: {}\n')).ok).toBe(true);
  });

  it('refuses job permissions that are anything but read or none', () => {
    refused(base.replace('    runs-on: ubuntu-latest\n', '    permissions:\n      pull-requests: write\n    runs-on: ubuntu-latest\n'), /job t permissions grant more than read/);
    refused(base.replace('    runs-on: ubuntu-latest\n', '    permissions: write-all\n    runs-on: ubuntu-latest\n'), /job t permissions are not a mapping/);
  });

  it('refuses an environment key in any form, and id-token', () => {
    refused(base.replace('    runs-on: ubuntu-latest\n', '    environment: prod\n    runs-on: ubuntu-latest\n'), /environment/);
    refused(base.replace('    runs-on: ubuntu-latest\n', "    'environment': prod\n    runs-on: ubuntu-latest\n"), /environment/);
    refused(withJob('  t: { runs-on: ubuntu-latest, environment: prod, steps: [ { run: x } ] }\n'), /environment/);
  });

  it('scans every line of a decoded multi-line string, # lines included', () => {
    const probe = base.replace('      - run: npm test\n', "      - run: |\n          echo \"${{ format('{0}{1}', '\n          #', toJSON(secrets)) }}\"\n")
      .replace('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}', 'X: y').replace('        env:\n          X: y\n', '');
    expect(check(probe)).toEqual({ ok: false, reasons: ['it references the secrets context'] });
  });

  it('raw-text rule alone: refuses an expression in a YAML comment line, which no parsed scalar holds', () => {
    expect(check(`# \${{ toJSON(secrets) }}\n${base}`)).toEqual({ ok: false, reasons: ['it references the secrets context'] });
    expect(check(`# \${{ id-token }}\n${base}`)).toEqual({ ok: false, reasons: ['it mentions id-token'] });
  });

  it('decoded-scalar rule alone: refuses an id-token key the raw text cannot see', () => {
    // A YAML escape hides the text; only the decoded key holds it.
    const r = check(base.replace('      - run: npm test\n', '      - uses: actions/x@v1\n        with:\n          "id\\u002Dtoken": none\n      - run: npm test\n'));
    expect(r).toEqual({ ok: false, reasons: ['it mentions id-token'] });
  });

  it('refuses a step whose uses is not a literal string', () => {
    const r = check(base.replace('- uses: actions/checkout@v5', '- uses: [actions/checkout@v5]'));
    expect(r).toEqual({ ok: false, reasons: ['job t has a step with a non-literal uses'] });
  });

  it('ignores plain comments but not an expression GitHub would expand inside one', () => {
    expect(check(`# no secrets or vars here, ever\n${base}`).ok).toBe(true);
    refused(base.replace('      - run: npm test\n', '      - run: |\n          # ${{ secrets.NPM_TOKEN }}\n          npm test\n'), /secrets context/);
  });

  it('accepts the three watched nightlies and refuses the secret-bearing e2e workflows even if renamed', () => {
    const read = (f: string) => fs.readFileSync(`.github/workflows/${f}`, 'utf8');
    for (const f of DISPATCH_ALLOWLIST) expect(check(read(f), f), f).toEqual({ ok: true, reasons: [] });
    for (const f of ['fleet-e2e.yml', 'pm-e2e.yml', 'fleet-lite-e2e.yml', 'ci.yml']) {
      expect(check(read(f), f).ok, f).toBe(false);
      // The structural checks refuse them too, not only the allowlist.
      expect(check(read(f), NAME).ok, `${f} as ${NAME}`).toBe(false);
    }
  });
});
