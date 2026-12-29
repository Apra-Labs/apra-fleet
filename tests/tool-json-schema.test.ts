import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerAllTools } from '../src/services/tool-registry.js';
import { toolJsonSchema } from '../src/services/tool-json-schema.js';

type Json = Record<string, any>;
const client = new Client({ name: 'schema-test', version: '1' }, { capabilities: {} });
let tools: Record<string, Json>;

beforeAll(async () => {
  const server = new McpServer({ name: 'fleet', version: '1' }, { capabilities: { logging: {} } });
  await registerAllTools(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t.inputSchema as Json]));
}, 60_000);
afterAll(() => client.close());

/** Every schema node, with property names never mistaken for keywords. */
function nodes(schema: Json, at: string): Array<[string, Json]> {
  const children: Array<[string, unknown]> = [
    ...Object.entries(schema.properties ?? {}).map(([k, v]) => [`${at}.${k}`, v] as [string, unknown]),
    ...(schema.anyOf ?? schema.oneOf ?? schema.allOf ?? []).map((v: unknown, i: number) => [`${at}|${i}`, v] as [string, unknown]),
    [`${at}[]`, schema.items],
    [`${at}{}`, schema.additionalProperties],
  ];
  return [[at, schema], ...children.flatMap(([p, v]) => (v && typeof v === 'object' ? nodes(v as Json, p) : []))];
}
const allNodes = () => Object.entries(tools).flatMap(([name, s]) => nodes(s, name));

describe('the input schemas tools/list sends', () => {
  it('say that unknown keys are not accepted, on every object with known keys', () => {
    const objects = allNodes().filter(([, s]) => Object.keys(s.properties ?? {}).length > 0);
    expect(objects.map(([at]) => at)).toEqual(expect.arrayContaining(['execute_prompt', 'register_member.model_tiers', 'send_email.attachments[]']));
    expect(objects.filter(([, s]) => s.additionalProperties !== false).map(([at]) => at)).toEqual([]);
  });

  it('never use propertyNames, which some LLM tool-calling APIs refuse', () => {
    expect(allNodes().filter(([, s]) => 'propertyNames' in s).map(([at]) => at)).toEqual([]);
    expect(tools.execute_prompt.properties.substitutions).toMatchObject({ type: 'object', additionalProperties: { type: 'string' } });
  });

  it('keep a field with a default optional and show the default', () => {
    expect(tools.register_member.required).toEqual(['friendly_name', 'work_folder']);
    expect(tools.register_member.properties.port).toMatchObject({ type: 'number', default: 22 });
  });
});

describe('toolJsonSchema', () => {
  it('leaves parsing alone: an unknown key is still dropped, not refused', () => {
    const schema = z.object({ a: z.string() });
    expect(toolJsonSchema(schema).additionalProperties).toBe(false);
    expect(schema.parse({ a: 'x', b: 1 })).toEqual({ a: 'x' });
  });

  it('keeps an open object open', () => {
    expect(toolJsonSchema(z.object({ a: z.string() }).passthrough()).additionalProperties).toBe(true);
  });
});
