#!/usr/bin/env node
// Secrets fitness suite: user journeys for apra-fleet's secrets features,
// run against a SANDBOXED fleet server (scripts/sandbox-deploy.mjs with
// --isolate-home: own data dir, port, HOME/USERPROFILE/APPDATA/LOCALAPPDATA/
// TEMP and auth pipe), driven only through the server's `secret` CLI and its
// MCP tools over HTTP. See README.md for the journeys and how to run it.
//
//   node tests/fitness/secrets/run.mjs --binary <candidate SEA binary>
//        [--baseline <release binary> | --baseline-tag v0.4.6 | --no-upgrade]
//        [--simulate-desktop] [--out <dir>] [--sprint-id <id>] [--keep]
//
// Exit 0 = every check PASS (SKIP/INFO allowed), 1 = a FAIL, 2 = usage or a
// sandbox that could not be brought up. The last line printed is
// `FITNESS-SUMMARY <json>`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as sbx from '../../../scripts/sandbox-deploy.mjs';
import { McpHttpClient, toolResult, execOutcome } from './lib/mcp-http.mjs';
import { Recorder, STATUS, scanForLeaks, sha256Hex, hashCommand, parseHash, uniqueValue } from './lib/checks.mjs';
import {
  registerMembers, j1Persistent, j2Expiry, j3Substitution, j4Redaction, j5Deny, j6Members,
  j7UpdateDelete, j10Actionable, j11RegisterMember, j12Live, j13Guards,
} from './lib/journeys.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = 'Apra-Labs/apra-fleet';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n = 400) => String(s ?? '').slice(0, n);
const EXE = process.platform === 'win32' ? '.exe' : '';

function usage(msg) {
  if (msg) console.error(`Error: ${msg}\n`);
  console.error('Usage: node tests/fitness/secrets/run.mjs --binary <candidate SEA binary> [--baseline <exe> | --baseline-tag <tag> | --no-upgrade] [--simulate-desktop] [--out <dir>] [--sprint-id <id>] [--keep]');
  process.exit(2);
}

function parseArgs(argv) {
  const o = { sprintId: 'fitness-secrets', out: path.resolve('fitness-secrets-results') };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) usage(`${a} needs a value`); return v; };
    if (a === '--binary') o.binary = path.resolve(val());
    else if (a === '--baseline') o.baseline = path.resolve(val());
    else if (a === '--baseline-tag') o.baselineTag = val();
    else if (a === '--no-upgrade') o.noUpgrade = true;
    else if (a === '--simulate-desktop') o.desktop = true;
    else if (a === '--out') o.out = path.resolve(val());
    else if (a === '--sprint-id') o.sprintId = val();
    else if (a === '--keep') o.keep = true;
    else if (a === '-h' || a === '--help') usage();
    else usage(`unknown argument ${a}`);
  }
  if (!o.binary || !fs.existsSync(o.binary)) usage('--binary must point to the candidate SEA binary');
  if (o.desktop && process.platform !== 'win32') usage('--simulate-desktop is Windows only');
  if (!o.noUpgrade && !o.baseline && !o.baselineTag) usage('give --baseline, --baseline-tag or --no-upgrade');
  return o;
}

// ---------------------------------------------------------------------------
// Baseline release binary (downloaded into the sandbox, checksum-verified)
// ---------------------------------------------------------------------------

function releaseAssetName() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return 'apra-fleet-installer-win-x64.exe';
  return `apra-fleet-installer-${process.platform === 'darwin' ? 'darwin' : 'linux'}-${arch}`;
}

