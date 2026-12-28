// Generator probe for the v1 memory contract.
//
// Reproduces every conformance claim in GENERATOR-DECISION.md (this
// directory). It is a plain .mjs module, NOT a *.test.ts, on purpose:
// vitest.config.ts only discovers tests/**/*.test.ts and
// packages/*/tests/**/*.test.ts, so a test file placed here would silently
// never run. Run it explicitly:
//
//   npm run build && node memory-contract/v1/tests/probe-generator-2020-12.mjs
//
// The build step is required because the probe reads the REAL request schemas
// from dist/tools/*.js (the surface is authored in TypeScript). Exit code 0
// means the chosen generation path produces metaschema-valid draft-2020-12 for
// all 23 inventoried tools plus the hard constructs; nonzero means it does not.

import { z } from 'zod';
import Ajv2020 from 'ajv/dist/2020.js';
import { postprocessTo2020_12, DIALECT_2020_12 } from './postprocess-2020-12.mjs';

const DIST = '../../../dist/tools';

// The generator's own emit step (src/services/tool-json-schema.ts).
const { toolJsonSchema } = await import('../../../dist/services/tool-json-schema.js');

const ajv = new Ajv2020({ strict: false, validateSchema: true });

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`  [FAIL] ${msg}`); };
const pass = (msg) => { console.log(`  [OK] ${msg}`); };

/** Validate a schema document against the draft-2020-12 metaschema. */
function conforms(doc) {
  const ok = ajv.validateSchema(doc);
  return { ok, errors: ok ? [] : (ajv.errors ?? []).map((e) => `${e.instancePath} ${e.message}`) };
}

function emit(schema) {
  return toolJsonSchema(schema, 'draft-2020-12');
}

// ---------------------------------------------------------------------------
// Section 1 -- the hard constructs, on the chosen path
// ---------------------------------------------------------------------------
function probeHardConstructs() {
  console.log('\n1. hard constructs on the chosen path (toolJsonSchema + postprocess)');

  // 1a. Discriminated union -- AUDN capture outcome, shaped from INVENTORY.md
  // section 2.1 (kb_capture returns {id, audn_decision, confidence_clamped}).
  const audn = z.discriminatedUnion('audn_decision', [
    z.object({ audn_decision: z.literal('add'), id: z.string() }),
    z.object({ audn_decision: z.literal('update'), id: z.string(), supersedes: z.string() }),
    z.object({ audn_decision: z.literal('flagged'), id: z.string(), pair: z.string() }),
    z.object({ audn_decision: z.literal('none') }),
  ]);
  const audnDoc = postprocessTo2020_12(emit(audn));
  const audnRes = conforms(audnDoc);
  if (audnRes.ok && Array.isArray(audnDoc.oneOf) && audnDoc.oneOf.length === 4) {
    pass('discriminated union -> 4-branch oneOf, metaschema-valid (discriminator keyword is DROPPED -- see the degradation table)');
  } else {
    fail(`discriminated union: valid=${audnRes.ok} ${audnRes.errors.join('; ')}`);
  }
  const branchConsts = audnDoc.oneOf.map((b) => b.properties.audn_decision.const);
  if (branchConsts.join(',') === 'add,update,flagged,none') {
    pass(`each branch pins its discriminant with const: ${branchConsts.join(', ')}`);
  } else {
    fail(`branch discriminants unexpected: ${branchConsts.join(', ')}`);
  }

  // 1b. Closed enums -- the criterion is "closed lists, never open strings".
  const enumCases = {
    confidence: z.enum(['CONFIRMED', 'INFERRED', 'UNVERIFIED']),
    scope: z.enum(['project', 'global']),
    direction: z.enum(['upstream', 'downstream']),
    'capture type': z.enum(['context-cache', 'learning', 'knowledge', 'runbook', 'user-directive']),
  };
  for (const [label, schema] of Object.entries(enumCases)) {
    const doc = postprocessTo2020_12(emit(schema));
    const closed = Array.isArray(doc.enum) && doc.enum.length === schema.options.length;
    const res = conforms(doc);
    if (closed && res.ok) pass(`enum ${label} -> closed list of ${doc.enum.length}: ${JSON.stringify(doc.enum)}`);
    else fail(`enum ${label} did not emit a closed list: ${JSON.stringify(doc)}`);
  }

  // 1c. optional vs nullable vs nullish -- must stay distinguishable.
  const optNull = z.object({
    opt: z.string().optional(),
    nul: z.string().nullable(),
    nullish: z.string().nullish(),
  });
  const onDoc = postprocessTo2020_12(emit(optNull));
  const optAbsent = !(onDoc.required ?? []).includes('opt');
  const nulRequired = (onDoc.required ?? []).includes('nul');
  const nulTyped = JSON.stringify(onDoc.properties.nul.type) === '["string","null"]';
  const nullishAbsent = !(onDoc.required ?? []).includes('nullish');
  if (optAbsent && nulRequired && nulTyped && nullishAbsent && conforms(onDoc).ok) {
    pass('optional -> absent from required; nullable -> required with type ["string","null"]; nullish -> both. Distinguishable.');
  } else {
    fail(`optional/nullable collapsed: ${JSON.stringify(onDoc)}`);
  }

  // 1d. Recursive / entry-reference shape -- a KB entry that refines another.
  const Entry = z.lazy(() => z.object({ id: z.string(), refines: Entry.optional() }));
  const recDoc = postprocessTo2020_12(emit(z.object({ entry: Entry })));
  const recRes = conforms(recDoc);
  const [recName, recBody] = Object.entries(recDoc.$defs ?? {})[0] ?? [];
  const selfRef = recBody?.properties?.refines?.$ref;
  if (recRes.ok && selfRef === `#/$defs/${recName}`) {
    pass(`recursive entry-reference -> $defs anchor with a self $ref (${selfRef}), metaschema-valid`);
  } else {
    fail(`recursive shape: valid=${recRes.ok} selfRef=${selfRef} ${recRes.errors.join('; ')}`);
  }

  // 1e. Tuple -- not present in today's surface.
  const tupleDoc = postprocessTo2020_12(emit(z.tuple([z.string(), z.number()])));
  if (conforms(tupleDoc).ok && Array.isArray(tupleDoc.prefixItems) && tupleDoc.prefixItems.length === 2) {
    pass('tuple -> prefixItems, metaschema-valid');
  } else {
    fail(`tuple: ${JSON.stringify(tupleDoc)}`);
  }
}

