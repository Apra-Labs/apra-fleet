// Tests for skills/pm/cost.js, the pm skill's cost module. The installers copy
// it verbatim with the rest of skills/pm, and cost.md loads it with require()
// from <configDir>/skills/pm/cost.js -- a directory with no package.json, so
// it runs as CommonJS. This test reproduces that: it copies the file into a
// CommonJS temp dir and require()s it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { COST_JS_PATH } from './helpers/load-cost-js.mjs';

const _costJs = readFileSync(COST_JS_PATH, 'utf-8');
const _costDir = join(tmpdir(), 'apra-pm-test-cost-js');
mkdirSync(_costDir, { recursive: true });
writeFileSync(join(_costDir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
const _costPath = join(_costDir, 'cost.js');
writeFileSync(_costPath, _costJs);
const _req = createRequire(import.meta.url);
const costMod = _req(_costPath);

test('cost.js is a valid CommonJS module (require succeeds)', () => {
  assert.ok(costMod, 'require() of cost.js must not throw');
});

test('cost.js is pure: no require(), agent() or phase() calls', () => {
  const code = _costJs.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(code, /\brequire\s*\(/);
  assert.doesNotMatch(code, /\bagent\s*\(/);
  assert.doesNotMatch(code, /\bphase\s*\(/);
});

test('cost.js exports buildExecutionSummary as a function', () => {
  assert.equal(typeof costMod.buildExecutionSummary, 'function');
});

// -- expected exports are present ----------------------------------------------

test('cost.js exports DEFAULT_CALIBRATION as an object', () => {
  assert.equal(typeof costMod.DEFAULT_CALIBRATION, 'object');
  assert.ok(costMod.DEFAULT_CALIBRATION !== null);
});

test('cost.js DEFAULT_CALIBRATION has schema_version field', () => {
  assert.ok('schema_version' in costMod.DEFAULT_CALIBRATION,
    'DEFAULT_CALIBRATION must have schema_version');
});

test('cost.js exports computeSprintQuote as a function', () => {
  assert.equal(typeof costMod.computeSprintQuote, 'function');
});

test('cost.js exports computeSprintAnalysis as a function', () => {
  assert.equal(typeof costMod.computeSprintAnalysis, 'function');
});

test('cost.js exports computeUpdatedCalibration as a function', () => {
  assert.equal(typeof costMod.computeUpdatedCalibration, 'function');
});

test('cost.js exports buildSprintSummary as a function', () => {
  assert.equal(typeof costMod.buildSprintSummary, 'function');
});

test('cost.js exports accumulateBucketTokens as a function', () => {
  assert.equal(typeof costMod.accumulateBucketTokens, 'function');
});

test('cost.js exports reviewerModelFor as a function', () => {
  assert.equal(typeof costMod.reviewerModelFor, 'function');
});

// -- smoke tests: functions produce correct output when called via require() ---

test('computeSprintQuote via require() returns a valid quote object', () => {
  const { computeSprintQuote, DEFAULT_CALIBRATION } = costMod;
  const q = computeSprintQuote(
    [{ id: 'BD-1', bucket: 'M', model: 'standard' }],
    DEFAULT_CALIBRATION
  );
  assert.ok(q, 'quote must not be null');
  assert.ok(typeof q.scenarios === 'object', 'quote must have scenarios');
  assert.ok(typeof q.scenarios.expected.outputOnly === 'number', 'expected scenario must be a number');
  assert.ok(!isNaN(q.scenarios.expected.outputOnly), 'expected outputOnly must not be NaN');
  assert.ok(q.scenarios.expected.outputOnly > 0, 'expected outputOnly must be positive');
});

test('computeSprintQuote via require() total = outputOnly * inputMultiplier', () => {
  const { computeSprintQuote, DEFAULT_CALIBRATION } = costMod;
  const q = computeSprintQuote(
    [{ id: 'BD-1', bucket: 'M', model: 'standard' }],
    DEFAULT_CALIBRATION
  );
  for (const s of Object.values(q.scenarios)) {
    assert.ok(Math.abs(s.total - s.outputOnly * q.inputMultiplier) < 1e-9,
      'total must equal outputOnly * inputMultiplier');
  }
});

test('reviewerModelFor via require(): premium stays premium', () => {
  assert.equal(costMod.reviewerModelFor('premium'), 'premium');
});

test('reviewerModelFor via require(): cheap escalates to standard', () => {
  assert.equal(costMod.reviewerModelFor('cheap'), 'standard');
});

test('DEFAULT_CALIBRATION via require() has tier-name price keys', () => {
  const prices = costMod.DEFAULT_CALIBRATION.model_prices_per_1m_output_tokens;
  assert.ok('cheap'    in prices, 'prices must have cheap key');
  assert.ok('standard' in prices, 'prices must have standard key');
  assert.ok('premium'  in prices, 'prices must have premium key');
  // Must NOT have provider-specific model ID keys
  for (const key of Object.keys(prices)) {
    if (key === '_doc') continue;
    assert.doesNotMatch(key, /claude-/, `prices key "${key}" must not be a model ID`);
  }
});

