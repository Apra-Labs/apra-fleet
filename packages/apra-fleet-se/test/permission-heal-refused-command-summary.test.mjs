// A refused shell command is named in permission-heal log and reason text by
// a ONE-LINE, masked summary: its first line (cut to a fixed length) plus a
// "(+N more lines, M chars)" marker, with token-shaped values masked. A
// multi-line heredoc must never be dumped whole into the sprint log (which the
// supervisor dashboard also serves). Grant matching still uses the full call.
// Every secret-looking value here is fake and built at runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentDispatchError } from '@apralabs/apra-fleet-workflow';

import { dispatchRole } from '../fleet-sprint/dispatch-role.mjs';
import { MemberPermissionDeniedError } from '../fleet-sprint/errors.mjs';
import { createPermissionDenialHeal, summarizeRefusedTarget, REFUSED_CALL_SCAN_MAX, REFUSED_CALL_SUMMARY_MAX } from '../fleet-sprint/member-provisioning.mjs';
import { redactTokenShaped, prResponseExcerpt } from '../fleet-sprint/vcs-providers/index.mjs';
import { createRecordingCtx, ROLE_CALL_OPTS, BINDINGS } from './helpers/dispatch-role-harness.mjs';

const FAKE_BEARER = 'Fk' + 'x9Q'.repeat(12);
const FAKE_PASSWORD = 'not' + 'Real' + '7'.repeat(10);
const FIRST_LINE = `curl -s -H "Authorization: Bearer ${FAKE_BEARER}" https://example.invalid/upload --data-binary @- <<'EOF'`;
const LATER_LINES = [
    'import sys',
    `password=${FAKE_PASSWORD}`,
    'src = open("lib/module.py").read()',
    ...Array.from({ length: 40 }, (_, i) => `src = src.replace("old_${i}", "new_${i}")`),
    'EOF',
];
// CRLF on purpose: line endings are normalized before counting.
const HEREDOC = [FIRST_LINE, ...LATER_LINES].join('\r\n');
const MORE = `(+${LATER_LINES.length} more lines, ${HEREDOC.replace(/\r\n/g, '\n').length} chars)`;

const POLICY = ['Read', 'Bash(git:*)', 'Bash(python3:*)'];
function fakeFleet() {
    const calls = [];
    const callTool = async (name, args) => {
        calls.push({ name, args });
        if (args.dry_run) return { content: [{ type: 'text', text: JSON.stringify({ dry_run: true, mode: args.role, stacks: [], allow: POLICY }) }] };
        return { content: [{ type: 'text', text: args.grant ? `Granted ${args.grant.length} permissions` : 'Permissions composed' }] };
    };
    return { calls, callTool };
}

const denialOf = (target, suggestedGrants = []) => ({
    actions: ['Bash'],
    denials: [{ action: 'Bash', target, suggestedGrants }],
    suggestedGrants,
    hint: 'refused',
    signals: ['result_json'],
    permissionMode: 'acceptEdits',
    healable: true,
});

/** The summary properties every log/reason/message text must have. */
function assertSummarized(text, label) {
    assert.ok(!/[\r\n]/.test(text), `${label} is a single line: ${JSON.stringify(text)}`);
    assert.ok(text.includes('curl -s -H "Authorization: ***" https://example.invalid/upload'), `${label} keeps the first line, masked: ${text}`);
    assert.ok(text.includes(MORE), `${label} carries the dropped-lines marker ${MORE}: ${text}`);
    for (const later of ['import sys', 'lib/module.py', 'old_39']) {
        assert.ok(!text.includes(later), `${label} must not contain a later line (${later}): ${text}`);
    }
    assert.ok(!text.includes(FAKE_BEARER), `${label} masks the bearer value: ${text}`);
    assert.ok(!text.includes(FAKE_PASSWORD), `${label} never carries the later-line secret: ${text}`);
}

