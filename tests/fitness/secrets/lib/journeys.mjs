// The secrets fitness journeys. Each drives the sandboxed server the way a
// user does -- its `secret` CLI and its MCP tools over HTTP -- and records
// PASS/FAIL/SKIP/INFO with evidence through ctx.rec. See ../README.md for the
// journey list and the expected outcome of every check.

import fs from 'node:fs';
import path from 'node:path';
import {
  STATUS, SPECIAL_VALUES, uniqueValue, sha256Hex, hashCommand, echoCommand, stderrCommand,
  parseHash, actionable, shellKind,
} from './checks.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n = 400) => String(s ?? '').slice(0, n);

/** Errors seen along the way, judged together by J10. */
function noteError(ctx, kind, name, res, rule = 'fix') {
  ctx.errors.push({ kind, name, text: res.text, isError: res.isError, rule });
}

/** Run a command on a member; returns { res, out } (toolResult + execOutcome). */
async function exec(ctx, member, command, extra = {}) {
  const res = await ctx.tool('execute_command', { member_name: member, command, timeout_s: 60, ...extra });
  return { res, out: ctx.execOutcome(res) };
}

/** Value received by the member's shell, compared by hash (never printed). */
async function hashCheck(ctx, j, id, title, member, kind, name, value) {
  const { res, out } = await exec(ctx, member, hashCommand(kind, `{{secret.${name}}}`));
  const got = parseHash(out.stdout);
  return ctx.rec(j, id, title, `exit 0 and the member's shell received the exact value (sha256 ${sha256Hex(value).slice(0, 12)}...)`,
    out.exitCode === 0 && got === sha256Hex(value),
    { exitCode: out.exitCode, gotHash: got && got.slice(0, 12), stdout: clip(out.stdout, 200), stderr: clip(out.stderr), text: out.exitCode === -1 ? clip(res.text) : undefined });
}

async function setSecret(ctx, name, value, flags = [], bin) {
  const r = await ctx.cli(['secret', '--set', name, '-y', ...flags], { input: value, bin });
  if (r.code !== 0) throw new Error(`secret --set ${name} failed (exit ${r.code}): ${clip(r.out)}`);
  return r;
}

/** True when a refusal stopped the command before it ran. */
function refused(res, out, pattern) {
  return out.exitCode === -1 && pattern.test(res.text);
}

// ---------------------------------------------------------------------------
// Setup: members the journeys run on
// ---------------------------------------------------------------------------

export async function registerMembers(ctx, J = 'J0') {
  const isWin = process.platform === 'win32';
  const want = isWin
    ? [{ name: 'fit-a', shell: 'powershell5' }, { name: 'fit-b', shell: 'powershell5' }, { name: 'fit-gb', shell: 'gitbash' }]
    : [{ name: 'fit-a', shell: 'posix' }, { name: 'fit-b', shell: 'posix' }];
  const shells = [];
  for (const m of want) {
    const folder = path.join(ctx.root, 'work', m.name);
    fs.mkdirSync(folder, { recursive: true });
    const args = { member_type: 'local', friendly_name: m.name, work_folder: folder, llm_provider: 'none' };
    if (isWin) args.shell = m.shell;
    const res = await ctx.tool('register_member', args);
    let ok = !res.isError && /registered|added|\u2705|\[OK\]/i.test(res.text) && !/NOT registered/i.test(res.text);
    // The member really runs commands in the shell it was given.
    if (ok) {
      const kind = shellKind(m.shell);
      const probe = kind === 'posix' ? 'echo "SHELL=posix:$BASH_VERSION"' : "'SHELL=ps:' + $PSVersionTable.PSVersion.Major";
      const { out } = await exec(ctx, m.name, probe);
      ok = out.exitCode === 0 && (kind === 'posix' ? /SHELL=posix:\d/.test(out.stdout) : /SHELL=ps:\d/.test(out.stdout));
      if (ok && m.name !== 'fit-b') shells.push({ member: m.name, kind, shell: m.shell });
      ctx.rec(J, `${J}.${m.name}`, `register local member ${m.name} (${m.shell})`, 'registered and runs commands in that shell',
        m.name === 'fit-gb' && !ok ? STATUS.SKIP : ok, { register: clip(res.text, 200), probe: clip(out.stdout || out.stderr, 120) });
    } else {
      ctx.rec(J, `${J}.${m.name}`, `register local member ${m.name} (${m.shell})`, 'registered',
        m.name === 'fit-gb' ? STATUS.SKIP : STATUS.FAIL, { register: clip(res.text, 300) });
    }
  }
  return shells;
}

