// apra-fleet-unw.21 -- CI-style drift guard between a role's prose
// (agents/<role>.md) and its machine-readable output contract
// (agents/schemas/<role>-output.json). Two kinds of role:
//
//   ENGINE_ROLES: the workflow engine attaches the schema to the dispatch. The role
//   says HOW to work, the schema says WHAT to return. So the schema must explain its
//   fields, and the role must neither repeat it as a JSON example nor name an output
//   field it does not have.
//
//   EXAMPLE_ROLES: dispatched without a schema. The role carries an example, which
//   must validate against its schema.
//
// Also asserts every agents/schemas/*.json file is valid JSON Schema (ajv
// compiles it without error) and carries a versioned $id, per
// apra-fleet-unw.21 acceptance criteria 2 and 3.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Ajv from 'ajv';

const __dir = dirname(fileURLToPath(import.meta.url));
const agentsDir = join(__dir, '..', 'agents');
const schemasDir = join(agentsDir, 'schemas');

// Ajv caches compiled schemas by $id on the instance itself, so each
// ajv.compile() call below uses its own fresh instance -- otherwise
// re-compiling a schema whose $id was already registered (e.g. once in the
// "valid JSON Schema" loop and again in the "example validates" loop) throws
// "schema ... already exists" instead of exercising validation.
function freshAjv() {
  return new Ajv({ strict: false });
}

const ENGINE_ROLES = [
  'planner',
  'plan-reviewer',
  'doer',
  'reviewer',
  'deployer',
  'integ-test-runner',
  'regression-test-runner',
  'harvester',
];
const EXAMPLE_ROLES = ['ci-watcher', 'backlog-groomer', 'kb-reconciler'];
const STRUCTURED_ROLES = [...ENGINE_ROLES, ...EXAMPLE_ROLES];

// Output fields that need no description of their own: the parent's description says it
// all. Every other field an ENGINE_ROLES schema declares must have one.
const SELF_EXPLANATORY_FIELDS = [
  'decision.options[].id',
  'decision.options[].text',
  'kb_captures[].type',
  'kb_captures[].title',
  'kb_captures[].summary',
  'kb_captures[].symbols',
  'kb_wrong[].id',
  'kb_wrong[].reason',
  'verifySetLeftOpen[].id',
  'verifySetLeftOpen[].reason',
];

// Names a role may use although they are not fields of ITS output. `toolUse` and `kb`
// come with the knowledge-bank-off paragraph every role shares.
const NOT_THIS_ROLES_OUTPUT = {
  '*': ['toolUse', 'kb'],
  planner: ['model'], // bead metadata
  'plan-reviewer': ['decision'], // what the other roles return
};

/**
 * Extracts the first fenced ```json ... ``` block from markdown text found
 * after the "## Output schema" heading. Mirrors how a caller/model would
 * locate the example instance in the role persona.
 */
function extractOutputExample(mdText) {
  const headingIdx = mdText.indexOf('## Output schema');
  assert.ok(headingIdx >= 0, 'Expected an "## Output schema" heading');
  const afterHeading = mdText.slice(headingIdx);
  const fenceStart = afterHeading.indexOf('```json');
  assert.ok(fenceStart >= 0, 'Expected a fenced ```json block under "## Output schema"');
  const bodyStart = fenceStart + '```json'.length;
  const fenceEnd = afterHeading.indexOf('```', bodyStart);
  assert.ok(fenceEnd >= 0, 'Unterminated ```json fence under "## Output schema"');
  const body = afterHeading.slice(bodyStart, fenceEnd).trim();
  return JSON.parse(body);
}

// ---- every agents/schemas/*.json is valid JSON Schema with a versioned $id ----

const schemaFiles = readdirSync(schemasDir).filter((f) => f.endsWith('.json'));

test('agents/schemas/ is non-empty', () => {
  assert.ok(schemaFiles.length > 0, 'Expected at least one schema file');
});

for (const file of schemaFiles) {
  test(`agents/schemas/${file} is valid JSON Schema with a versioned $id`, () => {
    const raw = readFileSync(join(schemasDir, file), 'utf-8');
    const schema = JSON.parse(raw);

    assert.equal(typeof schema.$id, 'string', `${file} must have a string $id`);
    assert.match(schema.$id, /@\d+$/, `${file}'s $id must end in a major version, e.g. "...@1" (got ${schema.$id})`);
    assert.equal(typeof schema.version, 'number', `${file} must have a numeric top-level "version" field`);

    // ajv.compile throws on an invalid schema.
    assert.doesNotThrow(() => freshAjv().compile(schema), `ajv failed to compile ${file}`);
  });
}

// ---- roles dispatched without a schema: the .md example validates against the sibling schema ----

for (const role of EXAMPLE_ROLES) {
  test(`agents/${role}.md Output schema example validates against agents/schemas/${role}-output.json`, () => {
    const mdText = readFileSync(join(agentsDir, `${role}.md`), 'utf-8');
    const schema = JSON.parse(readFileSync(join(schemasDir, `${role}-output.json`), 'utf-8'));
    const example = extractOutputExample(mdText);

    const validate = freshAjv().compile(schema);
    const valid = validate(example);
    assert.ok(valid, `${role}.md example does not match agents/schemas/${role}-output.json: ${JSON.stringify(validate.errors)}`);
  });

}

