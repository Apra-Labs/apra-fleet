import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileReopenFixTasks } from '../fleet-sprint/beads-transitions.mjs';
import { classifyVerifySet } from '../fleet-sprint/runner.js';

// fileReopenFixTasks: a reopened container whose children are all closed gets
// exactly one fix task carrying the reviewer's reason; a leaf, or a container
// that already has an open child, gets none. classifyVerifySet then holds the
// parent out of verify once that open child exists, and keeps a parent with
// all-closed children and no reopen verify-eligible (control).

function harness(childrenById) {
    const created = [];
    const logs = [];
    return {
        created, logs,
        run: (ids, reason = 'Rework the seam.') => fileReopenFixTasks({
            reopenedIds: ids, reasonFor: () => reason, site: 'Re-Review C1', goal: 'P1/P2',
            member: 'm', log: (m) => logs.push(m),
            command: async (cmd) => {
                const m = cmd.match(/--parent (\S+)/);
                return JSON.stringify(childrenById[m[1]] || []);
            },
            createChild: async (t) => { created.push(t); },
        }),
    };
}

test('all-closed container gets one fix task carrying the reason', async () => {
    const h = harness({ p: [{ id: 'p.1', status: 'closed' }, { id: 'p.2', status: 'closed' }] });
    const filed = await h.run(['p']);
    assert.deepEqual(filed, ['p']);
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].parentId, 'p');
    assert.equal(h.created[0].priority, 'P1');
    assert.ok(h.created[0].description.includes('Rework the seam.'));
});

test('a childless leaf gets no child (control)', async () => {
    const h = harness({});
    assert.deepEqual(await h.run(['leaf']), []);
    assert.equal(h.created.length, 0);
});

test('a container that already has an open child gets no extra child', async () => {
    const h = harness({ p: [{ id: 'p.1', status: 'closed' }, { id: 'p.2', status: 'open' }] });
    assert.deepEqual(await h.run(['p']), []);
    assert.equal(h.created.length, 0);
});

test('a failing create is non-fatal and logged', async () => {
    const logs = [];
    const filed = await fileReopenFixTasks({
        reopenedIds: ['p'], reasonFor: () => 'x', site: 'S', goal: 'P1', member: 'm', log: (m) => logs.push(m),
        command: async () => JSON.stringify([{ id: 'p.1', status: 'closed' }]),
        createChild: async () => { throw new Error('boom'); },
    });
    assert.deepEqual(filed, []);
    assert.ok(logs.some((m) => m.includes('FAILED (non-fatal)')));
});

test('classifyVerifySet: open fix child holds the reopened parent out of verify; no reopen stays eligible', () => {
    const b = (id, o = {}) => ({ id, status: 'open', parent: null, dependencies: [], issue_type: 'task', ...o });
    const control = [b('p'), b('p.1', { parent: 'p', status: 'closed' })];
    assert.deepEqual(classifyVerifySet(control, ['p']).verifyIds, ['p']);
    const withFix = [...control, b('p.2', { parent: 'p', status: 'open' })];
    assert.deepEqual(classifyVerifySet(withFix, ['p']).verifyIds, []);
});
