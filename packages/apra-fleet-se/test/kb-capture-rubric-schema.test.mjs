import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
            assert.equal(item.properties[field].minLength, min, `${field} minLength`);
            assert.ok(desc.includes(`${field} ${min}-${max}`), `description must state "${field} ${min}-${max}"`);
        }
        for (const rule of ['bidi', 'longer text is cut', 'first-person', 'symbols', 'placeholder', 'secrets', 'not repeat']) {
            assert.ok(desc.includes(rule), `description must name the rule "${rule}"`);
        }
        assert.ok(!/ASCII only/.test(desc), 'non-ASCII text is not a capture rule');
    });
}