async function downloadBaseline(tag, destDir) {
  const asset = releaseAssetName();
  const base = `https://github.com/${REPO}/releases/download/${tag}`;
  const get = async (url) => {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300000) });
    if (!res.ok) throw new Error(`download ${url}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const sums = (await get(`${base}/SHA256SUMS`)).toString('utf8');
  const line = sums.split(/\r?\n/).find((l) => l.trim().endsWith(` ${asset}`) || l.trim().endsWith(`*${asset}`));
  if (!line) throw new Error(`SHA256SUMS of ${tag} has no ${asset}`);
  const want = line.trim().split(/\s+/)[0].toLowerCase();
  const bin = await get(`${base}/${asset}`);
  const got = crypto.createHash('sha256').update(bin).digest('hex');
  if (got !== want) throw new Error(`${asset} of ${tag}: sha256 ${got} != ${want}`);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, `apra-fleet${EXE}`);
  fs.writeFileSync(dest, bin, { mode: 0o755 });
  return { path: dest, sha256: got };
}

// ---------------------------------------------------------------------------
// Sandbox + context
// ---------------------------------------------------------------------------

/** Bring a sandbox up (fleet server only, isolated home) running `firstBin`,
 *  with the given binaries copied inside its root. */
async function sandboxUp(sprintId, o, bins) {
  const values = await sbx.init(sprintId, { noSupervisor: true, isolateHome: true, simulateDesktop: !!o.desktop });
  const placed = {};
  for (const [key, src] of Object.entries(bins)) {
    if (!src) continue;
    const dir = path.join(values.SANDBOX_ROOT, 'bin', key);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `apra-fleet${EXE}`);
    fs.copyFileSync(src, dest);
    if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
    placed[key] = dest;
  }
  return { values, placed };
}

async function startOn(sprintId, values, bin) {
  sbx.writeValues(sprintId, { ...values, SERVER_BIN: bin });
  await sbx.start(sprintId);
  await sbx.verify(sprintId);
  return sbx.readValues(sprintId);
}

function makeContext(sprintId, values, rec, o) {
  const ctx = {
    sprintId, values, rec: rec.add.bind(rec), root: values.SANDBOX_ROOT, bin: values.SERVER_BIN,
    tag: crypto.randomBytes(4).toString('hex'), desktop: !!o.desktop,
    values: [], errors: [], shells: [], execOutcome, mcp: null,
  };
  // Stored values are tracked here for the leak scan; ctx.values above is the
  // list of plaintexts, ctx.sbxValues the sandbox values file.
  ctx.sbxValues = values;
  ctx.connect = async () => {
    // The install's access secret, as an installed client's MCP config carries it.
    let key = null;
    try { key = fs.readFileSync(path.join(ctx.sbxValues.APRA_FLEET_DATA_DIR, 'member-access.key'), 'utf8').trim(); } catch { /* older release: none */ }
    ctx.mcp = new McpHttpClient(`http://127.0.0.1:${ctx.sbxValues.APRA_FLEET_PORT}/mcp`, key ? { 'X-Apra-Fleet-Member-Secret': key } : {});
    await ctx.mcp.connect();
  };
  ctx.tool = async (name, args, timeoutMs) => toolResult(await ctx.mcp.callTool(name, args, timeoutMs));
  ctx.cli = (args, { input, bin } = {}) => new Promise((resolve) => {
    const child = spawn(bin ?? ctx.bin, args, { env: sbx.sandboxEnv(ctx.sbxValues), cwd: ctx.root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill(), 120000);
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: `${stderr}${err.message}`, out: `${stdout}${stderr}${err.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, out: `${stdout}${stderr}` }); });
    child.stdin.end(input ?? '');
  });
  ctx.restart = async (bin) => {
    await ctx.mcp?.close();
    ctx.sbxValues = await sbx.restart(ctx.sprintId, bin ? { serverBin: bin } : {});
    if (bin) ctx.bin = bin;
    await ctx.connect();
  };
  ctx.health = async () => sbx.getJson(`http://127.0.0.1:${ctx.sbxValues.APRA_FLEET_PORT}/health`, 5000);
  /** A tool that collects a secret, fed by the CLI the way a user answers it. */
  ctx.storeViaTool = async (args, value, cliFlags = [], bin) => {
    const pending = ctx.tool('credential_store_set', args, 120000);
    let cli = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await sleep(3000);
      cli = await ctx.cli(['secret', '--set', args.name, ...cliFlags, '-y'], { input: value, bin });
      if (!/No waiting request|no_pending|Nothing is waiting/i.test(cli.out)) break;
    }
    const tool = await Promise.race([pending, sleep(90000).then(() => ({ isError: true, text: 'credential_store_set did not return within 90s' }))]);
    return { tool, cli };
  };
  return ctx;
}

function leakScan(ctx, rec, J) {
  const hits = scanForLeaks(ctx.root, ctx.values);
  rec.add(J, `${J}.files`, 'no stored value appears in any sandbox file (server logs, data dir incl. credentials.json, home, temp)',
    'zero files contain a plaintext value (UTF-8 or UTF-16LE)', hits.length === 0,
    { scannedRoot: ctx.root, values: ctx.values.length, hits: hits.slice(0, 20).map((h) => ({ file: path.relative(ctx.root, h.file), value: h.value, encoding: h.encoding })) });
}

/** Credential windows the server opened must close once their value arrives
 *  (any other terminal, or the window itself, may deliver it). */
async function windowsClosed(ctx, rec, J, status) {
  if (!ctx.desktop) return;
  await sleep(3000);
  const left = sbx.sweepSandboxProcesses(ctx.root, { dryRun: true }).filter((pid) => pid !== String(ctx.sbxValues.MCP_PID));
  rec.add(J, `${J}.windows`, 'every credential window the server opened is gone once its value was delivered', 'no process left running from the sandbox binaries besides the server',
    status ?? left.length === 0, { leftoverPids: left });
}

function keepLogs(ctx, outDir, label) {
  const dest = path.join(outDir, `logs-${label}`);
  fs.mkdirSync(dest, { recursive: true });
  const logs = [path.join(ctx.root, 'fleet-server.log')];
  const logDir = path.join(ctx.sbxValues.APRA_FLEET_DATA_DIR, 'logs');
  if (fs.existsSync(logDir)) for (const f of fs.readdirSync(logDir)) logs.push(path.join(logDir, f));
  for (const f of logs) if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dest, path.basename(f)));
}

