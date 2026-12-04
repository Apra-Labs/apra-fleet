import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BEADS_PACKAGE, BEADS_VERSION } from '../src/cli/beads-pin.js';

// Doc contract: every pm entry point that writes to beads first checks the bd
// version against the pin and STOPs on a mismatch. The skills are prompts, so
// this is the only guard against the gate being edited out.

const pmDir = path.resolve(__dirname, '..', 'packages', 'apra-fleet-se', 'apra-pm', 'skills', 'pm');
const read = (f: string) => fs.readFileSync(path.join(pmDir, f), 'utf-8');
// The major.minor the gates accept, derived from the pin so a bump cannot leave stale "(X.Y)" text.
const PIN_MAJOR_MINOR = BEADS_VERSION.split('.').slice(0, 2).join('.');

// [file, regex marking the point the gate must precede]
const ENTRY_POINTS: Array<[string, RegExp]> = [
  ['sprint.md', /bd create "sprint:/],
  ['simple-sprint.md', /create a small beads sprint root/],
  ['SKILL.md', /Only then re-derive position from beads/],
];

describe('pm bd version gate', () => {
  for (const [file, firstWrite] of ENTRY_POINTS) {
    describe(file, () => {
      const text = read(file);
      const gate = text.search(/bd version/);

      it('has a bd version check naming the pin and the install command', () => {
        expect(gate, 'no "bd version" check').toBeGreaterThanOrEqual(0);
        expect(text).toContain(BEADS_PACKAGE);
        expect(text).toContain(`npm install -g ${BEADS_PACKAGE}`);
      });

      it('names the pinned major.minor in the gate, and no other', () => {
        const window = text.slice(gate, gate + 900);
        const literals = [...window.matchAll(/\((\d+\.\d+)\)/g)].map((m) => m[1]);
        expect(literals.length, 'no "(X.Y)" major.minor literal in the gate').toBeGreaterThan(0);
        for (const mm of literals) expect(mm).toBe(PIN_MAJOR_MINOR);
      });

      it('runs bd recompute-blocked after a matching version, before the first bd write', () => {
        const recompute = text.indexOf('bd recompute-blocked');
        expect(recompute, 'no bd recompute-blocked step').toBeGreaterThan(gate);
        expect(recompute).toBeLessThan(text.search(firstWrite));
      });

      it('places the check before the first bd write', () => {
        const write = text.search(firstWrite);
        expect(write, 'first-write marker not found').toBeGreaterThanOrEqual(0);
        expect(gate).toBeLessThan(write);
      });

      it('says to STOP (not warn) on mismatch, missing bd or unparseable output', () => {
        const around = text.slice(gate, gate + 900);
        expect(around).toMatch(/STOP/);
        expect(around).toMatch(/missing/);
        expect(around).toMatch(/unparseable/);
        expect(around).not.toMatch(/warn and continue/i);
      });
    });
  }
});
