// The http KB provider can surface four OPTIONAL response keys: kb_promote
// `deferred` / `deferred_reason`, and kb_invalidate (ids form) `unconfirmed` /
// `server_invalidated`. They are declared in response-schemas.mjs, so the
// published response schemas accept them (and still reject an undeclared key).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';

const SCHEMAS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'memory-contract', 'v1', 'schemas');

function validator(tool: string) {
  const schema = JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, `${tool}.response.json`), 'utf8'));
  return new Ajv2020({ strict: false, allErrors: true }).compile(schema);
}

function envelope(parsed: Record<string, unknown>) {
  return { content: [{ type: 'text', text: JSON.stringify(parsed) }], parsed };
}

describe('optional http response keys are declared in the published response schemas', () => {
  it('kb_promote accepts deferred and deferred_reason, and rejects an undeclared key', () => {
    const validate = validator('kb_promote');
    const base = { id: 'e1', previous_confidence: 'INFERRED', new_confidence: 'INFERRED' };
    expect(validate(envelope({ ...base, deferred: true, deferred_reason: 'awaiting approval' }))).toBe(true);
    expect(validate(envelope({ ...base, deferred: 'yes' }))).toBe(false);
    expect(validate(envelope({ ...base, not_declared: true }))).toBe(false);
  });

  it('kb_invalidate (ids form) accepts unconfirmed and server_invalidated, and rejects an undeclared key', () => {
    const validate = validator('kb_invalidate');
    const base = { discarded: [], not_found: [], already_discarded: [] };
    expect(validate(envelope({ ...base, unconfirmed: ['e1'], server_invalidated: 0 }))).toBe(true);
    expect(validate(envelope({ ...base, server_invalidated: 1.5 }))).toBe(false);
    expect(validate(envelope({ ...base, not_declared: 1 }))).toBe(false);
  });
});
