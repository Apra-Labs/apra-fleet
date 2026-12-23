#!/usr/bin/env node
// apra-fleet workflow pr-reviewer: reviews one pull request and writes the result to a file.
// It posts nothing: see service/ for the part that talks to GitHub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { FleetWorkflow } from '@apralabs/apra-fleet-workflow';
import { connectFleet } from '@apralabs/apra-fleet-client/server-resolution';
import { commentableLines, fetchBranch, fetchPullRequest, layOutMerge, layOutPullRequest, moveTarget, verifyTarget, verifyTree } from './workspace.mjs';
import { SessionLedger } from './sessions.mjs';
import { checkTools, createSteps, reviewPullRequest } from './review.mjs';

const USAGE = `Usage: apra-fleet workflow pr-reviewer --config <file.json> --request <file.json> --result <file.json>

  --config   member, folder, reviewsDir, branch, limitMinutes, probe, afterIndex (see docs/pr-reviewer.md in the apra-fleet repository)
  --request  number, head, title, body, author, outsideContributor, ciStatus, earlierFindings, discussion
  --result   where to write the result; nothing is posted`;

const { values } = parseArgs({ options: { config: { type: 'string' }, request: { type: 'string' }, result: { type: 'string' }, help: { type: 'boolean' } } });
if (values.help || !values.config || !values.request || !values.result) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 2);
}
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const config = JSON.parse(fs.readFileSync(values.config, 'utf8'));
const request = JSON.parse(fs.readFileSync(values.request, 'utf8'));
const projectsDir = config.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
const out = path.join(config.reviewsDir, String(request.id));

function buildIndex(folder) {
    log('building the code index');
    // The same command the fleet server uses, so that both work with one version of the index.
    execFileSync('npx', ['-y', 'gitnexus@>=1.6.5', 'analyze', '--index-only', '--force'], { cwd: folder, stdio: 'ignore', timeout: 15 * 60 * 1000 });
    // A server that opened the old index may go on answering from it.
    const [command, ...args] = config.afterIndex ?? [];
    if (command) execFileSync(command, args, { stdio: 'ignore', timeout: 60_000 });
}

let transport;
let result;
try {
    const { folder, branch } = config;
    const repo = folder;
    const target = fetchBranch({ repo, branch });
    fetchPullRequest({ repo, number: request.number, head: request.head });
    if (moveTarget({ folder, commit: target, buildIndex })) log(`code index rebuilt for ${target}`);
    const layout = layOutPullRequest({ repo, target, head: request.head, out });
    layout.merge = layOutMerge({ repo, target, head: request.head, from: layout.from, files: layout.files, out });
    if (request.discussion?.length) {
        layout.discussion = path.join(out, 'discussion.txt');
        fs.writeFileSync(layout.discussion, request.discussion.map((d) => `=== ${d.author}, ${d.at}${d.file ? `, on ${d.file}` : ''}\n${d.text}`).join('\n\n'));
    }
    log(`pull request ${request.number} at ${request.head}: ${layout.files.length} files, target ${target}, ${layout.merge ? `${layout.merge.behind} commits behind, ${layout.merge.conflicts.length} conflicts` : 'up to date'}`);

    let fleetApi;
    ({ transport, fleetApi } = await connectFleet({ env: process.env }));
    const { agent } = new FleetWorkflow(fleetApi).createContext({});
    const steps = createSteps({
        agent, member: config.member, ledger: new SessionLedger(path.join(config.reviewsDir, 'sessions.log')),
        projectsDir, limitMinutes: config.limitMinutes ?? 360, log,
    });
    const problems = await checkTools({ steps, commit: target, folder, probe: config.probe });
    if (problems.length) throw new Error(`tools do not work: ${problems.join('; ')}`);

    const reviewed = await reviewPullRequest({ steps, request, layout, log });
    // Nothing may have moved while the review was running.
    verifyTarget({ folder, commit: target });
    verifyTree({ repo, commit: request.head, dir: layout.code });
    result = {
        status: 'done', ...reviewed, head: request.head, target, sessions: steps.sessions,
        lines: commentableLines({ repo, from: layout.from, head: request.head }),
    };
    log(`REVIEW DONE: ${reviewed.review.findings.length} findings, ${reviewed.dropped.length} dropped`);
} catch (err) {
    const reason = `${err.details?.reason ? `${err.details.reason}: ` : ''}${err.message}`.slice(0, 2000);
    log(`NO REVIEW: ${reason}`);
    result = { status: 'failed', reason, head: request.head };
}
fs.writeFileSync(`${values.result}.tmp`, JSON.stringify({ id: request.id, number: request.number, finishedAt: new Date().toISOString(), ...result }, null, 2));
fs.renameSync(`${values.result}.tmp`, values.result);
try { await transport?.stop?.(); } catch { /* the result is already saved */ }
process.exit(result.status === 'done' ? 0 : 1);
