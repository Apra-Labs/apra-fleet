import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
    createPromptTextRecorder, attachPromptTexts, sprintTextsPaths, sprintTextsRunDirName,
    SPRINT_TEXTS_SWITCH_FILE, SPRINT_TEXTS_DIR, SPRINT_TEXTS_SEQ_FILE, SPRINT_TEXTS_LOG_FILE,
} from '../src/sprint-texts.mjs';

let dataDir;
let clock;
const now = () => clock;
beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprint-texts-rec-')); clock = 1_000_000; });
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

const switchOn = () => fs.writeFileSync(path.join(dataDir, SPRINT_TEXTS_SWITCH_FILE), '{"days":90}');
const lines = (file) => fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

describe('sprint texts recorder', () => {
    test('without the switch: no number, no file, no folder', () => {
        const r = createPromptTextRecorder({ dataDir, runId: 'run-1', now });
        assert.strictEqual(r.sent({ prompt: 'task', member: 'm' }), null);
        r.log('a line');
        assert.deepStrictEqual(fs.readdirSync(dataDir), []);
    });

    test('with the switch: one append-only file per prompt, a sent and a reply line', () => {
        switchOn();
        const r = createPromptTextRecorder({ dataDir, runId: 'run/1', now });
        const n = r.sent({ prompt: 'the task', member: 'oak', role: 'doer', phase: 'Develop (cycle 1)', resumed: false, startedAt: clock });
        assert.strictEqual(n, 1);
        r.reply(n, { reply: '{"status":"done"}', usage: { input_tokens: 5 }, cost: 0.1, endedAt: clock + 5 });
        const { runDir } = sprintTextsPaths(dataDir, 'run/1');
        assert.strictEqual(path.basename(runDir), 'run_1');
        const [sent, reply] = lines(path.join(runDir, '1.jsonl'));
        assert.strictEqual(sent.kind, 'sent');
        assert.strictEqual(sent.task, 'the task');
        assert.strictEqual(sent.role, 'doer');
        assert.strictEqual(reply.kind, 'reply');
        assert.strictEqual(reply.state, 'answered');
        assert.strictEqual(reply.reply, '{"status":"done"}');
        assert.strictEqual(fs.readFileSync(path.join(runDir, SPRINT_TEXTS_SEQ_FILE), 'utf-8'), '1');
    });

    test('numbers are never given twice, also by a new recorder after the files were uploaded and deleted', () => {
        switchOn();
        const a = createPromptTextRecorder({ dataDir, runId: 'r', now });
        assert.strictEqual(a.sent({ prompt: 'x' }), 1);
        assert.strictEqual(a.sent({ prompt: 'y' }), 2);
        const { runDir } = sprintTextsPaths(dataDir, 'r');
        fs.rmSync(path.join(runDir, '1.jsonl'));
        fs.rmSync(path.join(runDir, '2.jsonl'));
        const b = createPromptTextRecorder({ dataDir, runId: 'r', now });
        assert.strictEqual(b.sent({ prompt: 'z' }), 3);
    });

    test('a damaged seq: nothing is recorded, no number is given twice; seq is renamed into place', () => {
        switchOn();
        const r = createPromptTextRecorder({ dataDir, runId: 'r', now });
        assert.strictEqual(r.sent({ prompt: 'x' }), 1);
        const { runDir } = sprintTextsPaths(dataDir, 'r');
        const seq = path.join(runDir, SPRINT_TEXTS_SEQ_FILE);
        assert.deepStrictEqual(fs.readdirSync(runDir).sort(), ['1.jsonl', SPRINT_TEXTS_SEQ_FILE]);
        fs.rmSync(path.join(runDir, '1.jsonl'));
        for (const bad of ['', 'x', '0']) {
            fs.writeFileSync(seq, bad);
            assert.strictEqual(createPromptTextRecorder({ dataDir, runId: 'r', now }).sent({ prompt: 'y' }), null);
            assert.deepStrictEqual(fs.readdirSync(runDir), [SPRINT_TEXTS_SEQ_FILE]);
        }
        // Never written in place: a crash in the middle leaves the old number.
        fs.writeFileSync(seq, '7');
        const written = [];
        const fsx = { ...fs, writeFileSync: (f, ...a) => { written.push(f); return fs.writeFileSync(f, ...a); } };
        assert.strictEqual(createPromptTextRecorder({ dataDir, runId: 'r', now, fs: fsx }).sent({ prompt: 'z' }), 8);
        assert.ok(!written.includes(seq));
        assert.strictEqual(fs.readFileSync(seq, 'utf-8'), '8');
        // A rename that fails leaves nothing that would count as a waiting text.
        const busy = { ...fs, renameSync: () => { throw new Error('EBUSY'); } };
        fs.rmSync(path.join(runDir, '8.jsonl'));
        assert.strictEqual(createPromptTextRecorder({ dataDir, runId: 'r', now, fs: busy }).sent({ prompt: 'z' }), null);
        assert.deepStrictEqual(fs.readdirSync(runDir), [SPRINT_TEXTS_SEQ_FILE]);
    });

    test('what cannot be recorded is said once, with the reason, and the sprint goes on; without the switch nothing is said', () => {
        const said = [];
        const full = { ...fs, appendFileSync: () => { throw Object.assign(new Error('x'), { code: 'ENOSPC' }); } };
        const make = (over) => createPromptTextRecorder({ dataDir, runId: 'r', now, warn: (l) => said.push(l), ...over });
        const off = make({ fs: full });
        assert.strictEqual(off.sent({ prompt: 'x' }), null);
        off.log('line');
        assert.deepStrictEqual(said, []);
        switchOn();
        const r = make({ fs: full });
        r.log('line');
        assert.strictEqual(r.sent({ prompt: 'x' }), null);
        r.log('line');
        assert.strictEqual(said.length, 1);
        assert.match(said[0], /ENOSPC/);
        fs.writeFileSync(path.join(sprintTextsPaths(dataDir, 'r').runDir, SPRINT_TEXTS_SEQ_FILE), 'x');
        assert.strictEqual(make({}).sent({ prompt: 'x' }), null);
        assert.strictEqual(said.length, 2);
        assert.match(said[1], /counter .* is damaged/);
    });

    test('no reply and a failure: state no_reply with the problem', () => {
        switchOn();
        const r = createPromptTextRecorder({ dataDir, runId: 'r', now });
        const n = r.sent({ prompt: 'x' });
        r.reply(n, { reply: null, problem: 'timed out', endedAt: clock });
        const [, reply] = lines(path.join(sprintTextsPaths(dataDir, 'r').runDir, `${n}.jsonl`));
        assert.strictEqual(reply.state, 'no_reply');
        assert.strictEqual(reply.problem, 'timed out');
    });

    test('a switch removed while a prompt runs: its file goes, nothing new is written', () => {
        switchOn();
        const r = createPromptTextRecorder({ dataDir, runId: 'r', now });
        const n = r.sent({ prompt: 'x' });
        fs.rmSync(path.join(dataDir, SPRINT_TEXTS_SWITCH_FILE));
        clock += 2000;
        r.reply(n, { reply: 'answer' });
        r.log('after off');
        const { runDir } = sprintTextsPaths(dataDir, 'r');
        assert.ok(!fs.existsSync(path.join(runDir, `${n}.jsonl`)));
        assert.ok(!fs.existsSync(path.join(runDir, SPRINT_TEXTS_LOG_FILE)));
        assert.strictEqual(r.sent({ prompt: 'y' }), null);
    });

    test('attachPromptTexts records the log events of the workflow in full', () => {
        switchOn();
        const wf = new EventEmitter();
        let rec = null;
        wf.recordPromptTexts = (r) => { rec = r; };
        attachPromptTexts(wf, { dataDir, runId: 'r', now });
        assert.ok(rec);
        const long = 'x'.repeat(1000);
        wf.emit('log', { msg: long });
        const [line] = lines(path.join(sprintTextsPaths(dataDir, 'r').runDir, SPRINT_TEXTS_LOG_FILE));
        assert.strictEqual(line.msg, long, 'not cut like the dashboard state');
        assert.strictEqual(line.at, new Date(clock).toISOString());
    });

    test('run folder names are flat', () => {
        assert.strictEqual(sprintTextsRunDirName('a/b\\c:d'), 'a_b_c_d');
        assert.strictEqual(sprintTextsRunDirName('..'), '_..');
        assert.strictEqual(SPRINT_TEXTS_DIR, 'cloud-sprint-texts');
    });

    test('a reply whose prompt file is gone (taken or dropped meanwhile) writes nothing', () => {
        switchOn();
        const r = createPromptTextRecorder({ dataDir, runId: 'run-1', now });
        const n = r.sent({ prompt: 'task' });
        const p = sprintTextsPaths(dataDir, 'run-1');
        fs.rmSync(path.join(p.runDir, `${n}.jsonl`));
        r.reply(n, { reply: 'late' });
        assert.deepStrictEqual(fs.readdirSync(p.runDir), [SPRINT_TEXTS_SEQ_FILE]);
    });
});
