// --allow-missing-members: a member the fleet does not know leaves the role
// map as well as the member list. The helper alone, and the real sprint
// process against a stub fleet server (loopback, own data directory).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createMemberLookup, createRoleMemberResolver, describeEmptiedRoles, pruneMissingRoleMembers } from '../fleet-sprint/role-members.mjs';
import { stubFleet } from './helpers/stub-fleet.mjs';
import { openFleetSession } from '../src/supervisor/fleet-members.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cli.mjs');

describe('pruneMissingRoleMembers', () => {
    const known = (m) => ['alice', 'bob'].includes(m);

    test('a missing member is never the member of a role again; an emptied role gets the default members', () => {
        const pruned = pruneMissingRoleMembers({ doer: ['ghost', 'bob'], reviewer: ['ghost'], planner: ['alice'] }, known);
        assert.deepEqual(pruned.roleMap, { doer: ['bob'], planner: ['alice'] });
        assert.deepEqual(pruned.emptied, ['reviewer']);
        const { getMembersForRole } = createRoleMemberResolver({ members: ['alice', 'bob'], roleMap: pruned.roleMap });
        for (const role of ['doer', 'reviewer', 'planner', 'harvester']) {
            assert.ok(getMembersForRole(role).length > 0, role);
            assert.ok(!getMembersForRole(role).includes('ghost'), role);
        }
        const [said] = describeEmptiedRoles({ members: ['alice', 'bob'], pruned });
        assert.equal(said.fatal, false);
        assert.match(said.sentence, /'reviewer'.*'ghost'.*'(alice|bob)'/);
    });

    test('a role that sits on a dedicated machine on purpose does not move to another one', () => {
        for (const role of ['deployer', 'integ-test-runner', 'regression-test-runner', 'backlog']) {
            const pruned = pruneMissingRoleMembers({ [role]: ['ghost'] }, known);
            const [said] = describeEmptiedRoles({ members: ['alice', 'bob'], pruned });
            assert.equal(said.fatal, true, role);
            assert.match(said.sentence, new RegExp(`'${role}'.*'ghost'`));
        }
    });

    test('a member is found by id, or by name in any letter case, as the fleet server finds it', () => {
        const find = createMemberLookup([{ id: 'id-1', name: 'Bob' }, { id: 'id-2', name: 'id-1' }, null, {}]);
        assert.deepEqual(['bob', 'BOB', 'id-1', 'id-2'].map((r) => find(r)?.id), ['id-1', 'id-1', 'id-1', 'id-2']);
        for (const ref of ['bo', 'ID-9', '', undefined, 7]) assert.equal(find(ref), undefined);
        assert.equal(createMemberLookup(undefined)('bob'), undefined);
    });

    test('without a role map, or with nothing missing, nothing changes', () => {
        assert.equal(pruneMissingRoleMembers(null, known).roleMap, null);
        assert.equal(pruneMissingRoleMembers(undefined, known).roleMap, undefined);
        const map = { doer: ['alice'], deployer: [] };
        assert.deepEqual(pruneMissingRoleMembers(map, known), { roleMap: map, removed: [], emptied: [] });
    });
});

async function freePort() {
    const server = net.createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    await new Promise((r) => server.close(r));
    return String(port);
}

async function runSprint(fleet, args) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-map-missing-'));
    fleet.publish(dir);
    const env = { ...process.env, APRA_FLEET_DATA_DIR: dir, FLEET_SE_DATA_DIR: dir, FLEET_SPRINT_FAILURE_GRACE_MS: '0', HOME: dir, USERPROFILE: dir };
    for (const k of ['APRA_FLEET_TRANSPORT', 'APRA_FLEET_SERVER_CMD', 'APRA_FLEET_SERVER_BIN', 'NODE_TEST_CONTEXT']) delete env[k];
    const child = spawn(process.execPath, [CLI, '--issue', 'toy-1', '--branch', 'feat/a', '--base', 'main', '--viewer-port', await freePort(), ...args], { env, cwd: dir });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill(), 30_000);
    const code = await new Promise((r) => child.on('close', r));
    clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    return { code, out };
}

