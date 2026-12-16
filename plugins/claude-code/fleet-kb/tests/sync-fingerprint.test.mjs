// Pending until apra-fleet ships fleet-kb built in (plugins/claude-code/fleet-kb
// there). The two copies are meant to stay identical except for the interim
// text this marketplace copy carries. This test hashes the plugin with that text
// removed and pins the result. It proves only that this copy did not change
// without the pin being updated; it does not read the apra-fleet copy and cannot
// show that the two match. When it fails, update the pin here and make the same
// change, and pin, in the apra-fleet copy.
//
// Runs under node:test and under vitest, like session-start.test.mjs.
const runner = process.env.VITEST ? await import('vitest') : await import('node:test');
const { test } = runner;
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = 'tests/sync-fingerprint.test.mjs';
export const INTERIM_SENTENCE = ' Interim, until apra-fleet ships it built in.';
const PINNED = 'df8959bfa2dbfd7d';

function files(dir, base = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') out.push(...files(dir, rel));
    } else if (rel !== SELF) {
      out.push(rel);
    }
  }
  return out.sort();
}

/** One file's content as compared across the two copies. */
export function normalise(rel, text) {
  let t = text.replace(/\r\n/g, '\n');
  if (rel === 'README.md') {
    t = t.replace(/<!-- interim:start -->\n[\s\S]*?<!-- interim:end -->\n\n/, '');
  }
  if (rel === '.claude-plugin/plugin.json') {
    const manifest = JSON.parse(t);
    if (typeof manifest.description === 'string') manifest.description = manifest.description.replace(INTERIM_SENTENCE, '');
    t = JSON.stringify(manifest, null, 2) + '\n';
  }
  return t;
}

export function fingerprint(dir = PLUGIN) {
  const h = crypto.createHash('sha256');
  for (const rel of files(dir)) {
    h.update(`${rel}\n`);
    h.update(normalise(rel, fs.readFileSync(path.join(dir, rel), 'utf8')));
    h.update('\n');
  }
  return h.digest('hex').slice(0, 16);
}

test('fleet-kb content matches the pinned fingerprint (pending: the apra-fleet copy is not checked here)', () => {
  assert.equal(fingerprint(), PINNED);
});

test('the interim text is removed before hashing, so only it may differ', () => {
  const readme = '# fleet-kb\n\n<!-- interim:start -->\n> Interim.\n<!-- interim:end -->\n\nBody\n';
  assert.equal(normalise('README.md', readme), '# fleet-kb\n\nBody\n');
  assert.equal(normalise('README.md', readme.replace(/\n/g, '\r\n')), '# fleet-kb\n\nBody\n');
  const manifest = JSON.stringify({ name: 'fleet-kb', description: `Does things.${INTERIM_SENTENCE}` });
  assert.equal(JSON.parse(normalise('.claude-plugin/plugin.json', manifest)).description, 'Does things.');
});