// ---------------------------------------------------------------------------
// J1: a persistent secret survives a server restart
// ---------------------------------------------------------------------------

export async function j1Persistent(ctx) {
  const J = 'J1';
  const v = uniqueValue('persist-Value', ctx.tag);
  ctx.values.push(v);
  const set = await ctx.cli(['secret', '--set', 'FIT_P', '-y'], { input: v });
  ctx.rec(J, 'J1.1', 'apra-fleet secret --set FIT_P -y stores it persistently', 'exit 0, says stored',
    set.code === 0 && /stored/i.test(set.out), { exit: set.code, out: clip(set.out) });
  const list = await ctx.cli(['secret', '--list']);
  ctx.rec(J, 'J1.2', 'secret --list shows FIT_P as persistent, allow, all members', 'a FIT_P row with persistent / allow / *',
    /FIT_P\s+persistent\s+allow\s+\*/.test(list.out), { out: clip(list.out, 600) });
  await hashCheck(ctx, J, 'J1.3', '{{secret.FIT_P}} resolves in execute_command', 'fit-a', ctx.shells[0].kind, 'FIT_P', v);
  await ctx.restart();
  await hashCheck(ctx, J, 'J1.4', 'after a server restart {{secret.FIT_P}} still resolves to the same value', 'fit-a', ctx.shells[0].kind, 'FIT_P', v);
}

// ---------------------------------------------------------------------------
// J2: expiry -- static TTL, session tier, live secret
// ---------------------------------------------------------------------------

