/**
 * packages/apra-fleet-se/docs/supervisor-openapi.yaml must stay valid YAML:
 * an unquoted `: ` inside a plain-scalar description once made the whole
 * document unparseable for any OpenAPI tool, unnoticed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';

const file = path.resolve(__dirname, '..', 'packages', 'apra-fleet-se', 'docs', 'supervisor-openapi.yaml');

describe('supervisor-openapi.yaml', () => {
  it('parses with no YAML errors and exposes the health beadsSize schema', () => {
    const doc = parseDocument(readFileSync(file, 'utf8'));
    expect(doc.errors.map((e) => e.message)).toEqual([]);
    const spec = doc.toJS();
    expect(spec.openapi).toMatch(/^3\./);
    const health = spec.paths['/api/health'].get.responses['200'].content['application/json'].schema.properties;
    expect(health.beadsSize.properties.level.enum).toEqual(['ok', 'warning', 'critical', 'error']);
  });

  it('every reference points at something, and the routes of the cloud orders are there', () => {
    const text = readFileSync(file, 'utf8');
    const spec = parseDocument(text).toJS();
    for (const [, ref] of text.matchAll(/\$ref: "#\/([^"]+)"/g)) {
      expect(ref.split('/').reduce((at: any, key) => at?.[key], spec), ref).toBeDefined();
    }
    for (const route of ['/api/cloud-orders', '/api/cloud-orders/{orderId}', '/api/cloud-orders/{orderId}/check', '/api/cloud-orders/{orderId}/start', '/api/cloud-runs/{runId}/stop']) expect(spec.paths[route], route).toBeDefined();
  });
});
