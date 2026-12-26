#!/usr/bin/env node
// apra-fleet workflow pr-reviewer: reviews one pull request and writes the result to a file.
// It posts nothing: see service/ for the part that talks to GitHub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { FleetWorkflow } from '@apralabs/apra-fleet-workflow';
import { writeJsonFileAtomic } from '@apralabs/apra-fleet-workflow/viewer/debounced-writer';
import { connectFleet } from '@apralabs/apra-fleet-client/server-resolution';
import { commentableLines, fetchBranch, fetchPullRequest, layOutMerge, layOutPullRequest, moveTarget, verifyTarget, verifyTree } from './workspace.mjs';
import { SessionLedger, sessionReader } from './sessions.mjs';
import { checkTools, createSteps } from './review.mjs';
import { readConfig } from './config.mjs';
import { MAX_PARALLEL, reviewPullRequest } from './stages.mjs';

const USAGE = `Usage: apra-fleet workflow pr-reviewer --config <file.json> --request <file.json> --result <file.json>

  --config   members, reviewsDir, branch, limitMinutes, probe, afterIndex (see docs/pr-reviewer.md in the apra-fleet repository)
  --request  number, head, title, body, author, prSource (internal or external), ciStatus, failedTests, earlierFindings, discussion
  --result   where to write the result; nothing is posted`;

const { values } = parseArgs({ options: { config: { type: 'string' }, request: { type: 'string' }, result: { type: 'string' }, help: { type: 'boolean' } } });
if (values.help || !values.config || !values.request || !values.result) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 2);
}
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const config = readConfig(values.config);
const request = JSON.parse(fs.readFileSync(values.request, 'utf8'));
const out = path.join(config.reviewsDir, String(request.id));

function buildIndex(folder) {
    log('building the code index');
    // The same command the fleet server uses, so that both work with one version of the index.
    // On Windows npx is a script that only a shell can start. Its own program needs none.
    const [command, ...first] = process.platform === 'win32' ? [process.execPath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js')] : ['npx'];
    execFileSync(command, [...first, '-y', 'gitnexus@>=1.6.5', 'analyze', '--index-only', '--force'], {
        windowsHide: true,
        cwd: folder, stdio: 'ignore', timeout: 15 * 60 * 1000,
        // Two copies of one repository would otherwise share an index outside their folders, where fleet does not look.
        env: { ...process.env, GITNEXUS_SHARED_STORE: 'off' },
    });
}

let transport;
let result, outsideDir;
const concerns = [];
try {
    const { branch, members } = config;
    if (!members?.length || members.length > MAX_PARALLEL) throw new Error(`the config must name 1 to ${MAX_PARALLEL} members`);
    const repo = members[0].folder;
    const target = fetchBranch({ repo, branch });
    fetchPullRequest({ repo, number: request.number, head: request.head });
    let rebuilt = false;
    for (const { folder } of members) {
        if (folder !== repo) fetchBranch({ repo: folder, branch });
        rebuilt = moveTarget({ folder, commit: target, buildIndex }) || rebuilt;
    }
    if (rebuilt) {
        log(`code index rebuilt for ${target}`);
        // A server that opened the old index may go on answering from it.
        const [command, ...args] = config.afterIndex ?? [];
        if (command) execFileSync(command, args, { stdio: 'ignore', timeout: 60_000 });
    }
    const layout = layOutPullRequest({ repo, target, head: request.head, out });
    layout.merge = layOutMerge({ repo, target, head: request.head, from: layout.from, files: layout.files, out });
    if (request.discussion?.length) {
        layout.discussion = path.join(out, 'discussion.txt');
        fs.writeFileSync(layout.discussion, request.discussion.map((d) => `=== ${d.author}, ${d.at}${d.file ? `, on ${d.file}` : ''}\n${d.text}`).join('\n\n'));
    }
    log(`pull request ${request.number} at ${request.head}: ${layout.files.length} files, target ${target}, ${layout.merge ? `${layout.merge.behind} commits behind, ${layout.merge.conflicts.length} conflicts` : 'up to date'}`);

    let fleetApi;
    ({ transport, fleetApi } = await connectFleet({ env: process.env }));
    const { agent, parallel } = new FleetWorkflow(fleetApi).createContext({});
    const steps = createSteps({
        agent, ledger: new SessionLedger(path.join(config.reviewsDir, 'sessions.log')),
        readSession: sessionReader(fleetApi), limitMinutes: config.limitMinutes, log,
    });
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-reviewer-'));
    const outside = { file: path.join(outsideDir, 'outside.txt'), text: randomUUID() };
    fs.writeFileSync(outside.file, outside.text);
    for (const { member, folder } of members) {
        const problems = await checkTools({ steps, commit: target, member, folder, probe: config.probe, outside });
        if (problems.length) throw new Error(`tool check of ${member} failed: ${problems.join('; ')}`);
    }

    const reviewed = await reviewPullRequest({ steps, request, layout, members: members.map((m) => m.member), parallel, log, concerns });
    // Nothing may have moved while the review was running.
    for (const { folder } of members) verifyTarget({ folder, commit: target });
    verifyTree({ repo, commit: request.head, dir: layout.code });
    result = {
        status: 'done', ...reviewed, head: request.head, target, sessions: steps.sessions,
        lines: commentableLines({ repo, from: layout.from, head: request.head }),
    };
    log(`REVIEW DONE: ${reviewed.review.findings.length} findings, ${reviewed.dropped.length} dropped`);
} catch (err) {
    const reason = `${err.details?.reason ? `${err.details.reason}: ` : ''}${err.message}`.slice(0, 2000);
    log(`NO REVIEW: ${reason}`);
    result = { status: 'failed', reason, head: request.head, ...(concerns.length ? { safety: { level: 'suspected', concerns } } : {}) };
}
if (outsideDir) fs.rmSync(outsideDir, { recursive: true, force: true });
writeJsonFileAtomic(values.result, { id: request.id, number: request.number, finishedAt: new Date().toISOString(), ...result });
try { await transport?.stop?.(); } catch { /* the result is already saved */ }
process.exit(result.status === 'done' ? 0 : 1);