// ---------------------------------------------------------------------------
// Phase A: the candidate alone (J1-J7, J10, J11, J4 file scan)
// ---------------------------------------------------------------------------

async function phaseCandidate(o, rec) {
  const id = o.sprintId;
  let ctx;
  try {
    const { values, placed } = await sandboxUp(id, o, { candidate: o.binary });
    const v = await startOn(id, values, placed.candidate);
    ctx = makeContext(id, v, rec, o);
    await ctx.connect();
    const h = await ctx.health();
    rec.add('J0', 'J0.sandbox', 'sandboxed candidate server is up, isolated', 'health answers with the sandbox pid; HOME/USERPROFILE/APPDATA/LOCALAPPDATA/TEMP inside the sandbox',
      !!h && String(h.pid) === v.MCP_PID && Object.values(isolation(v)).every(Boolean), { version: h?.version, pid: h?.pid, port: v.APRA_FLEET_PORT, root: v.SANDBOX_ROOT, isolated: isolation(v) });
    ctx.shells = await registerMembers(ctx);
    if (!ctx.shells.length) throw new Error('no member could run commands');
    for (const j of [j1Persistent, j2Expiry, j3Substitution, j4Redaction, j5Deny, j6Members, j7UpdateDelete, j12Live, j13Guards, j11RegisterMember, j10Actionable]) {
      try { await j(ctx); } catch (err) { rec.add(j.name, `${j.name}.driver`, `${j.name} ran to the end`, 'no driver error', false, { error: clip(err.stack, 800) }); }
    }
    leakScan(ctx, rec, 'J4');
    await windowsClosed(ctx, rec, 'J2');
  } finally {
    if (ctx) { await ctx.mcp?.close(); keepLogs(ctx, o.out, 'candidate'); }
    if (!o.keep) await sbx.teardown(id);
  }
}

/** Which profile locations the sandbox env moves inside the sandbox root
 *  (booleans only: the env itself is never logged). */
function isolation(v) {
  const env = sbx.sandboxEnv(v);
  const out = {};
  for (const k of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'APRA_FLEET_DATA_DIR']) out[k] = String(env[k] ?? '').startsWith(v.SANDBOX_ROOT);
  if (process.platform === 'win32') {
    out.ownAuthPipe = env.USERNAME !== process.env.USERNAME;
    out.headlessOrSimulated = env.SESSIONNAME === undefined || v.SIMULATE_DESKTOP === '1';
  }
  return out;
}

// ---------------------------------------------------------------------------
// Phase B: upgrade from a release, then the documented downgrade (J8, J9)
// ---------------------------------------------------------------------------