// ---- roles dispatched with a schema: the schema explains itself, the .md does not repeat it ----

const readRole = (role) => readFileSync(join(agentsDir, `${role}.md`), 'utf-8');
const readOutputSchema = (role) => JSON.parse(readFileSync(join(schemasDir, `${role}-output.json`), 'utf-8'));

/** Every field a schema declares, nested ones included, as { path, name, schema }. */
function outputFields(schema, prefix = '') {
  const out = [];
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    const path = prefix ? `${prefix}.${name}` : name;
    out.push({ path, name, schema: field }, ...outputFields(field, path));
  }
  if (schema.items) out.push(...outputFields(schema.items, `${prefix}[]`));
  for (const branch of schema.anyOf ?? []) out.push(...outputFields(branch, prefix));
  return out;
}

const fieldNames = (role) => new Set(outputFields(readOutputSchema(role)).map((f) => f.name));
const ALL_FIELD_NAMES = new Set(ENGINE_ROLES.flatMap((role) => [...fieldNames(role)]));

for (const role of ENGINE_ROLES) {
  test(`agents/schemas/${role}-output.json describes every field that needs explaining`, () => {
    const undescribed = outputFields(readOutputSchema(role))
      .filter((f) => !(typeof f.schema.description === 'string' && f.schema.description.trim()))
      .map((f) => f.path)
      .filter((path) => !SELF_EXPLANATORY_FIELDS.includes(path));
    assert.deepEqual(undescribed, [], 'add a description that says what the field means and what is done with it, or list it in SELF_EXPLANATORY_FIELDS');
  });

  test(`agents/${role}.md carries no JSON example of its output`, () => {
    const mdText = readRole(role);
    assert.ok(mdText.includes('## Output schema'), 'the role points at the attached schema');
    assert.ok(!mdText.includes('```json'), 'no fenced JSON: the engine attaches the schema');
    const validate = freshAjv().compile(readOutputSchema(role));
    for (const [, code] of mdText.matchAll(/`(\{[^`]*\})`/g)) {
      let parsed;
      try { parsed = JSON.parse(code); } catch { continue; }
      assert.ok(!validate(parsed), `inline example of the output: ${code}`);
    }
  });

  test(`agents/${role}.md names only output fields its schema has`, () => {
    const own = fieldNames(role);
    const allowed = new Set([...NOT_THIS_ROLES_OUTPUT['*'], ...(NOT_THIS_ROLES_OUTPUT[role] ?? [])]);
    // "There is no `x` field" names a field to rule it out.
    const mdText = readRole(role).replace(/\bno\s+`\w+`\s+field/g, '');
    const foreign = [...mdText.matchAll(/`(\w+)(?::[^`]*)?`/g)]
      .map((m) => m[1])
      .filter((name) => ALL_FIELD_NAMES.has(name) && !own.has(name) && !allowed.has(name));
    assert.deepEqual([...new Set(foreign)], [], `${role} would be told to return a field that ${role}-output.json does not have`);
  });
}

for (const role of STRUCTURED_ROLES) {
  test(`agents/${role}.md points at its sibling agents/schemas/${role}-output.json`, () => {
    const mdText = readFileSync(join(agentsDir, `${role}.md`), 'utf-8');
    assert.ok(
      mdText.includes(`agents/schemas/${role}-output.json`),
      `${role}.md must reference its sibling agents/schemas/${role}-output.json as the canonical machine contract`
    );
  });
}

// ---- planner's primary output is still the beads DAG, and it also points at plan-reviewer ----

test('agents/planner.md names the beads DAG as its primary output, points at plan-reviewer', () => {
  const mdText = readFileSync(join(agentsDir, 'planner.md'), 'utf-8');
  assert.ok(mdText.includes('PRIMARY output is the beads DAG'));
  assert.ok(mdText.includes('agents/schemas/plan-reviewer-output.json'));
});

test('no cross-repo application-layer references anywhere under agents/', () => {
  const files = readdirSync(agentsDir).filter((f) => f.endsWith('.md'));
  // Negative lookahead on "runner.js" avoids a false positive on legitimate
  // in-repo references like "agents/schemas/integ-test-runner-output.json" (whose
  // text contains the substring "runner.js" followed by "on").
  const forbidden = /apra-fleet-se|contracts\.mjs|apra-fleet-workflow|runner\.js(?!on)/i;
  for (const f of files) {
    const text = readFileSync(join(agentsDir, f), 'utf-8');
    assert.doesNotMatch(text, forbidden, `${f} contains a forbidden cross-repo reference`);
  }
});

// ---- input schemas (where present) are valid JSON Schema with a versioned $id ----
// (covered by the generic agents/schemas/*.json loop above, since input schemas
// live in the same directory.)
