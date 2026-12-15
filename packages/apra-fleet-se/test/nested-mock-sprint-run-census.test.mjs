import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { skipStringLiteral, balancedCallRange } from './helpers/balanced-call-scanner.mjs';

// =============================================================================
// CENSUS: ZERO nested re-runs of the mock-sprint suite or the golden-transcript
// suites exist anywhere under test/.
//
// THE COST THIS GUARDS. The mock-sprint files are the most expensive thing in
// the suite, and the golden-transcript files are not cheap either. `npm test`
// already runs both sets once directly (the package's own test/*.test.mjs
// glob). A gate that spawns a nested `node --test` child over either set runs
// it again, in full, inside that one `npm test` -- a duplicate of the direct
// pass that costs minutes per run and adds no coverage. At its worst this
// package paid for three mock-sprint passes and five golden-transcript passes.
//
// WHY ZERO IS SAFE. "Does the normal run still include these files?" is a
// real question, but it is answered first-hand by
// test/test-lane-census.test.mjs, which asserts the normal test run includes
// the mock-sprint, golden-transcript and dispatch-pin files. A nested re-run
// is not needed to prove that, and it never proved it well: it only showed
// the files pass when spawned a second time.
//
// WHY A COMMITTED GUARD RATHER THAN A ONE-OFF GREP. A deletion is a fact about
// one commit; this is a fact that has to keep holding. Re-adding a nested pass
// looks, in review, like a perfectly reasonable "make this gate stand on its
// own" change -- which is how the package got to multiple passes in the first
// place. The census makes it fail loudly at the moment it is added, naming
// the site.
//
// WHAT THIS IS NOT. It does not forbid nested `node --test` spawns generally
// (several tests legitimately spawn a child over a small fixture file). It
// counts nested runs over the mock-sprint and golden-transcript SETS only.
// =============================================================================

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_DIR = __dirname;
const SE_DIR = path.join(__dirname, '..');

/**
 * Strips line and block comments while preserving string and template-literal
 * contents verbatim, and reports where those preserved strings ended up.
 *
 * Both halves matter here. These gate files carry long prose headers that name
 * the mock-sprint suite and quote spawn arg lists (this file included), so a
 * census over raw text would report phantom spawn sites forever. And the
 * quoted arg lists inside STRING literals -- including the ones this file's
 * own scanner-falsification case constructs -- are not calls either, so the
 * returned ranges let the scanner ignore any callee name that lives inside a
 * string. A regex-only comment stripper would additionally corrupt any string
 * containing '//', which this package's sources do have.
 *
 * @returns {{ code: string, stringRanges: Array<[number, number]> }}
 */
function stripComments(src) {
    let out = '';
    const stringRanges = [];
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (ch === '"' || ch === "'" || ch === '`') {
            const end = skipStringLiteral(src, i, ch);
            stringRanges.push([out.length, out.length + (end - i)]);
            out += src.slice(i, end + 1);
            i = end;
            continue;
        }
        if (ch === '/' && src[i + 1] === '/') {
            while (i < src.length && src[i] !== '\n') i++;
            out += '\n';
            continue;
        }
        if (ch === '/' && src[i + 1] === '*') {
            const end = src.indexOf('*/', i + 2);
            i = end === -1 ? src.length : end + 1;
            out += ' ';
            continue;
        }
        out += ch;
    }
    return { code: out, stringRanges };
}

/** Every .mjs file under test/, recursively, excluding fixtures/ (data, not code). */
function allTestSources(dir = TEST_DIR, acc = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'fixtures' || entry.name === 'node_modules') continue;
            allTestSources(full, acc);
        } else if (entry.name.endsWith('.mjs')) {
            acc.push(full);
        }
    }
    return acc;
}

