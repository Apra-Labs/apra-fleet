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
import { createPermissionDenialHeal } from '../fleet-sprint/member-provisioning.mjs';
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
