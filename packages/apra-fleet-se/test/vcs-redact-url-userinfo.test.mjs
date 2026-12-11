import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactUrlUserinfo } from '../fleet-sprint/vcs-auth.mjs';

const CASES = [
  ['https://user:tok@github.com/o/r.git', 'https://***@github.com/o/r.git'],
  ['https://tok@github.com/o/r.git', 'https://***@github.com/o/r.git'],
  ['http://u:p@host:8080/x', 'http://***@host:8080/x'],
  ['ssh://git@host/o/r', 'ssh://***@host/o/r'],
  ['git+ssh://u:t@host/o/r', 'git+ssh://***@host/o/r'],
  ['HTTPS://u:t@Host/p', 'HTTPS://***@Host/p'],
  ['https://github.com/o/r.git', 'https://github.com/o/r.git'],
  ['git@github.com:o/r.git', 'git@github.com:o/r.git'],
  ['', ''],
  ['fatal: https://a:b@h/x and ssh://c@k/y failed', 'fatal: https://***@h/x and ssh://***@k/y failed'],
  ['https://host/path@notuserinfo', 'https://host/path@notuserinfo'],
];

test('redactUrlUserinfo equivalence table', () => {
  for (const [input, want] of CASES) assert.equal(redactUrlUserinfo(input), want, input);
  assert.equal(redactUrlUserinfo(undefined), '');
  assert.equal(redactUrlUserinfo(null), '');
});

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

import { prResponseExcerpt, unmappedPrResponseFailure } from '../fleet-sprint/vcs-providers/index.mjs';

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