async function phaseUpgrade(o, rec) {
  const id = `${o.sprintId}-upgrade`;
  let ctx;
  try {
    const { values, placed } = await sandboxUp(id, o, { candidate: o.binary, ...(o.baseline ? { baseline: o.baseline } : {}) });
    let baselineBin = placed.baseline;
    let baselineInfo = o.baseline ? { path: o.baseline } : null;
    if (!baselineBin) {
      baselineInfo = await downloadBaseline(o.baselineTag, path.join(values.SANDBOX_ROOT, 'bin', 'baseline'));
      baselineBin = baselineInfo.path;
    }
    const v = await startOn(id, values, baselineBin);
    ctx = makeContext(id, v, rec, o);
    await ctx.connect();
    const h0 = await ctx.health();
    rec.add('J8', 'J8.0', 'baseline release server runs in the sandbox', `health version is the baseline${o.baselineTag ? ` (${o.baselineTag})` : ''}`,
      !!h0 && (!o.baselineTag || String(h0.version).startsWith(o.baselineTag)), { version: h0?.version, baseline: baselineInfo });
    await j8Upgrade(ctx, rec, placed.candidate, baselineBin, o);
    await j9Downgrade(ctx, rec, baselineBin, o);
    leakScan(ctx, rec, 'J8');
    // Includes windows the baseline release opened, so informational here.
    await windowsClosed(ctx, rec, 'J8', STATUS.INFO);
  } finally {
    if (ctx) { await ctx.mcp?.close(); keepLogs(ctx, o.out, 'upgrade'); }
    if (!o.keep) await sbx.teardown(id);
  }
}

async function hashOn(ctx, member, name, value) {
  const res = await ctx.tool('execute_command', { member_name: member, command: hashCommand('powershell', `{{secret.${name}}}`), timeout_s: 60 });
  const out = execOutcome(res);
  return { ok: out.exitCode === 0 && parseHash(out.stdout) === sha256Hex(value), exitCode: out.exitCode, text: clip(res.text, 300) };
}