// ---------------------------------------------------------------------------
// Section 2 -- the postprocess module's determinism guarantees
// ---------------------------------------------------------------------------
function probeDeterminism() {
  console.log('\n2. postprocess determinism');
  const raw = emit(z.object({ top: z.number().int().positive(), name: z.string() }));
  const frozenInput = JSON.stringify(raw);
  const once = postprocessTo2020_12(raw);
  if (JSON.stringify(raw) === frozenInput) pass('input object is not mutated');
  else fail('postprocess mutated its input');

  const twice = postprocessTo2020_12(once);
  if (JSON.stringify(twice) === JSON.stringify(once)) pass('idempotent: f(f(x)) === f(x)');
  else fail('postprocess is not idempotent');

  const again = postprocessTo2020_12(emit(z.object({ top: z.number().int().positive(), name: z.string() })));
  if (JSON.stringify(again) === JSON.stringify(once)) pass('byte-identical across runs for the same input');
  else fail('output is not stable across runs');

  if (Object.keys(once)[0] === '$schema' && once.$schema === DIALECT_2020_12) {
    pass('$schema is the first key and declares exactly draft-2020-12');
  } else {
    fail(`dialect declaration wrong: ${JSON.stringify(Object.keys(once).slice(0, 2))}`);
  }
}

