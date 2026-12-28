import { z } from 'zod';

type AnySchema = z.core.$ZodType;

/**
 * The JSON Schema this repo publishes for a tool's zod schema. tools/list and
 * the memory-contract generator both use it, so the two never differ.
 *
 * zod's own input-side output is changed in two ways:
 * - an object that drops unknown keys says additionalProperties: false, so a
 *   caller does not invent keys that would be silently ignored;
 * - propertyNames is left out: zod writes it for every z.record, it says
 *   nothing for string keys, and some LLM tool-calling APIs refuse it.
 */
export function toolJsonSchema(schema: AnySchema, target: 'draft-07' | 'draft-2020-12' = 'draft-07'): Record<string, unknown> {
  const { '~standard': _standard, ...json } = z.toJSONSchema(schema, {
    target,
    io: 'input',
    override: ({ zodSchema, jsonSchema }) => {
      const def = zodSchema._zod.def;
      if (def.type === 'object') {
        if (!def.catchall) jsonSchema.additionalProperties = false;
        else if (def.catchall._zod.def.type === 'unknown') jsonSchema.additionalProperties = true;
      }
      if (def.type === 'record' && def.keyType._zod.def.type === 'string') delete jsonSchema.propertyNames;
      // Fixed key order (constraints, then prose), so the committed contract
      // files do not depend on the order zod happens to write.
      for (const key of ['minItems', 'maxItems', 'description'] as const) {
        const value = jsonSchema[key];
        if (value === undefined) continue;
        delete jsonSchema[key];
        Object.assign(jsonSchema, { [key]: value });
      }
    },
  }) as Record<string, unknown>;
  return json;
}

/**
 * Make the SDK list `schema` as toolJsonSchema() describes it. The SDK converts
 * schemas itself and takes no options, but zod copies a schema's registered
 * metadata over the converted output. Parsing is not affected.
 */
export function advertiseToolSchema(schema: unknown): void {
  const s = schema as AnySchema | undefined;
  const def = s?._zod?.def as { type?: string; shape?: object } | undefined;
  // A tool without parameters keeps the SDK's plain empty object.
  if (!s || def?.type !== 'object' || Object.keys(def.shape ?? {}).length === 0) return;
  z.globalRegistry.add(s, toolJsonSchema(s));
}