// Anything that starts a child process, plus any `runNestedSuite` wrapper a
// gate might reintroduce. A new spawn helper that matched none of these would
// slip past the census -- which is why (1b) proves on synthetic sources that
// every call shape these suites were ever re-run through is still detected.
const SPAWN_CALLEE = /\b(?:execFileSync|execFile|execSync|exec|spawnSync|spawn|forkSync|fork|runNestedSuite)\s*\(/g;

// The argument text must show BOTH that a `node --test` child is being
// launched AND that a guarded file set is what it is pointed at.
const LAUNCHES_NODE_TEST = /['"`]--test['"`]/;

// Spellings of each guarded set: a readdir prefix filter, a literal path or
// glob under test/, and any identifier carrying the suite name (e.g.
// `...mockSprintFiles.map(...)` or `...NESTED_GOLDEN_SUITE_FILES`).
const GUARDED_SUITES = Object.freeze({
    'mock-sprint': [
        /startsWith\(\s*['"`]mock-sprint-/,
        /['"`][^'"`]*\btest[/\\]mock-sprint-/,
        /\bmock[_-]?sprint\w*/i,
    ],
    'golden-transcript': [
        /startsWith\(\s*['"`]golden-transcript/,
        /['"`][^'"`]*\btest[/\\]golden-transcript/,
        /golden/i,
    ],
});

// A spawn does not have to name the suite in its own argument list: the file
// set is just as often built one statement earlier and passed in by variable
// (`const files = readdirSync(...).filter(n => n.startsWith('mock-sprint-'))`
// ... `execFileSync(node, ['--test', ...files])`). One hop of resolution --
// which bindings in this file are assigned from an expression that expands the
// guarded set -- is what makes the census see that form too.
const BOUND_NAME = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]*)/g;

function bindingsNamingSet(code, patterns) {
    const names = new Set();
    BOUND_NAME.lastIndex = 0;
    let m;
    while ((m = BOUND_NAME.exec(code)) !== null) {
        if (patterns.some((re) => re.test(m[2]))) names.add(m[1]);
    }
    return names;
}

/**
 * Returns every call site in `file` that spawns a nested `node --test` child
 * over the guarded `suite` file set, as { suite, file, line, snippet }.
 */
function findNestedSuiteSpawnSites(file, suite) {
    const patterns = GUARDED_SUITES[suite];
    assert.ok(patterns, `unknown guarded suite '${suite}'`);
    const { code, stringRanges } = stripComments(fs.readFileSync(file, 'utf8'));
    const insideString = (idx) => stringRanges.some(([s, e]) => idx > s && idx < e);
    const boundNames = bindingsNamingSet(code, patterns);
    const sites = [];
    SPAWN_CALLEE.lastIndex = 0;
    let m;
    while ((m = SPAWN_CALLEE.exec(code)) !== null) {
        if (insideString(m.index)) continue;
        const openParen = m.index + m[0].length - 1;
        const [start, end] = balancedCallRange(code, openParen);
        const args = code.slice(start, end + 1);
        if (!LAUNCHES_NODE_TEST.test(args)) continue;
        const namesSetDirectly = patterns.some((re) => re.test(args));
        const namesSetByBinding = [...boundNames].some((n) => mentionsIdentifier(args, n));
        if (!namesSetDirectly && !namesSetByBinding) continue;
        sites.push({
            suite,
            file: path.relative(SE_DIR, file),
            line: code.slice(0, m.index).split('\n').length,
            snippet: args.replace(/\s+/g, ' ').slice(0, 200),
        });
    }
    return sites;
}

/** Every guarded-suite nested spawn site in `file`, across all guarded suites. */
function findAllNestedSuiteSpawnSites(file) {
    return Object.keys(GUARDED_SUITES).flatMap((suite) => findNestedSuiteSpawnSites(file, suite));
}

/** True when `text` contains `name` as a whole identifier (no regex built from it). */
function mentionsIdentifier(text, name) {
    const isIdentChar = (ch) => ch !== undefined && /[\w$]/.test(ch);
    for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + 1)) {
        if (!isIdentChar(text[i - 1]) && !isIdentChar(text[i + name.length])) return true;
    }
    return false;
}

/** Writes `contents` to a throwaway .mjs in its own temp dir and scans it. */
function scanSyntheticSource(contents) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-sprint-census-probe-'));
    try {
        const file = path.join(dir, 'probe.mjs');
        fs.writeFileSync(file, contents);
        return findAllNestedSuiteSpawnSites(file);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

describe('census: no nested re-run of the mock-sprint or golden-transcript suites remains in this package', () => {
    test('(1) zero nested mock-sprint or golden-transcript spawn sites exist under test/', () => {
        const sites = allTestSources().flatMap(findAllNestedSuiteSpawnSites);
        const described = sites.map((s) => `[${s.suite}] ${s.file}:${s.line} -> ${s.snippet}`).join('\n  ');
        assert.equal(
            sites.length,
            0,
            `expected ZERO nested mock-sprint/golden-transcript spawn sites under test/, found ${sites.length}:\n  ${described}\n` +
            'Each one re-runs a whole suite on top of the direct pass the package glob already does, costing ' +
            'minutes per `npm test` for no extra coverage. That the direct pass includes these files is asserted ' +
            'by test/test-lane-census.test.mjs, not by re-running them.',
        );
    });

    test('(1b) the scanner is not vacuous: it sees every known call shape, and ignores prose', () => {
        // Without this, (1) could hold for the wrong reason: a scanner that
        // matched nothing at all reports zero too. Each shape below is one a
        // nested re-run in this package was actually written in; all are
        // synthesized in a temp dir, so proving the census can see them costs
        // neither a committed nested run nor a repo artifact.
        const one = (label, lines, suite) => {
            const sites = scanSyntheticSource([...lines, ''].join('\n'));
            assert.equal(sites.length, 1, `${label} must be counted exactly once; got ${JSON.stringify(sites)}`);
            assert.equal(sites[0].suite, suite, `${label} must be attributed to the ${suite} suite`);
        };

        one('a readdir-filtered nested mock-sprint spawn', [
            "import { execFileSync } from 'node:child_process';",
            "const files = fs.readdirSync('test').filter((n) => n.startsWith('mock-sprint-'));",
            "execFileSync(process.execPath, ['--test', ...files], { cwd: '.' });",
        ], 'mock-sprint');

        one('a literal-path nested mock-sprint spawn', [
            "import { spawnSync } from 'node:child_process';",
            "spawnSync(process.execPath, ['--test', 'test/mock-sprint-happy-path.test.mjs'], { cwd: '.' });",
        ], 'mock-sprint');

        one('a wrapper-routed nested mock-sprint spawn over a mapped file list', [
            "const mockSprintFiles = fs.readdirSync(testDir).filter((name) => name.startsWith('mock-sprint-'));",
            "const out = runNestedSuite('mock-sprint', [",
            "    '--test',",
            "    ...mockSprintFiles.map((f) => path.join('test', f)),",
            ']);',
        ], 'mock-sprint');

        one('a literal-path nested golden-transcript spawn', [
            "import { execFileSync } from 'node:child_process';",
            'const childOut = execFileSync(',
            '    process.execPath,',
            "    ['--test', 'test/golden-transcript.test.mjs', 'test/golden-transcript-3bead.test.mjs'],",
            "    { cwd: packageRoot, env, encoding: 'utf-8', stdio: 'pipe', timeout: 120_000 },",
            ');',
        ], 'golden-transcript');

        one('a nested golden-transcript spawn over a list bound one statement earlier', [
            'const SUITE_FILES = [',
            "    'test/golden-transcript.test.mjs',",
            "    'test/golden-transcript-3bead.test.mjs',",
            '];',
            "const childOut = runNestedSuite('suite', ['--test', ...SUITE_FILES], { env });",
        ], 'golden-transcript');

        const commentedOut = scanSyntheticSource([
            '// This file used to do:',
            "//   execFileSync(node, ['--test', ...mockSprintFiles]);",
            '/* and also',
            "   runNestedSuite(SUITE, ['--test', 'test/mock-sprint-a.test.mjs']);",
            "   execFileSync(node, ['--test', 'test/golden-transcript.test.mjs']); */",
            'export const nothing = true;',
            '',
        ].join('\n'));
        assert.deepEqual(commentedOut, [], 'commented-out spawn text must not be counted as a live spawn site');

        const quotedInAString = scanSyntheticSource([
            "export const doc = \"execFileSync(node, ['--test', 'test/mock-sprint-a.test.mjs'])\";",
            "export const doc2 = \"execFileSync(node, ['--test', 'test/golden-transcript.test.mjs'])\";",
            '',
        ].join('\n'));
        assert.deepEqual(quotedInAString, [], 'a spawn quoted inside a string literal must not be counted');

        const unrelatedNestedSpawn = scanSyntheticSource([
            "import { execFileSync } from 'node:child_process';",
            "execFileSync(process.execPath, ['--test', 'test/fixtures/some-small-probe.test.mjs']);",
            '',
        ].join('\n'));
        assert.deepEqual(unrelatedNestedSpawn, [], 'a nested spawn over an unguarded file must not be counted');
    });

    test('(2) phase4 carries no source-text meta-check about phase1 and the mock-sprint suite', () => {
        const phase4 = path.join(TEST_DIR, 'phase4-move-only-completeness.test.mjs');
        const { code } = stripComments(fs.readFileSync(phase4, 'utf8'));
        assert.ok(
            !/phase1-leaf-facade-completeness/.test(code),
            'phase4 must not reference phase1-leaf-facade-completeness.test.mjs in executable code. Asserting ABOUT ' +
            "another gate's source text is how a fourth mock-sprint pass was kept nominally 'covered' without " +
            'running anything -- and such a check goes silently vacuous the moment that other file is reformatted.',
        );
        assert.ok(
            !/readFileSync\s*\(\s*PHASE1\b/.test(code),
            "phase4 must not read the phase1 gate's source text",
        );
        // phase4 legitimately reads the mock-sprint-happy-path.jsonl FIXTURE;
        // what it must not do is spawn the suite or assert about who spawns it.
        assert.deepEqual(
            findAllNestedSuiteSpawnSites(phase4),
            [],
            'phase4 must not spawn the mock-sprint or golden-transcript suites either',
        );
    });
});