test('not healed (no_progress): a refused multi-line heredoc is logged as one masked line', async () => {
    const fleet = fakeFleet();
    const logs = [];
    const heal = createPermissionDenialHeal({ callTool: fleet.callTool, memberRoles: () => ['doer'], log: (l) => logs.push(l) });
    const res = await heal({ member: 'dev', role: 'doer', denial: denialOf(HEREDOC) });
    assert.equal(res.healed, false);
    assert.equal(res.step, 'no_progress');
    assert.match(res.reason, /no compose_permissions grant maps to Bash "/);
    const line = logs.find((l) => l.includes('[permission-heal]') && l.includes('not healed (no_progress)'));
    assert.ok(line, logs.join('\n'));
    assertSummarized(line, 'log line');
    assertSummarized(res.reason, 'reason');
});

test('a long single-line command is cut with the marker; a short one is unchanged', async () => {
    const logs = [];
    const heal = createPermissionDenialHeal({ callTool: fakeFleet().callTool, memberRoles: () => ['doer'], log: (l) => logs.push(l) });
    const long = `git log --format=%H ${'a/b/'.repeat(60)} | sh`;
    await heal({ member: 'dev', role: 'doer', denial: denialOf(long) });
    const cut = logs.find((l) => l.includes('not healed'));
    assert.ok(cut.includes(`(+0 more lines, ${long.length} chars)`), cut);
    assert.ok(!cut.includes(long), cut);
    logs.length = 0;
    await heal({ member: 'dev', role: 'doer', denial: denialOf('git log | sh') });
    assert.ok(logs.some((l) => l.includes('Bash "git log | sh"') && !l.includes('more lines')), logs.join('\n'));
});

test('grant matching still uses the full command: the landed grant covers the full refused heredoc', async () => {
    const fleet = fakeFleet();
    const logs = [];
    const heal = createPermissionDenialHeal({ callTool: fleet.callTool, memberRoles: () => ['doer'], log: (l) => logs.push(l) });
    const target = `python3 - <<'EOF'\nimport sys\npassword=${FAKE_PASSWORD}\nEOF`;
    const first = await heal({ member: 'dev', role: 'doer', denial: denialOf(target, ['Bash(python3:*)']) });
    assert.equal(first.healed, true);
    assert.deepEqual(first.grants, ['Bash(python3:*)']);
    const again = await heal({ member: 'dev', role: 'doer', denial: denialOf(target, ['Bash(python3:*)']) });
    assert.equal(again.step, 'no_progress');
    assert.match(again.reason, /was refused again after Bash\(python3:\*\) was granted/);
    for (const l of logs) {
        assert.ok(!/[\r\n]/.test(l), l);
        assert.ok(!l.includes(FAKE_PASSWORD), l);
    }
});

test('the dispatch failure message names the refused call by its summary; its actions keep the full call', async () => {
    const { ctx } = createRecordingCtx({
        responses: [new AgentDispatchError('[Workflow Error] Agent dispatch failed (permission_denied): denied', {
            details: { reason: 'permission_denied', member: 'dev', permissionDenied: denialOf(HEREDOC) },
        })],
        members: { 'plan-reviewer': 'dev' },
    });
    await assert.rejects(dispatchRole(ctx, 'plan-reviewer', { bindings: BINDINGS, ...ROLE_CALL_OPTS['plan-reviewer'] }), (err) => {
        assert.ok(err instanceof MemberPermissionDeniedError, String(err));
        assertSummarized(err.message, 'error message');
        assert.deepEqual(err.actions, [`Bash "${HEREDOC}"`]);
        return true;
    });
});

// Fake values only, built at runtime so no literal credential is committed.
const FAKE = 'fk' + 'Val' + '42'.repeat(3);

test('command-shaped credentials on the first line are masked', () => {
    const cases = [
        [`GITHUB_TOKEN=${FAKE} gh pr list`, 'GITHUB_TOKEN=*** gh pr list'],
        [`AWS_SECRET_ACCESS_KEY=${FAKE} aws s3 ls`, 'AWS_SECRET_ACCESS_KEY=*** aws s3 ls'],
        [`DB_PASSWORD=${FAKE} ./migrate`, 'DB_PASSWORD=*** ./migrate'],
        [`MY_API_KEY=${FAKE} node run.js`, 'MY_API_KEY=*** node run.js'],
        [`export PASSWORD="${FAKE} x" && make`, 'export PASSWORD=*** && make'],
        [`run token='${FAKE}' now`, 'run token=*** now'],
        [`mysql --password ${FAKE} db`, 'mysql --password *** db'],
        [`mysql --password=${FAKE} db`, 'mysql --password=*** db'],
        [`tool --token ${FAKE} go`, 'tool --token *** go'],
        [`curl -u someuser:${FAKE} https://example.invalid/x`, 'curl -u someuser:*** https://example.invalid/x'],
        [`curl -H "X-Api-Key: ${FAKE}" https://example.invalid/x`, 'curl -H "X-Api-Key: ***" https://example.invalid/x'],
        [`curl -H "Private-Token: ${FAKE}" https://example.invalid/x`, 'curl -H "Private-Token: ***" https://example.invalid/x'],
        [`curl -H "Authorization: token ${FAKE}" https://example.invalid/x`, 'curl -H "Authorization: ***" https://example.invalid/x'],
    ];
    for (const [cmd, want] of cases) {
        const got = summarizeRefusedTarget(cmd);
        assert.equal(got, want, cmd);
        assert.ok(!got.includes(FAKE), got);
    }
    // Plain commands are untouched.
    for (const cmd of ['git push -u origin HEAD:refs/heads/x', 'npm test -- --grep token', 'echo PWD is set']) {
        assert.equal(summarizeRefusedTarget(cmd), cmd);
    }
});

test('the PR-excerpt masker keeps its behaviour', () => {
    // redactCommandSecrets is a separate rule; redactTokenShaped and
    // prResponseExcerpt do not gain the command-shaped patterns.
    assert.equal(redactTokenShaped(`GITHUB_TOKEN=${FAKE}`), `GITHUB_TOKEN=${FAKE}`);
    assert.equal(prResponseExcerpt(`password=${FAKE} ok`), 'password=*** ok');
});

test('a long adversarial line is summarized fast (large inputs: test/slow)', () => {
    const lines = [
        'A_'.repeat(10000) + '=',
        'X-' + 'a-'.repeat(10000) + ':',
        '-u ' + 'a'.repeat(20000),
        '--password'.repeat(2000),
        'Token'.repeat(4000) + '=',
    ];
    for (const line of lines) {
        const t0 = Date.now();
        const got = summarizeRefusedTarget(line);
        const ms = Date.now() - t0;
        assert.ok(ms < 250, `took ${ms}ms on a ${line.length}-char line`);
        assert.ok(got.length < 220 && !/[\r\n]/.test(got), got.slice(0, 240));
    }
});

test('an empty first line: the first non-empty line names the call', () => {
    assert.equal(summarizeRefusedTarget('\r\n  \nnpm test\nnpm run lint'), 'npm test (+3 more lines, 25 chars)');
});

test('a trailing newline is not an extra line; one dropped line is singular', () => {
    assert.equal(summarizeRefusedTarget('git log\n'), 'git log');
    assert.equal(summarizeRefusedTarget('git log\r\n\r\n'), 'git log');
    assert.equal(summarizeRefusedTarget('git log\ngit status'), 'git log (+1 more line, 18 chars)');
});

test('grant rules are shown as is, not masked; an exact-command rule is summarized', async () => {
    const longName = 'build' + 'Target'.repeat(6);
    const grant = `Bash(npm run ${longName}:*)`;
    const callTool = async (name, args) => {
        if (args.dry_run) return { content: [{ type: 'text', text: JSON.stringify({ dry_run: true, mode: args.role, stacks: [], allow: ['Bash(npm:*)'] }) }] };
        return { content: [{ type: 'text', text: 'ok' }] };
    };
    const logs = [];
    const heal = createPermissionDenialHeal({ callTool, memberRoles: () => ['doer'], log: (l) => logs.push(l) });
    const res = await heal({ member: 'dev', role: 'doer', denial: denialOf(`npm run ${longName}`, [grant]) });
    assert.equal(res.healed, true);
    assert.ok(logs.some((l) => l.includes(`granted ${grant}`)), logs.join('\n'));

    const exact = `Bash(python3 - <<'EOF'\npassword=${FAKE}\nEOF)`;
    const heal2 = createPermissionDenialHeal({ callTool: async (n, a) => (a.dry_run
        ? { content: [{ type: 'text', text: JSON.stringify({ dry_run: true, mode: a.role, stacks: [], allow: ['Read'] }) }] }
        : { content: [{ type: 'text', text: 'ok' }] }), memberRoles: () => ['doer'] });
    const out = await heal2({ member: 'dev', role: 'doer', denial: denialOf(`python3 - <<'EOF'\npassword=${FAKE}\nEOF`, [exact]) });
    assert.equal(out.step, 'no_progress');
    assert.deepEqual(out.rejectedGrants, [exact], 'the machine value keeps the full rule');
    assert.ok(!/[\r\n]/.test(out.reason) && !out.reason.includes(FAKE), out.reason);
    assert.ok(out.reason.includes('(+2 more lines,'), out.reason);
});

test('an unclosed quoted secret is masked to the end: cut by the scan cap, or running onto later lines', () => {
    // A masked opaque run before the value keeps it inside the shown 160 chars.
    const w = 'w' + '1';
    const capped = 'A1'.repeat((REFUSED_CALL_SCAN_MAX - 60) / 2) + ' PASSWORD="' + `${w} `.repeat(60) + '" tail';
    const a = summarizeRefusedTarget(capped);
    assert.ok(a.includes('PASSWORD=***'), a);
    assert.ok(!a.includes(`${w} ${w}`), a);
    const flag = 'A1'.repeat((REFUSED_CALL_SCAN_MAX - 60) / 2) + " --token '" + `${w} `.repeat(60) + "' tail";
    const b = summarizeRefusedTarget(flag);
    assert.ok(b.includes('--token ***') && !b.includes(`${w} ${w}`), b);

    const head = 'ab' + 'c';
    const multi = summarizeRefusedTarget(`export PASSWORD="${head}\ndef"`);
    assert.equal(multi, 'export PASSWORD=*** (+1 more line, 25 chars)');
    const single = summarizeRefusedTarget(`run --password '${head}\nrest'`);
    assert.ok(single.startsWith('run --password ***') && !single.includes(head), single);
    const user = summarizeRefusedTarget(`curl -u "someuser:${head} x\nmore"`);
    assert.ok(user.startsWith('curl -u "someuser:***"') && !user.includes(head), user);
    const user2 = summarizeRefusedTarget(`curl -u 'someuser:${head} x' https://example.invalid/x`);
    assert.equal(user2, "curl -u 'someuser:***' https://example.invalid/x");
    // Many unclosed openers stay fast.
    const t0 = Date.now();
    summarizeRefusedTarget('PASSWORD="'.repeat(400) + '--token \''.repeat(400));
    assert.ok(Date.now() - t0 < 250);
});

test('the masking window is small, and no secret fragment survives at its edge or at the shown cut', () => {
    assert.ok(REFUSED_CALL_SCAN_MAX <= 1024 && REFUSED_CALL_SCAN_MAX > REFUSED_CALL_SUMMARY_MAX + 64);
    const tok = 'gh' + 'p_' + 'Zq7'.repeat(12);
    // Straddling the window edge: the partial token is dropped with its word.
    const edge = 'ab '.repeat(Math.floor((REFUSED_CALL_SCAN_MAX - 10) / 3)) + tok + ' tail';
    const a = summarizeRefusedTarget(edge);
    assert.ok(!a.includes('Zq7'), a);
    assert.ok(a.includes(`(+0 more lines, ${edge.length} chars)`), a);
    // Straddling the 160-char cut: masked whole before the cut.
    const cut = 'cd '.repeat(50) + tok + ' ' + 'ef '.repeat(100);
    const b = summarizeRefusedTarget(cut);
    assert.ok(!b.includes('Zq7') && b.includes('***'), b);
});

test('a long hyphenated id or name stays readable; a long opaque key is masked', () => {
    const id = 'proj-mock-sprint-planreviewpermhealfail-1791277595719-598083-nfw';
    assert.equal(summarizeRefusedTarget(`bd show ${id}`), `bd show ${id}`);
    const name = 'run_the_full_integration_suite_for_every_target';
    assert.equal(summarizeRefusedTarget(`npm run ${name}`), `npm run ${name}`);
    const key = 'Q7' + 'mZ4'.repeat(12);
    assert.equal(summarizeRefusedTarget(`tool --key ${key} go`), 'tool --key *** go');
});

test('a bare positional key is masked whatever its shape; lower-case ids and names stay readable', () => {
    // Fake mixed-case base64url bodies, built at runtime.
    const body = (n) => Array.from({ length: n }, (_, i) => 'aB3-xY7_qW9zK2'[i % 14]).join('');
    const keys = {
        'sk-ant style': 'sk-' + 'ant-' + 'api03-' + body(95),
        'sk-proj style': 'sk-' + 'proj-' + body(156),
        'AIza style': 'AI' + 'za' + body(35),
        'hyphenated 12-12-12': 'qELqEiAv8lP9-liLHokENS4B-qJGpBg3ShGC',
        'AWS key id': 'AK' + 'IA' + 'Q7ZX4M2PLK9RTE3W',
    };
    for (const [shape, key] of Object.entries(keys)) {
        const got = summarizeRefusedTarget(`mytool deploy ${key} --verbose`);
        assert.equal(got, 'mytool deploy *** --verbose', shape);
    }
    for (const plain of [
        'bd show proj-mock-sprint-planreviewpermhealfail-1791277595719-598083-nfw',
        'npm run run_the_full_integration_suite_for_every_target',
        'git checkout feat/add-the-refused-command-summary-to-logs',
    ]) {
        assert.equal(summarizeRefusedTarget(plain), plain);
    }
});