export async function j2Expiry(ctx) {
  const J = 'J2';
  const kind = ctx.shells[0].kind;
  // Static secret with a TTL.
  const v = uniqueValue('ttl-Value', ctx.tag);
  ctx.values.push(v);
  await setSecret(ctx, 'FIT_TTL', v);
  const upd = await ctx.cli(['secret', '--update', 'FIT_TTL', '--ttl', '6']);
  ctx.rec(J, 'J2.1', 'secret --update FIT_TTL --ttl 6 sets an expiry', 'exit 0', upd.code === 0, { exit: upd.code, out: clip(upd.out) });
  await hashCheck(ctx, J, 'J2.2', 'before expiry {{secret.FIT_TTL}} resolves', 'fit-a', kind, 'FIT_TTL', v);
  await sleep(8000);
  {
    const { res, out } = await exec(ctx, 'fit-a', `echo {{secret.FIT_TTL}}`);
    noteError(ctx, 'expired (persistent)', 'FIT_TTL', res);
    ctx.rec(J, 'J2.3', 'after the TTL the command is refused, loudly, naming the secret', 'not run; error says FIT_TTL has expired',
      refused(res, out, /FIT_TTL[\s\S]*expired/i), { isError: res.isError, text: clip(res.text) });
  }
  const list = await ctx.cli(['secret', '--list']);
  ctx.rec(J, 'J2.4', 'secret --list keeps the expired record and marks it [expired]', 'FIT_TTL row with [expired]',
    /FIT_TTL[^\n]*\[expired\]/.test(list.out), { out: clip(list.out, 600) });

  // Session tier (persist:false): credential_store_set waits for an OOB delivery.
  if (!ctx.desktop) {
    const res = await ctx.tool('credential_store_set', { name: 'FIT_S', prompt: 'fitness session secret', persist: false });
    ctx.rec(J, 'J2.5', 'headless: credential_store_set persist:false says how to store the value instead', 'not stored; text names apra-fleet secret --set',
      /apra-fleet secret --set/.test(res.text) && !/\[OK\]/.test(res.text), { isError: res.isError, text: clip(res.text, 500) });
    ctx.rec(J, 'J2.6', 'session secret delivered by the CLI, usable, expires on its TTL', 'needs an interactive desktop (--simulate-desktop)', STATUS.SKIP, { reason: 'headless sandbox: credential_store_set cannot wait for a delivery' });
  } else {
    const sv = uniqueValue('session-Value', ctx.tag);
    ctx.values.push(sv);
    const r = await ctx.storeViaTool({ name: 'FIT_S', prompt: 'fitness session secret', persist: false, ttl_seconds: 10 }, sv, ['--persist:false']);
    ctx.rec(J, 'J2.5', 'credential_store_set persist:false + `secret --set FIT_S --persist:false -y` delivery stores a session secret', '[OK] FIT_S stored [session]',
      /\[OK\] FIT_S stored \[session\]/.test(r.tool.text), { tool: clip(r.tool.text, 300), cli: clip(r.cli.out, 300) });
    await hashCheck(ctx, J, 'J2.6', 'the session secret resolves in execute_command', 'fit-a', kind, 'FIT_S', sv);
    const list = await ctx.cli(['secret', '--list']);
    ctx.rec(J, 'J2.7', 'nothing about the session secret is written to disk (secret --list reads credentials.json)', 'no FIT_S row',
      !/FIT_S\b/.test(list.out), { out: clip(list.out, 600) });
    await sleep(11000);
    const { res, out } = await exec(ctx, 'fit-a', `echo {{secret.FIT_S}}`);
    noteError(ctx, 'expired (session)', 'FIT_S', res);
    ctx.rec(J, 'J2.8', 'after its TTL the session secret is refused, naming it', 'not run; FIT_S ... expired',
      refused(res, out, /FIT_S[\s\S]*expired/i), { isError: res.isError, text: clip(res.text) });
    const sv2 = uniqueValue('session2-Value', ctx.tag);
    ctx.values.push(sv2);
    const r2 = await ctx.storeViaTool({ name: 'FIT_S2', prompt: 'fitness session secret 2', persist: false }, sv2, ['--persist:false']);
    await hashCheck(ctx, J, 'J2.9', 'a second session secret (no TTL) resolves', 'fit-a', kind, 'FIT_S2', sv2);
    await ctx.restart();
    const after = await exec(ctx, 'fit-a', `echo {{secret.FIT_S2}}`);
    ctx.rec(J, 'J2.10', 'a session secret is gone after a server restart', 'not run; FIT_S2 not found',
      refused(after.res, after.out, /FIT_S2[\s\S]*not found/i), { first: clip(r2.tool.text, 120), text: clip(after.res.text) });
  }

  // Live secret: a helper mints a token bound to a persistent seed.
  const seed = uniqueValue('seed', ctx.tag).replace(/[^A-Za-z0-9-]/g, '');
  ctx.values.push(seed);
  ctx.liveToken = `${seed}-L`;
  ctx.values.push(ctx.liveToken);
  await setSecret(ctx, 'FIT_SEED', seed);
  ctx.liveFlag = path.join(ctx.root, 'live-stop.flag');
  const script = process.platform === 'win32'
    ? `if (Test-Path '${ctx.liveFlag}') { exit 1 }; @{ token = {{secret.FIT_SEED}} + '-L'; expires_at = [DateTimeOffset]::UtcNow.AddSeconds(25).ToString('o') } | ConvertTo-Json -Compress`
    : `[ -e '${ctx.liveFlag}' ] && exit 1; e=$(date -u -d '+25 sec' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+25S +%Y-%m-%dT%H:%M:%SZ); printf '{"token":"%s-L","expires_at":"%s"}' {{secret.FIT_SEED}} "$e"`;
  const reg = await ctx.cli(['secret', '--live', 'FIT_LIVE', '--inline', '-'], { input: script });
  ctx.rec(J, 'J2.11', 'secret --live FIT_LIVE --inline - registers a helper after one test run', 'exit 0, prints only "OK: expires <time>"',
    reg.code === 0 && /^OK: expires \S+/m.test(reg.out) && !reg.out.includes(ctx.liveToken), { exit: reg.code, out: clip(reg.out) });
  await hashCheck(ctx, J, 'J2.12', '{{secret.FIT_LIVE}} resolves to the minted token', 'fit-a', kind, 'FIT_LIVE', ctx.liveToken);
  const st = await ctx.tool('fleet_status', {});
  ctx.rec(J, 'J2.13', 'fleet_status lists the live secret with its state, never the token', 'a "live secret FIT_LIVE" line, state ok, no token',
    /live secret FIT_LIVE[^\n]*ok/i.test(st.text) && !st.text.includes(ctx.liveToken), { line: clip((st.text.match(/[^\n]*live secret FIT_LIVE[^\n]*/) ?? [''])[0], 300) });
  const cl = await ctx.tool('credential_store_list', {});
  ctx.rec(J, 'J2.14', 'credential_store_list shows the live expiry per token', '"per token" expiry for FIT_LIVE',
    /"name": "FIT_LIVE"[\s\S]*?"expiry": "per token/.test(cl.text), { text: clip(cl.text.slice(Math.max(0, cl.text.indexOf('FIT_LIVE') - 20)), 300) });
  // The helper now fails: once the token expires, use must fail loudly.
  fs.writeFileSync(ctx.liveFlag, 'stop');
  await sleep(28000);
  const { res, out } = await exec(ctx, 'fit-a', `echo {{secret.FIT_LIVE}}`);
  noteError(ctx, 'live helper failed', 'FIT_LIVE', res, /exit code 1/);
  ctx.rec(J, 'J2.15', 'after the token expires and the helper fails, use is refused naming the live secret and the cause', 'not run; E-LIVE-SECRET, FIT_LIVE, exit code 1',
    refused(res, out, /FIT_LIVE/) && /exit code 1/i.test(res.text) && !res.text.includes(ctx.liveToken), { isError: res.isError, text: clip(res.text, 500) });
  fs.rmSync(ctx.liveFlag, { force: true });
}

// ---------------------------------------------------------------------------
// J3 + J4: substitution in the member's real shell, and output redaction
// ---------------------------------------------------------------------------

export async function j3Substitution(ctx) {
  const J = 'J3';
  ctx.specials = [];
  for (let i = 0; i < SPECIAL_VALUES.length; i += 1) {
    const name = `FIT_V${i}`;
    const value = `${ctx.tag}:${SPECIAL_VALUES[i]}`;
    ctx.values.push(value);
    ctx.specials.push({ name, value });
    await setSecret(ctx, name, value);
  }
  for (const sh of ctx.shells) {
    for (const { name, value } of ctx.specials) {
      await hashCheck(ctx, J, `J3.${sh.shell}.${name}`, `${sh.shell}: ${name} ${JSON.stringify(value.slice(0, 40))} arrives byte-exact`, sh.member, sh.kind, name, value);
    }
  }
}

export async function j4Redaction(ctx) {
  const J = 'J4';
  for (const sh of ctx.shells) {
    for (const { name, value } of ctx.specials) {
      const { res, out } = await exec(ctx, sh.member, echoCommand(sh.kind, `{{secret.${name}}}`));
      const all = `${res.text}\n${out.stdout}\n${out.stderr}\n${JSON.stringify(res.structured ?? {})}`;
      ctx.rec(J, `J4.out.${sh.shell}.${name}`, `${sh.shell}: echoing ${name} shows [REDACTED], never the value`, 'exit 0, stdout V=[REDACTED], value absent from the whole result',
        out.exitCode === 0 && /V=\[REDACTED\]/.test(out.stdout) && !all.includes(value), { stdout: clip(out.stdout, 200), leaked: all.includes(value) });
    }
    const { name, value } = ctx.specials[4];
    const { res, out } = await exec(ctx, sh.member, stderrCommand(sh.kind, `{{secret.${name}}}`));
    const all = `${res.text}\n${out.stdout}\n${out.stderr}\n${JSON.stringify(res.structured ?? {})}`;
    ctx.rec(J, `J4.err.${sh.shell}`, `${sh.shell}: a failing command writing the value to stderr is redacted too`, 'exit 3, stderr E=[REDACTED], value absent',
      out.exitCode === 3 && /E=\[REDACTED\]/.test(out.stderr) && !all.includes(value), { exitCode: out.exitCode, stderr: clip(out.stderr, 200), leaked: all.includes(value) });
  }
  const cl = await ctx.tool('credential_store_list', {});
  const list = await ctx.cli(['secret', '--list']);
  const st = await ctx.tool('fleet_status', {});
  const leaks = ctx.values.filter((v) => cl.text.includes(v) || list.out.includes(v) || st.text.includes(v));
  ctx.rec(J, 'J4.lists', 'credential_store_list, secret --list and fleet_status never show a value', 'no stored value in any of them',
    leaks.length === 0, { leakedCount: leaks.length });
}

// ---------------------------------------------------------------------------
// J5: network_policy deny, and confirm is gone
// ---------------------------------------------------------------------------

export async function j5Deny(ctx) {
  const J = 'J5';
  const v = uniqueValue('deny-Value', ctx.tag);
  ctx.values.push(v);
  await setSecret(ctx, 'FIT_DENY', v, ['--deny']);
  const T = '{{secret.FIT_DENY}}';
  const blocked = [
    ['curl', `curl -s -H ${T} http://127.0.0.1:9/`],
    ['wget', `wget -q --header ${T} http://127.0.0.1:9/`],
    ['Invoke-WebRequest', `Invoke-WebRequest -Uri http://127.0.0.1:9/ -Headers @{ a = ${T} }`],
    ['Invoke-RestMethod', `Invoke-RestMethod -Uri http://127.0.0.1:9/ -Body ${T}`],
    ['ssh', `ssh -o BatchMode=yes nobody@127.0.0.1 ${T}`],
    ['git push', `git push origin ${T}`],
    ['git -C dir fetch', `git -C . fetch ${T}`],
    ['git.exe ls-remote', `git.exe ls-remote ${T}`],
    ['quoted "git" clone', `"git" clone ${T}`],
    ['& git pull', `echo x & git pull ${T}`],
    ['git remote update', `git remote update ${T}`],
  ];
  for (const [label, command] of blocked) {
    const { res, out } = await exec(ctx, 'fit-a', command);
    if (label === 'curl') noteError(ctx, 'deny', 'FIT_DENY', res, /network_policy=deny/);
    ctx.rec(J, `J5.block.${label}`, `deny blocks: ${label}`, 'not run; "Blocked: credential \\"FIT_DENY\\""',
      refused(res, out, /Blocked: credential "FIT_DENY"/), { isError: res.isError, text: clip(res.text, 200) });
  }
  {
    const { res, out } = await exec(ctx, 'fit-a', `echo ok ${T}`, { restart_command: `curl http://127.0.0.1:9/ ${T}` });
    ctx.rec(J, 'J5.block.restart_command', 'deny also checks restart_command', 'not run; Blocked',
      refused(res, out, /Blocked: credential "FIT_DENY"/), { text: clip(res.text, 200) });
  }
  {
    const kind = ctx.shells[0].kind;
    const { out } = await exec(ctx, 'fit-a', echoCommand(kind, T));
    ctx.rec(J, 'J5.allow.echo', 'deny: a command with no network word runs (output redacted)', 'exit 0, V=[REDACTED]',
      out.exitCode === 0 && /V=\[REDACTED\]/.test(out.stdout), { exitCode: out.exitCode, stdout: clip(out.stdout, 120) });
    const g = await exec(ctx, 'fit-a', `git status --short; echo ${T}`);
    ctx.rec(J, 'J5.allow.git-local', 'deny: local git (status) is not blocked', 'the command runs (has an exit code), no Blocked text',
      g.out.exitCode !== -1 && !/Blocked/.test(g.res.text), { exitCode: g.out.exitCode, text: clip(g.res.text, 200) });
  }
  // confirm is not a policy any more.
  const c1 = await ctx.tool('credential_store_set', { name: 'FIT_CONF', prompt: 'x', network_policy: 'confirm' });
  ctx.rec(J, 'J5.confirm.tool', 'credential_store_set network_policy:confirm is refused with the rule', 'isError; says allow or deny; nothing collected',
    c1.isError && /allow or deny/.test(c1.text), { isError: c1.isError, text: clip(c1.text, 300) });
  const c2 = await ctx.cli(['secret', '--update', 'FIT_DENY', '--confirm']);
  ctx.rec(J, 'J5.confirm.cli', 'secret --update NAME --confirm is refused and names the choice', 'exit 1; says allow or deny',
    c2.code !== 0 && /allow or deny|--allow|--deny/.test(c2.out), { exit: c2.code, out: clip(c2.out, 300) });
  const l = await ctx.cli(['secret', '--list']);
  ctx.rec(J, 'J5.policy-kept', 'the refused --confirm changed nothing: FIT_DENY is still deny', 'FIT_DENY row with deny',
    /FIT_DENY\s+persistent\s+deny/.test(l.out), { out: clip(l.out, 600) });
}

// ---------------------------------------------------------------------------
// J6: members scoping
// ---------------------------------------------------------------------------

export async function j6Members(ctx) {
  const J = 'J6';
  const kind = ctx.shells[0].kind;
  const v = uniqueValue('scoped-Value', ctx.tag);
  ctx.values.push(v);
  await setSecret(ctx, 'FIT_SCOPED', v, ['--members', 'fit-a']);
  await hashCheck(ctx, J, 'J6.1', 'a secret scoped to fit-a resolves on fit-a', 'fit-a', kind, 'FIT_SCOPED', v);
  const { res, out } = await exec(ctx, 'fit-b', hashCommand(kind, '{{secret.FIT_SCOPED}}'));
  noteError(ctx, 'member not allowed', 'FIT_SCOPED', res, /not accessible to member 'fit-b'\. Allowed: fit-a/);
  ctx.rec(J, 'J6.2', 'the same secret is refused on fit-b, naming the secret and the member', "not run; FIT_SCOPED not accessible to member 'fit-b'",
    refused(res, out, /FIT_SCOPED[\s\S]*fit-b/), { isError: res.isError, text: clip(res.text, 300) });
  const up = await ctx.tool('credential_store_update', { name: 'FIT_SCOPED', members: 'fit-a,fit-b' });
  ctx.rec(J, 'J6.3', 'credential_store_update members fit-a,fit-b', 'not an error', !up.isError, { text: clip(up.text, 200) });
  await hashCheck(ctx, J, 'J6.4', 'after the update fit-b may use it', 'fit-b', kind, 'FIT_SCOPED', v);
}

// ---------------------------------------------------------------------------
// J7: update/delete semantics; lists never show values; live names guarded
// ---------------------------------------------------------------------------

export async function j7UpdateDelete(ctx) {
  const J = 'J7';
  const kind = ctx.shells[0].kind;
  const v1 = uniqueValue('upd-Value1', ctx.tag);
  const v2 = uniqueValue('upd-Value2', ctx.tag);
  ctx.values.push(v1, v2);
  await setSecret(ctx, 'FIT_UPD', v1);
  const up = await ctx.tool('credential_store_update', { name: 'FIT_UPD', network_policy: 'deny', members: 'fit-a' });
  const cl = await ctx.tool('credential_store_list', {});
  const entry = (() => { try { return JSON.parse(cl.text).find((e) => e.name === 'FIT_UPD'); } catch { return null; } })();
  ctx.rec(J, 'J7.1', 'credential_store_update sets deny + members; credential_store_list shows them, no value', 'FIT_UPD: deny, members fit-a; no value field',
    !up.isError && entry?.network_policy === 'deny' && entry?.members === 'fit-a' && !cl.text.includes(v1), { entry, update: clip(up.text, 200) });
  const reset = await ctx.cli(['secret', '--set', 'FIT_UPD', '-y'], { input: v2 });
  const l = await ctx.cli(['secret', '--list']);
  ctx.rec(J, 'J7.2', 're-set with secret --set keeps the restrictions and says so', 'exit 0, "Kept existing restrictions", still deny / fit-a',
    reset.code === 0 && /Kept existing restrictions/i.test(reset.out) && /FIT_UPD\s+persistent\s+deny\s+fit-a/.test(l.out), { out: clip(reset.out, 300), list: clip((l.out.match(/FIT_UPD[^\n]*/) ?? [''])[0]) });
  await hashCheck(ctx, J, 'J7.3', 'the re-set value is the one used', 'fit-a', kind, 'FIT_UPD', v2);
  const del = await ctx.tool('credential_store_delete', { name: 'FIT_UPD' });
  ctx.rec(J, 'J7.4', 'credential_store_delete FIT_UPD', 'not an error, says deleted', !del.isError && /deleted/i.test(del.text), { text: clip(del.text, 200) });
  {
    const { res, out } = await exec(ctx, 'fit-a', 'echo {{secret.FIT_UPD}}');
    noteError(ctx, 'missing', 'FIT_UPD', res);
    ctx.rec(J, 'J7.5', 'a deleted secret is refused by name', 'not run; FIT_UPD not found', refused(res, out, /FIT_UPD[\s\S]*not found/i), { isError: res.isError, text: clip(res.text, 300) });
  }
  const cdel = await ctx.cli(['secret', '--delete', 'FIT_V0']);
  const after = await ctx.cli(['secret', '--list']);
  ctx.rec(J, 'J7.6', 'secret --delete removes it from the list', 'exit 0; no FIT_V0 row', cdel.code === 0 && !/\bFIT_V0\b/.test(after.out), { exit: cdel.code, out: clip(cdel.out) });
  // Live names: the MCP tools refuse them and point at the CLI.
  for (const [tool, args] of [['credential_store_set', { name: 'FIT_LIVE', prompt: 'x' }], ['credential_store_update', { name: 'FIT_LIVE', network_policy: 'deny' }], ['credential_store_delete', { name: 'FIT_LIVE' }]]) {
    const r = await ctx.tool(tool, args);
    noteError(ctx, `${tool} on a live secret`, 'FIT_LIVE', r);
    ctx.rec(J, `J7.live.${tool}`, `${tool} refuses a live secret and names the CLI`, 'isError; FIT_LIVE; apra-fleet secret',
      r.isError && /FIT_LIVE/.test(r.text) && /apra-fleet secret/.test(r.text), { isError: r.isError, text: clip(r.text, 300) });
  }
  const bound = await ctx.cli(['secret', '--delete', 'FIT_SEED']);
  // The CLI names the live secret holding it (the user typed FIT_SEED) and the fix.
  ctx.errors.push({ kind: 'delete bound (CLI)', name: 'FIT_LIVE', text: bound.out, isError: bound.code !== 0, rule: 'fix' });
  ctx.rec(J, 'J7.bound', 'a secret bound to a live helper cannot be deleted', 'exit != 0; "in use by: FIT_LIVE"',
    bound.code !== 0 && /in use by: FIT_LIVE/.test(bound.out), { exit: bound.code, out: clip(bound.out, 300) });
}

// ---------------------------------------------------------------------------
// J10: every refusal seen above names the secret and the fix
// ---------------------------------------------------------------------------

// A missing/expired/misused secret is the caller's to fix, so its refusal names
// the fix. A policy refusal (deny, a member not allowed) and a failed live
// helper are the operator's: they name the secret and the exact rule or cause,
// and deliberately do not tell the caller how to lift the restriction (a
// member never escalates its own access).
export async function j10Actionable(ctx) {
  const J = 'J10';
  for (const e of ctx.errors) {
    const a = actionable(e.text, e.name);
    if (e.rule === 'fix') {
      ctx.rec(J, `J10.${e.kind}`, `${e.kind}: the error names ${e.name} and how to fix it`, 'names the secret and a fix (a command, tool or flag)',
        a.namesSecret && a.namesFix, { ...a, text: clip(e.text, 300) });
    } else {
      const namesRule = e.rule.test(e.text);
      ctx.rec(J, `J10.${e.kind}`, `${e.kind}: the error names ${e.name} and the exact rule or cause`, `names the secret and matches ${e.rule}`,
        a.namesSecret && namesRule, { namesSecret: a.namesSecret, namesRule, text: clip(e.text, 300) });
    }
    ctx.rec(J, `J10.${e.kind}.isError`, `${e.kind}: the refusal is an MCP error result`, 'isError true', e.isError, { isError: e.isError });
  }
}

// ---------------------------------------------------------------------------
// J11: register_member's password field and secrets
// ---------------------------------------------------------------------------

export async function j11RegisterMember(ctx) {
  const J = 'J11';
  const folder = path.join(ctx.root, 'work', 'fit-remote');
  const base = { member_type: 'remote', friendly_name: 'fit-remote', host: '127.0.0.1', port: 1, username: 'nobody', work_folder: process.platform === 'win32' ? 'C:\\fit-remote' : '/tmp/fit-remote', llm_provider: 'none', auth_type: 'password' };
  // An unknown name in the password field is collected out of band and stored
  // persistent with policy deny (release notes).
  if (!ctx.desktop) {
    const missing = await ctx.tool('register_member', { ...base, password: '{{secret.FIT_NOPE}}' });
    ctx.rec(J, 'J11.1', 'headless: register_member with an unknown {{secret.NAME}} password says how to store it', 'not registered; names FIT_NOPE and apra-fleet secret --set',
      /FIT_NOPE/.test(missing.text) && /apra-fleet secret --set/.test(missing.text), { isError: missing.isError, text: clip(missing.text, 400) });
  } else {
    const nv = uniqueValue('nope-Value', ctx.tag);
    ctx.values.push(nv);
    const pending = ctx.tool('register_member', { ...base, password: '{{secret.FIT_NOPE}}' }, 180000);
    let cli = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await sleep(3000);
      cli = await ctx.cli(['secret', '--set', 'FIT_NOPE', '-y'], { input: nv });
      if (!/No waiting request|Nothing is waiting/i.test(cli.out)) break;
    }
    const r = await Promise.race([pending, sleep(150000).then(() => ({ isError: true, text: 'register_member did not return within 150s' }))]);
    const l = await ctx.cli(['secret', '--list']);
    ctx.rec(J, 'J11.1', 'register_member collects an unknown {{secret.NAME}} password and stores it persistent + deny', 'delivered; FIT_NOPE persistent deny; registration then fails on the unreachable host',
      /FIT_NOPE\s+persistent\s+deny/.test(l.out) && /NOT registered|fail|refused|ECONNREFUSED/i.test(r.text), { cli: clip(cli?.out, 200), tool: clip(r.text, 300), row: clip((l.out.match(/FIT_NOPE[^\n]*/) ?? [''])[0]) });
  }
  const live = await ctx.tool('register_member', { ...base, password: '{{secret.FIT_LIVE}}' });
  noteError(ctx, 'register_member live', 'FIT_LIVE', live);
  ctx.rec(J, 'J11.2', 'register_member refuses a live secret as a password', 'not registered; names FIT_LIVE, live secret',
    /FIT_LIVE/.test(live.text) && /live/i.test(live.text), { isError: live.isError, text: clip(live.text, 300) });
  const ml = await ctx.tool('list_members', {});
  ctx.rec(J, 'J11.3', 'no member was registered by the refused calls', 'fit-remote absent from list_members', !/fit-remote/.test(ml.text), { folder, text: clip(ml.text, 200) });
}
