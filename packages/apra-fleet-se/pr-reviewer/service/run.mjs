#!/usr/bin/env node
// Runs as the reviewer account: takes one request at a time and starts the workflow for it.
// It has no GitHub key. Requests come from watch.mjs through a folder; results go back the same way.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readConfig } from '../config.mjs';
import { writeJsonFileAtomic } from '@apralabs/apra-fleet-workflow/viewer/debounced-writer';

const configFile = process.argv[2];
const config = configFile && path.basename(process.argv[1] ?? '') === 'run.mjs' ? readConfig(configFile, ['requestsDir', 'resultsDir', 'reviewsDir']) : {};
const log = (msg) => console.log(msg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const resultOf = (id) => path.join(config.resultsDir, `${id}.json`);
const startedOf = (id) => path.join(config.resultsDir, `${id}.started`);

function fail(id, reason) {
    writeJsonFileAtomic(resultOf(id), { id, status: 'failed', reason, finishedAt: new Date().toISOString() });
}

/** The oldest request that has no result yet. */
export function nextRequest(requestsDir, resultsDir) {
    return fs.readdirSync(requestsDir).filter((f) => /^[\w-]+\.json$/.test(f)).map((f) => f.slice(0, -5))
        .filter((id) => !fs.existsSync(path.join(resultsDir, `${id}.json`)))
        .map((id) => ({ id, at: fs.statSync(path.join(requestsDir, `${id}.json`)).mtimeMs }))
        .sort((a, b) => a.at - b.at)[0]?.id ?? null;
}

/** Runs the workflow for one request. @returns {Promise<string>} why it ended, for when it left no result */
export function review(id, { config, configFile }) {
    return new Promise((resolve) => {
        const logFile = fs.openSync(path.join(config.resultsDir, `${id}.log`), 'a', 0o640);
        const child = spawn(config.fleetCommand, ['workflow', 'apra-pr-reviewer', '--config', configFile, '--request', path.join(config.requestsDir, `${id}.json`), '--result', path.join(config.resultsDir, `${id}.json`)],
            { stdio: ['ignore', logFile, logFile] });
        // The workflow stops itself at its limit. This is for one that hangs.
        const timer = setTimeout(() => child.kill('SIGKILL'), (config.limitMinutes + 20) * 60 * 1000);
        let open = true; // a command that cannot start sends both error and close
        const end = (why) => { if (open) { open = false; clearTimeout(timer); fs.closeSync(logFile); resolve(why); } };
        child.on('error', (err) => end(`could not start: ${err.message}`));
        child.on('close', (code, signal) => end(`ended without a result (${signal ?? `code ${code}`})`));
    });
}

function removeOldReviews() {
    const dirs = fs.readdirSync(config.reviewsDir, { withFileTypes: true }).filter((e) => e.isDirectory())
        .map((e) => path.join(config.reviewsDir, e.name)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const dir of dirs.slice(20)) fs.rmSync(dir, { recursive: true, force: true });
}

if (process.argv[2] && path.basename(process.argv[1] ?? '') === 'run.mjs') {
    for (;;) {
        const id = nextRequest(config.requestsDir, config.resultsDir);
        if (!id) { await sleep(10_000); continue; }
        if (fs.existsSync(startedOf(id))) {
            // Stopped half-way, for example by a restart of the machine. It is never continued.
            fail(id, 'the reviewer was restarted while it was working on this');
            continue;
        }
        fs.writeFileSync(startedOf(id), new Date().toISOString());
        log(`${id}: started`);
        const why = await review(id, { config, configFile });
        if (!fs.existsSync(resultOf(id))) fail(id, why);
        log(`${id}: ${JSON.parse(fs.readFileSync(resultOf(id), 'utf8')).status}`);
        removeOldReviews();
    }
}