async function j8Upgrade(ctx, rec, candidateBin, baselineBin, o) {
  const J = 'J8';
  const add = rec.add.bind(rec);
  const folder = path.join(ctx.root, 'work', 'fit-a');
  fs.mkdirSync(folder, { recursive: true });
  const reg = await ctx.tool('register_member', { member_type: 'local', friendly_name: 'fit-a', work_folder: folder, llm_provider: 'none', ...(process.platform === 'win32' ? { shell: 'powershell5' } : {}) });
  add(J, 'J8.1', 'baseline: register local member fit-a', 'registered', !reg.isError && !/NOT registered/i.test(reg.text), { text: clip(reg.text, 200) });
  const val = (n) => { const x = uniqueValue(`${n}-Value`, ctx.tag); ctx.values.push(x); return x; };
  const V = { U_P: val('up'), U_D: val('ud'), U_T: val('ut'), U_C: val('uc') };
  const seed = [];
  seed.push(await ctx.cli(['secret', '--set', 'U_P', '--persist', '-y'], { input: V.U_P }));
  seed.push(await ctx.cli(['secret', '--set', 'U_D', '--persist', '-y'], { input: V.U_D }));
  seed.push(await ctx.cli(['secret', '--update', 'U_D', '--deny', '--members', 'fit-a']));
  seed.push(await ctx.cli(['secret', '--set', 'U_T', '--persist', '-y'], { input: V.U_T }));
  seed.push(await ctx.cli(['secret', '--update', 'U_T', '--ttl', '86400']));
  let confirmSeeded = false;
  if (ctx.desktop) {
    // A bare persistent credential_store_set on the baseline stored policy confirm.
    const r = await ctx.storeViaTool({ name: 'U_C', prompt: 'fitness confirm secret', persist: true }, V.U_C, []);
    confirmSeeded = /stored/i.test(r.tool.text) && !r.tool.isError;
    add(J, 'J8.2c', 'baseline: credential_store_set persist:true (no policy) stores a confirm secret', 'stored; baseline list shows confirm',
      confirmSeeded, { tool: clip(r.tool.text, 300), cli: clip(r.cli.out, 200) });
  }
  if (ctx.desktop) {
    // npm upgrade window: the new CLI answers a still-running older server's request.
    V.U_W = val('uw');
    const r = await ctx.storeViaTool({ name: 'U_W', prompt: 'fitness window', persist: true, network_policy: 'allow' }, V.U_W, [], candidateBin);
    add(J, 'J8.2w', 'the candidate CLI delivers to a waiting request of the still-running baseline server', 'baseline tool reports stored; candidate CLI exit 0',
      !r.tool.isError && /stored/i.test(r.tool.text) && r.cli.code === 0, { tool: clip(r.tool.text, 300), cli: clip(r.cli.out, 300) });
  }
  const l0 = await ctx.cli(['secret', '--list']);
  add(J, 'J8.2', 'baseline: seeded secrets with its own CLI', 'every seed command exit 0; list shows U_P, U_D (deny, fit-a), U_T',
    seed.every((s) => s.code === 0) && /U_D\s+persistent\s+deny\s+fit-a/.test(l0.out), { exits: seed.map((s) => s.code), list: clip(l0.out, 800) });
  const b = await hashOn(ctx, 'fit-a', 'U_P', V.U_P);
  add(J, 'J8.3', 'baseline: {{secret.U_P}} resolves before the upgrade', 'hash match', b.ok, b);

  await ctx.restart(candidateBin);
  const h = await ctx.health();
  const cand = await ctx.cli(['--version']);
  add(J, 'J8.4', 'upgraded in place: the candidate server runs on the same data dir', 'health version = candidate --version',
    !!h && cand.out.includes(String(h.version)), { health: h?.version, cli: clip(cand.out, 80) });
  const l1 = await ctx.cli(['secret', '--list']);
  const rows = (re) => re.test(l1.out);
  add(J, 'J8.5', 'after upgrade secret --list still lists every seeded secret with its restrictions', 'U_P allow *, U_D deny fit-a, U_T with a future expiry',
    rows(/U_P\s+persistent\s+allow\s+\*/) && rows(/U_D\s+persistent\s+deny\s+fit-a/) && rows(/U_T\s+persistent\s+allow\s+\*\s+\S/) && !/U_T[^\n]*\[expired\]/.test(l1.out), { list: clip(l1.out, 800) });
  for (const n of ['U_P', 'U_D', 'U_T']) {
    const r = await hashOn(ctx, 'fit-a', n, V[n]);
    add(J, `J8.6.${n}`, `after upgrade {{secret.${n}}} resolves to the same value`, 'hash match', r.ok, r);
  }
  {
    const res = await ctx.tool('execute_command', { member_name: 'fit-a', command: 'curl -s http://127.0.0.1:9/ {{secret.U_D}}', timeout_s: 30 });
    add(J, 'J8.7', 'after upgrade deny on U_D still blocks a network command', 'not run; Blocked', /Blocked: credential "U_D"/.test(res.text), { text: clip(res.text, 200) });
  }
  if (confirmSeeded) {
    add(J, 'J8.8', 'release notes: a stored confirm reads as allow; secret --list shows "allow (migrated from confirm)"', 'U_C row: allow (migrated from confirm)',
      /U_C\s+persistent\s+allow \(migrated from confirm\)/.test(l1.out), { row: clip((l1.out.match(/U_C[^\n]*/) ?? [''])[0]) });
    const cl = await ctx.tool('credential_store_list', {});
    add(J, 'J8.9', 'credential_store_list adds migrated_from "confirm" for it', '"migrated_from": "confirm" on U_C',
      /"name": "U_C"[\s\S]*?"migrated_from": "confirm"/.test(cl.text), { text: clip(cl.text.slice(Math.max(0, cl.text.indexOf('U_C') - 20)), 300) });
    const r = await ctx.tool('execute_command', { member_name: 'fit-a', command: 'curl -s -m 2 http://127.0.0.1:9/ {{secret.U_C}}', timeout_s: 30 });
    add(J, 'J8.10', 'a confirm secret used with a network word runs (allow), no prompt', 'the command runs (has an exit code)', execOutcome(r).exitCode !== -1, { text: clip(r.text, 200) });
    add(J, 'J8.10b', 'that first use warns U_C was migrated from confirm and names the fix', '[WARN] naming U_C, confirm, and secret --update U_C --deny',
      /\[WARN\] secret 'U_C' was stored with the removed network policy confirm/.test(r.text) && /secret --update U_C --deny/.test(r.text), { text: clip(r.text, 400) });
  } else {
    add(J, 'J8.8', 'stored confirm reads as allow after upgrade', 'needs --simulate-desktop to seed a confirm record on the baseline', STATUS.SKIP, {});
  }
  const ml = await ctx.tool('list_members', {});
  add(J, 'J8.11', 'after upgrade the member registry is intact', 'fit-a listed', /fit-a/.test(ml.text), { text: clip(ml.text, 200) });
  const np = await ctx.cli(['secret', '--set', 'U_NP', '-y'], { input: val('unp') });
  const ap = await ctx.cli(['secret', '--set', 'U_AP', '--ask-persist', '-y'], { input: val('uap') });
  const l2 = await ctx.cli(['secret', '--list']);
  add(J, 'J8.12', 'release notes: secret --set NAME (no --persist) now stores persistently', 'exit 0; U_NP persistent allow *',
    np.code === 0 && /U_NP\s+persistent\s+allow\s+\*/.test(l2.out), { exit: np.code, out: clip(np.out, 200) });
  // An older running server opens its window with --ask-persist; the new CLI
  // accepts it and asks before persisting, so with -y it is a memory-only
  // handoff: with nothing waiting it stores nothing and says so.
  add(J, 'J8.13', '--ask-persist (passed by an older server) is accepted; with -y and nothing waiting it stores nothing and says so', 'no "Unknown option"; exit 1 "No waiting request"; U_AP not stored',
    !/Unknown option/.test(ap.out) && ap.code === 1 && /No waiting request/.test(ap.out) && !/U_AP\b/.test(l2.out), { exit: ap.code, out: clip(ap.out, 200) });
  if (confirmSeeded) {
    add(J, 'J8.14', 'after the first write the confirm record is stored as allow and keeps its migrated-from marker', 'U_C row: allow (migrated from confirm)',
      /U_C\s+persistent\s+allow \(migrated from confirm\)/.test(l2.out), { row: clip((l2.out.match(/U_C[^\n]*/) ?? [''])[0]) });
    // The unrelated write must not lose or corrupt the confirm record.
    const c = await hashOn(ctx, 'fit-a', 'U_C', V.U_C);
    add(J, 'J8.14b', 'after that unrelated write {{secret.U_C}} still resolves to its value', 'hash match', c.ok, c);
    const cl2 = await ctx.tool('credential_store_list', {});
    add(J, 'J8.14c', 'credential_store_list then still shows U_C as allow with migrated_from confirm', 'U_C allow, "migrated_from": "confirm"',
      /"name": "U_C"[^}]*"network_policy": "allow"[^}]*"migrated_from": "confirm"/.test(cl2.text), { text: clip(cl2.text.slice(Math.max(0, cl2.text.indexOf('U_C') - 20)), 300) });
  }
  if (ctx.desktop) {
    const nv = val('unew');
    const r = await ctx.storeViaTool({ name: 'U_NEW', prompt: 'fitness new default' }, nv, []);
    const l3 = await ctx.cli(['secret', '--list']);
    add(J, 'J8.15', 'release notes: a bare credential_store_set now stores persistent + allow', '[OK] U_NEW stored [persistent]; list U_NEW persistent allow *',
      /\[OK\] U_NEW stored \[persistent\]/.test(r.tool.text) && /U_NEW\s+persistent\s+allow\s+\*/.test(l3.out), { tool: clip(r.tool.text, 200), cli: clip(r.cli.out, 300) });
  } else {
    add(J, 'J8.15', 'a bare credential_store_set now stores persistent + allow', 'needs --simulate-desktop', STATUS.SKIP, {});
  }
  ctx.V = V;
}

