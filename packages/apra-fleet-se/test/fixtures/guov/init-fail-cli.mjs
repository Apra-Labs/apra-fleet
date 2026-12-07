#!/usr/bin/env node
// Stand-in sprint CLI child for guov-init-release-e2e.test.mjs. It runs the
// REAL failure tail (bin/cli.mjs finishFailedSprint) so the grace/no-grace
// decision under test is the production one.
//   GUOV_MODE=init-fail : the sprint fails before the first phase (marked by
//                         the runner's markInitFailure) -> must exit at once.
//   GUOV_MODE=linger    : stay alive GUOV_LINGER_MS (a live sprint), then exit.
import { finishFailedSprint } from '../../../bin/cli.mjs';
import { markInitFailure } from '../../../fleet-sprint/runner.js';

// Stand-in for the dashboard server that keeps the real CLI's event loop alive.
const keepAlive = setInterval(() => {}, 1000);
const server = { close: () => clearInterval(keepAlive) };

if (process.env.GUOV_MODE === 'linger') {
    setTimeout(() => { server.close(); process.exit(0); }, Number(process.env.GUOV_LINGER_MS || 3000));
} else {
    const err = markInitFailure(new Error('BeadsIdentityError: member beads set-up failed'));
    await finishFailedSprint({ err, server, viewerPort: 0 });
}
