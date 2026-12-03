import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The /pm skill checks the beads database size at sprint start with the same
// probe the supervisor uses (bin/beads-size.mjs in the installed fleet-sprint
// workflow), tells the user, and never runs the maintenance playbook.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..', 'skills', 'pm');
const SE_ROOT = path.resolve(HERE, '..', '..');
const read = (f) => fs.readFileSync(path.join(SKILL, f), 'utf8');

test('beads.md: the size check runs the installed probe with a resolved home, shows the line verbatim, never runs the playbook', () => {
    const md = read('beads.md');
    const section = md.slice(md.indexOf('## Database size check'), md.indexOf('## Lifecycle hooks'));
    assert.ok(section.length > 0, 'beads.md has a Database size check section');
    assert.match(section, /node -p "require\('os'\)\.homedir\(\)"/);
    assert.match(section, /node "<home>\/\.apra-fleet\/workflows\/fleet-sprint\/bin\/beads-size\.mjs" --cwd "<repo>"/);
    assert.match(section, /WARNING: \.\.\.`, `CRITICAL: \.\.\.`\s+or `ERROR: \.\.\.`/);
    assert.match(section, /Never run the maintenance playbook/);
    assert.match(section, /never\s+dispatch a role to run it/);
});

test('the probe the skill names ships in the fleet-sprint workflow tree (bin/, not an excluded folder)', () => {
    assert.ok(fs.existsSync(path.join(SE_ROOT, 'bin', 'beads-size.mjs')));
});

test('sprint.md Setup and simple-sprint.md Flow both start with the size check', () => {
    assert.match(read('sprint.md'), /3\. \*\*Check the beads database size\*\* \(see `beads\.md` Database size check\)/);
    assert.match(read('simple-sprint.md'), /1\. Check the beads database size \(`beads\.md` Database size check\)/);
});