async function j9Downgrade(ctx, rec, baselineBin) {
  const J = 'J9';
  const add = rec.add.bind(rec);
  const V = ctx.V;
  const script = process.platform === 'win32'
    ? "@{ token = {{secret.U_P}} + '-L'; expires_at = [DateTimeOffset]::UtcNow.AddHours(1).ToString('o') } | ConvertTo-Json -Compress"
    : `e=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+1H +%Y-%m-%dT%H:%M:%SZ); printf '{"token":"%s-L","expires_at":"%s"}' {{secret.U_P}} "$e"`;
  ctx.values.push(`${V.U_P}-L`);
  const reg = await ctx.cli(['secret', '--live', 'U_LIVE', '--inline', '-'], { input: script });
  add(J, 'J9.1', 'candidate: register a live secret U_LIVE bound to U_P', 'OK: expires', reg.code === 0 && /OK: expires/.test(reg.out), { exit: reg.code, out: clip(reg.out, 200) });
  // What a user who skips the documented step meets (informational).
  const skip = await ctx.cli(['secret', '--list'], { bin: baselineBin });
  add(J, 'J9.2', 'INFO: the baseline CLI reading a store that still holds a live secret', 'informational (the release notes say to delete live secrets first)', STATUS.INFO,
    { exit: skip.code, out: clip(skip.out, 600) });
  const fileVersion = () => {
    try { return JSON.parse(fs.readFileSync(path.join(ctx.sbxValues.APRA_FLEET_DATA_DIR, 'credentials.json'), 'utf8')).version; } catch { return null; }
  };
  const vLive = fileVersion();
  add(J, 'J9.2b', 'while a live secret is stored, credentials.json says version 2.0 (older readers cannot read it)', 'version 2.0', vLive === '2.0', { version: vLive });
  const l = await ctx.cli(['secret', '--list']);
  const del = await ctx.cli(['secret', '--delete', 'U_LIVE']);
  add(J, 'J9.3', 'documented step: secret --list shows the live secret, secret --delete removes it', 'U_LIVE row marked live; delete exit 0',
    /U_LIVE\s+live/.test(l.out) && del.code === 0, { row: clip((l.out.match(/U_LIVE[^\n]*/) ?? [''])[0]), del: clip(del.out, 200) });
  const vStatic = fileVersion();
  add(J, 'J9.3b', 'with no live secret left, credentials.json is back to version 1.0', 'version 1.0', vStatic === '1.0', { version: vStatic });
  await ctx.restart(baselineBin);
  const h = await ctx.health();
  const bv = await ctx.cli(['--version']);
  add(J, 'J9.4', 'downgraded in place: the baseline server runs on the same data dir', 'health version = baseline --version',
    !!h && bv.out.includes(String(h.version)), { health: h?.version, cli: clip(bv.out, 80) });
  const l2 = await ctx.cli(['secret', '--list']);
  add(J, 'J9.5', 'baseline secret --list works and keeps the secrets and restrictions', 'exit 0; U_P, U_D deny fit-a, U_NP listed',
    l2.code === 0 && /U_P\s+persistent/.test(l2.out) && /U_D\s+persistent\s+deny\s+fit-a/.test(l2.out) && /U_NP\s+persistent/.test(l2.out), { exit: l2.code, list: clip(l2.out, 800) });
  const r = await hashOn(ctx, 'fit-a', 'U_P', V.U_P);
  add(J, 'J9.6', 'baseline server resolves {{secret.U_P}} after the downgrade', 'hash match', r.ok, r);
  const res = await ctx.tool('execute_command', { member_name: 'fit-a', command: 'curl -s http://127.0.0.1:9/ {{secret.U_D}}', timeout_s: 30 });
  add(J, 'J9.7', 'baseline still enforces deny on U_D', 'not run; Blocked', /Blocked/.test(res.text) && execOutcome(res).exitCode === -1, { text: clip(res.text, 200) });
}

