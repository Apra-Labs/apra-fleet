import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FALLBACK_SCHEMAS, finalVerdict } from '../fleet-sprint/contracts.mjs';

// contracts.mjs keeps a hand-written fallback of every role's output schema for
// an install whose schema files are missing. This compares each with its JSON
// file, so the two cannot drift apart unnoticed. Descriptions are not compared:
// the fallbacks carry almost none.

const FILES = {
    plannerReport: 'planner', planReviewerVerdict: 'plan-reviewer', reviewerVerdict: 'reviewer', doerReport: 'doer',
    deployerReport: 'deployer', integReport: 'integ-test-runner', regressionReport: 'regression-test-runner',
    ciReport: 'ci-watcher', harvesterReport: 'harvester',
};

// Optional fields the JSON file has and the fallback leaves out on purpose: a
// run without them still works. Add a line here when a new optional field is
// not worth mirroring; remove it when the fallback gains the field.
const KNOWN_GAPS = [
    'doerReport.kb_captures',
    'doerReport.kb_used',
    'doerReport.kb_wrong',
    'doerReport.toolUse',
    'harvesterReport.kb_captures',
    'harvesterReport.kb_demotions',
    'harvesterReport.kb_discards',
    'harvesterReport.kb_promotions',
    'reviewerVerdict.kb_captures',
    'reviewerVerdict.kb_demotions',
    'reviewerVerdict.kb_discards',
    'reviewerVerdict.kb_holds',
    'reviewerVerdict.kb_promotions',
    'reviewerVerdict.kb_used',
    'reviewerVerdict.kb_wrong',
    'reviewerVerdict.toolUse',
];

const IGNORED_KEYWORDS = new Set(['description', '$schema', '$id', 'version', 'title']);
const ORDER_FREE_KEYWORDS = new Set(['enum', 'required']);

/** The paths at which `file` and `fallback` differ structurally. */
function structuralDiff(file, fallback, path) {
    const isObject = (v) => v !== null && typeof v === 'object';
    if (!isObject(file) || !isObject(fallback)) return Object.is(file, fallback) ? [] : [path];
    const out = [];
    for (const key of new Set([...Object.keys(file), ...Object.keys(fallback)])) {
        if (IGNORED_KEYWORDS.has(key)) continue;
        const [a, b] = [file[key], fallback[key]];
        if (key === 'properties' && isObject(a) && isObject(b)) {
            for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) out.push(...structuralDiff(a[name], b[name], `${path}.${name}`));
        } else if (ORDER_FREE_KEYWORDS.has(key) && Array.isArray(a) && Array.isArray(b)) {
            if (JSON.stringify([...a].sort()) !== JSON.stringify([...b].sort())) out.push(`${path} (${key})`);
        } else {
            out.push(...structuralDiff(a, b, `${path} (${key})`));
        }
    }
    return out;
}

const readFile = (role) => JSON.parse(fs.readFileSync(new URL(`../apra-pm/agents/schemas/${role}-output.json`, import.meta.url), 'utf8'));

test('every fallback schema is compared', () => {
    assert.deepEqual(Object.keys(FALLBACK_SCHEMAS).sort(), Object.keys(FILES).sort());
});

test('the fallback schemas match the JSON files, except for the known optional gaps', () => {
    const diffs = Object.entries(FILES).flatMap(([name, role]) => structuralDiff(readFile(role), FALLBACK_SCHEMAS[name], name));
    assert.deepEqual(diffs.sort(), [...KNOWN_GAPS].sort());
});

test('a known gap is never a required field', () => {
    for (const gap of KNOWN_GAPS) {
        const [name, field] = gap.split('.');
        assert.ok(!readFile(FILES[name]).required.includes(field), gap);
    }
});

test('the comparison sees a changed enum, a missing required entry, a new field and a changed bound', () => {
    const base = { type: 'object', required: ['a'], properties: { a: { type: 'string', enum: ['x', 'y'] }, b: { type: 'array', items: { type: 'string', minLength: 1 } } } };
    const changed = { type: 'object', required: [], properties: { a: { type: 'string', enum: ['x'] }, b: { type: 'array', items: { type: 'string', minLength: 2 } }, c: { type: 'string' } } };
    assert.deepEqual(structuralDiff(base, structuredClone(base), 's'), []);
    assert.deepEqual(structuralDiff(base, changed, 's').sort(), ['s (required)', 's.a (enum)', 's.b (items) (minLength)', 's.c']);
});

test('finalVerdict, which has no JSON file, describes each of its fields', () => {
    const undescribed = Object.entries(finalVerdict.properties).filter(([, field]) => !field.description).map(([name]) => name);
    assert.deepEqual(undescribed, []);
});
