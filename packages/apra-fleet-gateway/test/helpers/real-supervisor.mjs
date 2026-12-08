// Child-process entry: runs the REAL fleet supervisor HTTP server (packages/apra-fleet-se,
// src/supervisor/server.mjs) in trusted-front mode on a loopback port, with its real
// authenticator, route policy, request guard, dashboard and sprint API. Collaborators that would
// reach outside the test are stand-ins: sprints are never spawned, the backlog has no beads, the
// member list is fixed. The ledger and history live in APRA_FLEET_DATA_DIR / FLEET_SE_DATA_DIR,
// which the test points at a temp folder.
//
// argv: <apra-fleet-se package dir> <port> <jwks path> <issuer>
// Prints "READY <port>" once listening.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [seDir, portArg, jwksPath, issuer] = process.argv.slice(2);
const dataDir = process.env.FLEET_SE_DATA_DIR;
if (!seDir || !portArg || !jwksPath || !issuer || !dataDir) {
  console.error('usage: real-supervisor.mjs <se dir> <port> <jwks> <issuer>  (FLEET_SE_DATA_DIR must be set)');
  process.exit(2);
}
const mod = (rel) => import(pathToFileURL(path.join(seDir, rel)).href);
const { createSupervisor, readJsonBody, sendJson } = await mod('src/supervisor/server.mjs');
const { createDashboard, registerDashboardRoutes } = await mod('src/supervisor/dashboard.mjs');
const { createBacklog } = await mod('src/supervisor/backlog.mjs');
const { createSprintController, registerSprintRoutes } = await mod('src/supervisor/api.mjs');
const { createLedger, LEDGER_FILENAME } = await mod('src/supervisor/ledger.mjs');
const { createHistory, HISTORY_FILENAME } = await mod('src/supervisor/history.mjs');
const { registerDoltMutexRoutes } = await mod('src/supervisor/dolt-mutex.mjs');

const silent = { log: () => {}, error: () => {} };
const logger = { log: (...a) => console.log(...a), error: (...a) => console.error(...a) };
const ledger = createLedger({ filePath: path.join(dataDir, LEDGER_FILENAME), logger: silent });
await ledger.start?.();
const history = createHistory({ filePath: path.join(dataDir, HISTORY_FILENAME), logger: silent });
await history.start?.();
const watchdog = { classifySprint: async (e) => ({ sprintId: e.sprintId, status: 'running-healthy', pidAlive: true, httpOk: true, childPid: null }) };
const listAllBeads = async () => [];
const expandScope = async (roots) => new Set(roots);
const backlog = createBacklog({ ledger, listAllBeads, expandScope, watchdog, logger: silent });
const dashboard = createDashboard({ ledger, watchdog, expandScope, listAllBeads, backlog, logger: silent });
let n = 0;
const controller = createSprintController({
  ledger, history,
  spawner: { spawnSprint: async () => { throw new Error('this test supervisor never spawns sprints'); }, getLiveEntry: () => undefined },
  listMembers: () => ({ members: [{ name: 'member-1' }] }),
  getBacklog: () => ({ tasks: [] }),
  generateSprintId: () => `sprint-${++n}`,
  hasTerminalState: () => null,
  proxyStop: async () => ({ ok: true }),
  getBuildVersion: () => null,
});
const supervisor = createSupervisor({ port: Number(portArg), host: '127.0.0.1', logger, auth: { mode: 'trusted-front', jwksPath, issuer } });
registerDashboardRoutes(supervisor, dashboard);
registerSprintRoutes(supervisor, controller);
registerDoltMutexRoutes(supervisor, {
  acquire: async () => ({ ok: true }), release: async () => ({ ok: true }), renew: async () => ({ ok: true }), status: () => ({ held: false }),
}, { readJsonBody, sendJson });
await supervisor.start();
console.log(`READY ${supervisor.port}`);
const stop = () => supervisor.stop('signal').finally(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