// ---------------------------------------------------------------------------

async function main() {
  const o = parseArgs(process.argv.slice(2));
  fs.mkdirSync(o.out, { recursive: true });
  const rec = new Recorder();
  const startedAt = new Date().toISOString();
  const candVersion = (await new Promise((resolve) => {
    const c = spawn(o.binary, ['--version'], { windowsHide: true });
    let s = '';
    c.stdout.on('data', (d) => { s += d; });
    c.on('close', () => resolve(s));
    c.on('error', () => resolve(''));
  })).split(/\r?\n/)[0].trim();
  console.log(`candidate: ${candVersion} (${o.binary})`);
  let fatal = null;
  try {
    await phaseCandidate(o, rec);
    if (!o.noUpgrade) await phaseUpgrade(o, rec);
  } catch (err) {
    fatal = String(err && err.stack ? err.stack : err);
    rec.add('J0', 'J0.fatal', 'the suite ran to the end', 'no sandbox/driver failure', false, { error: clip(fatal, 1500) });
  }
  const summary = { ...rec.summary(), candidate: candVersion, host: os.hostname(), platform: `${process.platform}-${process.arch}`, startedAt, finishedAt: new Date().toISOString(), desktop: !!o.desktop };
  fs.writeFileSync(path.join(o.out, 'fitness-secrets-results.json'), JSON.stringify({ summary, records: rec.records }, null, 2));
  const md = [
    `# Secrets fitness: ${summary.verdict}`, '',
    `candidate ${candVersion} on ${summary.platform}; ${JSON.stringify(summary.counts)}`, '',
    '| id | status | check |', '|---|---|---|',
    ...rec.records.map((r) => `| ${r.id} | ${r.status} | ${r.title.replace(/\|/g, '/')} |`),
  ].join('\n');
  fs.writeFileSync(path.join(o.out, 'fitness-secrets-results.md'), `${md}\n`);
  console.log(`FITNESS-SUMMARY ${JSON.stringify(summary)}`);
  process.exit(fatal ? 2 : (summary.verdict === 'PASS' ? 0 : 1));
}

await main();
