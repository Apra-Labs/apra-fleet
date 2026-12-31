// Large-input timing pins for redactUrlUserinfo and prResponseExcerpt
// (100k-2M char inputs). Nightly lane (test:slow): a quadratic regression
// here runs for seconds or minutes. test/vcs-redact-url-userinfo.test.mjs
// keeps the equivalence table and small, fast-failing per-PR versions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactUrlUserinfo } from '../../fleet-sprint/vcs-auth.mjs';
import { prResponseExcerpt, unmappedPrResponseFailure } from '../../fleet-sprint/vcs-providers/index.mjs';

function timed(s) {
  const t = Date.now();
  redactUrlUserinfo(s);
  return Date.now() - t;
}

test('redactUrlUserinfo is linear on 100k letters without ://', () => {
  assert.ok(timed('a'.repeat(100000)) < 1000);
});

test('redactUrlUserinfo is linear on many :// occurrences', () => {
  assert.ok(timed('a://'.repeat(50000)) < 1000);
  assert.ok(timed('a'.repeat(50000) + '://'.repeat(20000)) < 1000);
});

test('prResponseExcerpt cuts large bodies before redaction, marks the cut, drops partial URL', () => {
  const seen = [];
  const spy = (s) => { seen.push(s.length); return redactUrlUserinfo(s); };
  const body = 'error '.repeat(30) + 'https://u:secret@host/x ' + 'a'.repeat(500000);
  const ex = prResponseExcerpt(body, { redactUrl: spy });
  assert.ok(seen[0] <= 200 + 64, `redactor saw ${seen[0]} chars`);
  assert.ok(ex.length <= 200);
  assert.match(ex, /\.\.\.\(\+\d+ chars\)$/);
  assert.ok(!ex.includes('secret'));
  // URL straddling the cut is dropped whole, not half-shown
  const strad = 'x'.repeat(250) + ' https://user:tok@host/path' + 'y'.repeat(100000);
  const ex2 = prResponseExcerpt(strad, { redactUrl: redactUrlUserinfo });
  assert.ok(!ex2.includes('https://') && !ex2.includes('tok'));
  assert.match(ex2, /\(\+\d+ chars\)$/);
});

test('prResponseExcerpt leaves short bodies untouched and is fast on huge input', () => {
  assert.equal(prResponseExcerpt('not found', { redactUrl: redactUrlUserinfo }), 'not found');
  const t = Date.now();
  const r = unmappedPrResponseFailure({ status: 500, bodyText: 'a'.repeat(2000000), what: 'x', redactUrl: redactUrlUserinfo });
  assert.ok(Date.now() - t < 1000);
  assert.ok(r.excerpt.length <= 200);
});