// ---------------------------------------------------------------------------
// Section 3 -- the full inventoried surface: all 24 tools
// ---------------------------------------------------------------------------
const KB_MODULES = [
  ['kb_capture', 'kb-capture.js', 'kbCaptureSchema'],
  ['kb_invalidate', 'kb-invalidate.js', 'kbInvalidateSchema'],
  ['kb_context', 'kb-context.js', 'kbContextSchema'],
  ['kb_session_prime', 'kb-session-prime.js', 'kbSessionPrimeSchema'],
  ['kb_query', 'kb-query.js', 'kbQuerySchema'],
  ['kb_list', 'kb-list.js', 'kbListSchema'],
  ['kb_harvest', 'kb-harvest.js', 'kbHarvestSchema'],
  ['kb_promote', 'kb-promote.js', 'kbPromoteSchema'],
  ['kb_freshness_sweep', 'kb-freshness-sweep.js', 'kbFreshnessSweepSchema'],
  ['kb_import', 'kb-import.js', 'kbImportSchema'],
  ['kb_resolve_contradiction', 'kb-resolve-contradiction.js', 'kbResolveContradictionSchema'],
  ['kb_reconcile_prefilter', 'kb-reconcile-prefilter.js', 'kbReconcilePrefilterSchema'],
  ['kb_setup', 'kb-setup.js', 'kbSetupSchema'],
  ['kb_export', 'kb-export.js', 'kbExportSchema'],
  ['kb_stats', 'kb-stats.js', 'kbStatsSchema'],
  ['kb_feedback', 'kb-feedback.js', 'kbFeedbackSchema'],
  ['kb_bible_commit', 'kb-bible-commit.js', 'kbBibleCommitSchema'],
];
const CODE_EXPORTS = [
  ['code_graph', 'codeGraphSchema'],
  ['code_impact', 'codeImpactSchema'],
  ['code_query', 'codeQuerySchema'],
  ['code_context', 'codeContextSchema'],
  ['code_map', 'codeMapSchema'],
  ['code_flow', 'codeFlowSchema'],
  ['code_tests', 'codeTestsSchema'],
];

async function probeWholeSurface() {
  console.log('\n3. the whole inventoried surface (17 kb_* + 7 code_* = 24 tools)');
  const entries = [];
  for (const [tool, file, exportName] of KB_MODULES) {
    const mod = await import(`${DIST}/${file}`);
    entries.push([tool, mod[exportName]]);
  }
  const code = await import(`${DIST}/code-intelligence.js`);
  for (const [tool, exportName] of CODE_EXPORTS) entries.push([tool, code[exportName]]);

  if (entries.length === 24) pass('24 request schemas loaded, matching the INVENTORY.md tool count');
  else fail(`expected 24 schemas, loaded ${entries.length}`);

  let rawBad = 0;
  let fixedBad = 0;
  for (const [tool, schema] of entries) {
    if (!schema) { fail(`${tool}: schema export missing from dist -- rebuild`); continue; }
    const raw = emit(schema);
    if (!conforms({ ...raw, $schema: DIALECT_2020_12 }).ok) rawBad += 1;
    const fixed = postprocessTo2020_12(raw);
    const res = conforms(fixed);
    if (!res.ok) { fixedBad += 1; fail(`${tool}: ${res.errors.join('; ')}`); }
  }
  if (fixedBad === 0) pass(`all 24 tools emit metaschema-valid draft-2020-12 after postprocess (${rawBad} of 24 needed it for more than the dialect)`);

  // The real exclusive bound in the surface.
  const bound = emit(code.codeMapSchema).properties.top.exclusiveMinimum;
  if (bound === 0) pass('code_map.top emits a numeric exclusiveMinimum');
  else fail(`code_map.top exclusiveMinimum is ${JSON.stringify(bound)}`);

  // Open-string fields that are closed enums by DESIGN at the handler, not the
  // schema. These must be x-invariant annotations, never "fixed" in the schema.
  const capture = postprocessTo2020_12(emit(entries.find(([t]) => t === 'kb_capture')[1]));
  if (capture.properties.role?.type === 'string' && !capture.properties.role.enum) {
    pass('kb_capture.role emits an OPEN string, as designed (the Author list is enforced in the handler) -- recorded as x-invariant INV-07');
  } else {
    fail('kb_capture.role shape changed; re-check the closed-enum claim in the note');
  }
  for (const field of ['type', 'confidence', 'scope']) {
    const prop = capture.properties[field];
    if (Array.isArray(prop?.enum)) pass(`kb_capture.${field} emits a closed enum of ${prop.enum.length}`);
    else fail(`kb_capture.${field} is not a closed enum: ${JSON.stringify(prop)}`);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  console.log('memory-contract/v1 generator probe');
  console.log('emit: toolJsonSchema (draft-2020-12) + postprocessTo2020_12');
  probeHardConstructs();
  probeDeterminism();
  await probeWholeSurface();
  console.log(`\n${failures === 0 ? 'PROBE PASSED' : `PROBE FAILED (${failures} failing check(s))`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('probe crashed:', err);
  process.exit(1);
});
