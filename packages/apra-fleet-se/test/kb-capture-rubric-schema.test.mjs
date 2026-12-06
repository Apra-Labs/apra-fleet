import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import {
    KB_MIN_CAPTURE_TITLE, KB_MAX_CAPTURE_TITLE,
    KB_MIN_CAPTURE_SUMMARY, KB_MAX_CAPTURE_SUMMARY,
    KB_MIN_CAPTURE_CONTENT, KB_MAX_CAPTURE_CONTENT,
} from '../fleet-sprint/kb.mjs';

// The roles whose kb_captures the engine lints and records must be told the
// lint rubric in their output schema, with the same bounds the lint enforces.

const SCHEMAS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apra-pm', 'agents', 'schemas');
const BOUNDS = {
    title: [KB_MIN_CAPTURE_TITLE, KB_MAX_CAPTURE_TITLE],
    summary: [KB_MIN_CAPTURE_SUMMARY, KB_MAX_CAPTURE_SUMMARY],
    content: [KB_MIN_CAPTURE_CONTENT, KB_MAX_CAPTURE_CONTENT],
};

for (const role of ['doer', 'reviewer', 'harvester']) {
    test(`${role}-output.json kb_captures states the capture lint rubric`, () => {
        const schema = JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, `${role}-output.json`), 'utf8'));
        const item = schema.properties.kb_captures.items;
        const desc = item.description || '';
        for (const [field, [min, max]] of Object.entries(BOUNDS)) {
            // A character of a script written without spaces counts twice
            // toward the lint minimum, so the schema floor is half of it.
            assert.equal(item.properties[field].minLength, Math.ceil(min / 2), `${field} minLength`);
            assert.ok(desc.includes(`${field} ${min}-${max}`), `description must state "${field} ${min}-${max}"`);
        }
        for (const rule of ['bidi', 'longer text is cut', 'first-person', 'symbols', 'placeholder', 'secrets', 'not repeat']) {
            assert.ok(desc.includes(rule), `description must name the rule "${rule}"`);
        }
        assert.ok(!/ASCII only/.test(desc), 'non-ASCII text is not a capture rule');
        assert.ok(desc.includes("'line N' (or 'line N of <file>')"), 'a bare line N is a line reference too');
        assert.ok(desc.includes('counting twice toward the minimums'), 'the minimums state how unspaced scripts count');
    });
}

test('a 7-character Chinese title passes the role schema (the lint, not the schema, sets the floor)', () => {
    const ajv = new Ajv({ strict: false });
    const title = '\u7F13\u5B58\u6309\u79DF\u6237\u9694\u79BB';
    for (const role of ['doer', 'reviewer', 'harvester']) {
        const schema = JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, `${role}-output.json`), 'utf8'));
        const validate = ajv.compile(schema.properties.kb_captures.items);
        const ok = validate({
            type: 'knowledge', title,
            summary: '\u90E8\u4EF6\u7F13\u5B58\u6309\u79DF\u6237\u6807\u8BC6\u5BF9\u6BCF\u4E2A\u6761\u76EE\u8FDB\u884C\u952E\u63A7\u3002',
            content: '\u8FD9\u4E2A\u7C7B\u5728\u6784\u9020\u952E\u65F6\u540C\u65F6\u4F7F\u7528\u533A\u57DF\u548C\u79DF\u6237\uFF0C\u4E24\u4E2A\u79DF\u6237\u4E0D\u4F1A\u5F97\u5230\u540C\u4E00\u4E2A\u7ED3\u679C\u3002',
            source_files: ['src/a.ts'],
        });
        assert.ok(ok, `${role}: ${JSON.stringify(validate.errors)}`);
    }
});
