#!/usr/bin/env node
// Beads database size check, for the /pm skill and for operators:
//
//   node <install>/workflows/fleet-sprint/bin/beads-size.mjs [--cwd <dir>] [--json]
//
// Finds the project's .beads by walking up from --cwd (default: the current
// directory), measures it with src/supervisor/beads-size.mjs (the same probe
// the supervisor uses) and prints one line: OK with the size, or the WARNING /
// CRITICAL / check-failed message naming the sizes, the threshold and the
// maintenance playbook. --json prints the full result instead.
//
// Warn only: the exit code is 0 whatever the size (2 only for bad arguments).
// It never runs the maintenance playbook.

import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { discoverBeadsDir } from '../src/supervisor/beads-identity.mjs';
import { probeBeadsSize, formatMb } from '../src/supervisor/beads-size.mjs';

/**
 * @param {string[]} argv
 * @param {{ probe?: typeof probeBeadsSize, out?: (s: string) => void, err?: (s: string) => void }} [deps]
 * @returns {Promise<number>} exit code
 */
export async function beadsSizeMain(argv = process.argv.slice(2), deps = {}) {
    const out = deps.out ?? ((s) => process.stdout.write(s + '\n'));
    const err = deps.err ?? ((s) => process.stderr.write(s + '\n'));
    let values;
    try {
        ({ values } = parseArgs({ args: argv, options: { cwd: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }, strict: true }));
    } catch (e) {
        err(`Error: ${e.message}`);
        return 2;
    }
    if (values.help) {
        out('Usage: beads-size.mjs [--cwd <dir>] [--json]  -- report the project beads database size against its warning threshold.');
        return 0;
    }
    const cwd = path.resolve(values.cwd ?? process.cwd());
    const found = discoverBeadsDir({ cwd });
    const probe = deps.probe ?? probeBeadsSize;
    const r = await probe({ beadsDir: found ? found.beadsDir : null });
    if (values.json) {
        out(JSON.stringify(r, null, 2));
        return 0;
    }
    if (!r.local && !r.message) {
        // No local .beads (the beads may live elsewhere): nothing to measure here.
        out(`SKIPPED: ${(r.errors && r.errors[0]) || 'no local beads database to measure'} (searched up from ${cwd}).`);
    } else if (r.message) {
        const tag = r.level === 'critical' ? 'CRITICAL' : r.level === 'warning' ? 'WARNING' : 'ERROR';
        out(`${tag}: ${r.message}`);
    } else {
        out(`OK: beads database local Dolt store ${formatMb(r.local.bytes)} (${r.local.dir}) is under the warning threshold ${formatMb(r.warnBytes)}.`);
    }
    return 0;
}

function isMainModule() {
    try {
        return process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
    } catch {
        return false;
    }
}

if (isMainModule()) {
    beadsSizeMain().then(
        (code) => process.exit(code),
        (e) => { console.error(e); process.exit(1); },
    );
}
