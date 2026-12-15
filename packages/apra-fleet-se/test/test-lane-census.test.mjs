import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { seFilesForLane, seTestGlobs } from '../../../scripts/test-lanes.mjs';

// The package's normal test run (`npm test` -> scripts/run-tests.mjs mock, in
// the core lane) is the only place the mock-sprint, golden-transcript and
// dispatch-pin suites run: no other test re-runs them as a nested child (see
// nested-mock-sprint-run-census.test.mjs). This static check fails if a lane
// change, a glob change or a rename would make that normal run skip any of
// them.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SE_DIR = path.join(__dirname, '..');

const MUST_RUN = [
    (f) => /^test\/mock-sprint-.*\.test\.mjs$/.test(f),
    (f) => /^test\/golden-transcript.*\.test\.mjs$/.test(f),
    (f) => f === 'test/planning-role-dispatch-pins.test.mjs',
    (f) => f === 'test/execution-role-dispatch-pins.test.mjs',
];

describe('the normal package test run still includes the suites nothing else re-runs', () => {
    const all = fs.readdirSync(path.join(SE_DIR, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => `test/${f}`);
    const mustRun = all.filter((f) => MUST_RUN.some((m) => m(f)));

    test('the guarded set is not empty', () => {
        assert.ok(mustRun.filter((f) => f.includes('mock-sprint-')).length >= 10, 'expected the mock-sprint files');
        assert.ok(mustRun.some((f) => f.includes('golden-transcript')), 'expected the golden-transcript files');
        assert.ok(mustRun.includes('test/planning-role-dispatch-pins.test.mjs'), 'expected the planning dispatch pins');
        assert.ok(mustRun.includes('test/execution-role-dispatch-pins.test.mjs'), 'expected the execution dispatch pins');
    });

    test('the core lane (every pull request) selects every one of them', () => {
        const core = new Set(seFilesForLane('core', SE_DIR));
        const missing = mustRun.filter((f) => !core.has(f));
        assert.deepEqual(missing, [], `the core lane no longer runs: ${missing.join(', ')}`);
    });

    test('npm test runs the lane selection: mock mode, no explicit file list', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(SE_DIR, 'package.json'), 'utf8'));
        assert.match(pkg.scripts.test, /scripts\/run-tests\.mjs mock$/, `package test script changed: ${pkg.scripts.test}`);
        const runner = fs.readFileSync(path.join(SE_DIR, 'scripts', 'run-tests.mjs'), 'utf8');
        assert.match(runner, /extraArgs\.length > 0 \? extraArgs : defaultFiles/, 'run-tests.mjs no longer defaults to the lane files');
        assert.match(runner, /seTestGlobs\(lane\)/, 'run-tests.mjs no longer takes its default files from the lane manifest');
        assert.match(runner, /if \(count === 0\)/, 'run-tests.mjs no longer fails a lane that selects no file');
        assert.deepEqual(seTestGlobs('full'), ['test/*.test.mjs']);
    });

    test('a golden run under CI compares, never rewrites, and CI fails on a changed fixture', () => {
        for (const f of ['golden-transcript.test.mjs', 'golden-transcript-3bead.test.mjs']) {
            const src = fs.readFileSync(path.join(SE_DIR, 'test', f), 'utf8');
            assert.match(src, /if \(UPDATE_GOLDEN && process\.env\.CI\) \{\n\s*throw new Error/, `${f} no longer refuses UPDATE_GOLDEN under CI`);
        }
        const action = fs.readFileSync(path.join(SE_DIR, '..', '..', '.github', 'actions', 'build-and-test', 'action.yml'), 'utf8');
        assert.match(action, /git status --porcelain -- "\$dir"/, 'the build-and-test action no longer checks the golden fixtures after the run');
        assert.match(action, /dir=packages\/apra-fleet-se\/test\/fixtures\/golden-transcript/);
    });
});