describe('sprint process with --allow-missing-members', () => {
    test('removes the member from the role map and names who takes over', async () => {
        // Commands succeed, so the sprint gets as far as addressing its roles.
        const fleet = await stubFleet(['alice'], { exitCode: 0 });
        try {
            const { out } = await runSprint(fleet, ['--members', 'alice,ghost', '--allow-missing-members', '--role-map', JSON.stringify({ doer: ['ghost'] })]);
            assert.match(out, /removed from --role-map .*doer: ghost/, out);
            assert.match(out, /Role 'doer' has no member left: 'ghost'.* 'alice' takes over/, out);
            assert.ok(fleet.calls.some((c) => c.name === 'execute_command' && c.args.command === 'bd --version'), out + JSON.stringify(fleet.calls.map((c) => [c.name, c.args.command, c.args.member_name])));
            assert.deepEqual(fleet.calls.filter((c) => JSON.stringify(c.args).includes('ghost')), []);
        } finally { await fleet.close(); }
    });

    test('a missing backlog member still stops the sprint, before any command, and is named', async () => {
        const fleet = await stubFleet(['alice']);
        try {
            const { code, out } = await runSprint(fleet, ['--members', 'alice', '--allow-missing-members', '--role-map', JSON.stringify({ backlog: ['ghost'] })]);
            assert.equal(code, 1, out);
            assert.match(out, /Error: Role 'backlog' has no member left: 'ghost'/, out);
            assert.deepEqual(fleet.calls.filter((c) => c.name === 'execute_command'), []);
        } finally { await fleet.close(); }
    });
});

describe('sprint process: a role map entry as the fleet server accepts it', () => {
    for (const [ref, role] of [['Bob', 'reviewer'], ['id-bob', 'reviewer'], ['Bob', 'backlog'], ['id-bob', 'backlog'], ['BOB', 'deployer']]) {
        test(`${role}: ${ref} stays`, async () => {
            const fleet = await stubFleet(['alice', 'bob'], { exitCode: 0 });
            try {
                const { out } = await runSprint(fleet, ['--members', 'alice', '--allow-missing-members', '--role-map', JSON.stringify({ [role]: [ref] })]);
                assert.doesNotMatch(out, /removed from --role-map|has no member left/, out);
                assert.match(out, /Starting fleet-sprint/, out);
                // The stub stops the sprint before a deployer is addressed.
                if (role !== 'deployer') assert.ok(fleet.calls.some((c) => c.name === 'execute_command' && c.args.member_name === ref), out);
            } finally { await fleet.close(); }
        });
    }

    test('a missing deployer stops the sprint before any command', async () => {
        const fleet = await stubFleet(['alice'], { exitCode: 0 });
        try {
            const { code, out } = await runSprint(fleet, ['--members', 'alice', '--allow-missing-members', '--role-map', JSON.stringify({ deployer: ['ghost'] })]);
            assert.equal(code, 1, out);
            assert.match(out, /Error: Role 'deployer' has no member left: 'ghost'/, out);
            assert.deepEqual(fleet.calls.filter((c) => c.name === 'execute_command'), []);
        } finally { await fleet.close(); }
    });
});

describe('openFleetSession', () => {
    test('reads details and runs commands on one connection; failures are values, not crashes', async () => {
        const fleet = await stubFleet(['alice']);
        try {
            const session = await openFleetSession({ resolveConnection: async () => ({ mode: 'http', url: fleet.url }) });
            assert.deepEqual(await session.memberDetail('alice'), { name: 'alice' });
            await assert.rejects(session.memberDetail('ghost'), /Member not found/);
            const res = await session.run('alice', 'git remote get-url origin', 5);
            assert.equal(res.ok, false);
            assert.equal(res.unreachable, false, 'git answered with an exit code');
            await fleet.close();
            assert.equal((await session.run('alice', 'git remote get-url origin', 5)).unreachable, true, 'a lost connection is no answer of git');
            assert.deepEqual(fleet.calls.filter((c) => c.name === 'execute_command').at(-1).args, { command: 'git remote get-url origin', member_name: 'alice', timeout_s: 5 });
            assert.ok(fleet.calls.filter((c) => c.name === 'member_detail').every((c) => !('refresh' in c.args)));
            await session.close();
        } finally { await fleet.close(); }
    });

    test('no reachable server is an error the check turns into a warning', async () => {
        await assert.rejects(openFleetSession({ resolveConnection: async () => ({ mode: 'stdio', reason: 'none' }) }), /no reachable/);
    });
});
