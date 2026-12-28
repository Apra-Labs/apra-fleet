/**
 * What the sprints of cloud orders run on the members: the process of each
 * prompt, written down so that it can be ended also after this server was
 * restarted. Ends the exact process it recorded and what that started, never
 * one found by a name or a folder.
 *
 * A pid says little once its process is gone, because it is used again. So
 * each record also has the start of the process (and the boot, where the start
 * alone does not tell). The member compares it and ends the process in one
 * command. Without that mark a process is never ended:
 *   gone, or another start   the recorded process has ended
 *   the same start           it runs: ended, and looked at again
 *   no answer, no mark       cannot be told: it counts as running
 *
 * A prompt that went to an interactive session has no process of its own. The
 * session belongs to a person, so it is never ended: the prompt is over when
 * the session answers the message, also after a restart, or its process is gone.
 *
 * Only sprints with the id of an order are recorded. A local sprint is not.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOsCommands } from '../os/index.js';
import { wrapPowerShellEncoded } from '../os/windows.js';
import type { Agent } from '../types.js';
import { getAgentOS, getAgentShell, isPosixShell } from '../utils/agent-helpers.js';
import { escapeShellArg } from '../utils/shell-escape.js';
import type { DispatchPid } from '../utils/dispatch-pid-hook.js';
import { writeAtomic } from './cloud-command-state.js';
import { logSafe } from './cloud-http.js';

export const CLOUD_ORDER_WORK_FILE = 'cloud-order-work.json';
/** The id of a sprint that an order started (the supervisor gives it). */
export const ORDER_SPRINT_ID_RE = /^cloud-([0-9A-HJKMNP-TV-Z]{26})$/;

const LOOK_TIMEOUT_MS = 20 * 1000;
const END_TIMEOUT_MS = 60 * 1000;
const FORMAT = 1;
const CLEAR_HELP = 'Delete it once nothing works for a sprint of the cloud on the members.';
const MARK_RE = /^[A-Za-z0-9:-]{3,120}$/;

export interface WorkRecord {
  sprintId: string;
  memberId: string;
  /** null: a prompt whose process nobody here can name. */
  pid: number | null;
  /** The start of the process. null: it could not be read, so it is never ended. */
  mark: string | null;
  /** The server that saw it: only that one knows when a prompt without a pid is over. */
  server: string;
  at: number;
  /** The message that took the prompt to an interactive session. `pid` is the session then: it is looked at, never ended. */
  message?: string;
}

/**
 * ended: nothing recorded runs. session: an interactive session may still work
 * on it, and this ends by itself. silent: no answer, or not confirmed; asked
 * again it may end. unknown: nobody can tell, or it is not certain that the
 * process is ours. running: it was asked to end and still runs.
 */
export type EndResult = 'ended' | 'session' | 'silent' | 'unknown' | 'running';
const WORSE: readonly EndResult[] = ['ended', 'session', 'silent', 'unknown', 'running'];

export interface OrderWorkDeps {
  file: string;
  now(): number;
  log(msg: string): void;
  getMember(id: string): Agent | undefined;
  exec(agent: Agent, command: string, timeoutMs: number): Promise<{ stdout: string }>;
  /** The prompt of the sprint on the member, ended by this server (stop_prompt). */
  stopPrompt(memberId: string, sprintId: string): Promise<'stopped' | 'not_running' | 'not_confirmed' | 'member_not_found'>;
  /** The pid of the prompt that runs on the member now, as this server knows it. */
  currentPid(memberId: string): number | undefined;
}

export interface OrderWork {
  note(d: DispatchPid): void;
  /** An interactive session answered this message. */
  answered(message: string): void;
  /** What is left of a sprint on a member, and what a person can do about it. A sentence for a person; `file`: how it names the file of the record (default: its path). */
  hint(sprintId: string, memberId: string, file?: string): string;
  /** Ends what is left of a sprint on a member, and says whether all of it is gone. */
  end(sprintId: string, memberId: string): Promise<EndResult>;
  /** What is recorded: throws when the file cannot be read. */
  records(): WorkRecord[];
  idle(): Promise<void>;
}

/** sh functions: `id PID` prints the mark of a process, `gone` or `unknown`. */
const POSIX_ID = [
  'id() {',
  'if [ -r /proc/self/stat ]; then',
  // The name in the second field may hold anything, so the fields count from its last ")".
  'fs=$(sed -n "1s/^.*) //p" "/proc/$1/stat" 2>/dev/null);',
  'if [ -z "$fs" ]; then if [ -d "/proc/$1" ]; then echo unknown; else echo gone; fi; return; fi;',
  'fb=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null);',
  'set -- $fs; case "$1" in Z|X|x) echo gone; return;; esac;',
  'shift 19; if [ -n "$fb" ] && [ -n "$1" ]; then echo "l-$fb-$1"; else echo unknown; fi;',
  'else',
  'ps -o pid= -p $$ >/dev/null 2>&1 || { echo unknown; return; };',
  'fs=$(TZ=UTC0 LC_ALL=C ps -o stat= -o lstart= -p "$1" 2>/dev/null);',
  'set -- $fs; case "$1" in ""|Z*) echo gone; return;; esac;',
  'shift; fb=$(sysctl -n kern.bootsessionuuid 2>/dev/null);',
  'if [ -n "$fb" ] && [ $# -eq 5 ]; then echo "m-$fb-$1-$2-$3-$4-$5"; else echo unknown; fi;',
  'fi; }',
].join(' ');

/** PowerShell: `Get-Mark PID`, the same. */
const PS_ID = `$ProgressPreference = 'SilentlyContinue'; function Get-Mark($n) {`
  + ` try { $x = Get-Process -Id $n -ErrorAction Stop } catch { if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId*') { return 'gone' }; return 'unknown' };`
  + ` try { if ($x.HasExited) { return 'gone' }; return 'w-' + $x.StartTime.ToFileTimeUtc() } catch { return 'unknown' } }`;

const posixScript = (body: string): string => `sh -c ${escapeShellArg(`${POSIX_ID}; ${body}`)}`;
const psLook = (pids: number[]): string => wrapPowerShellEncoded(`${PS_ID}; foreach ($p in @(${pids.join(',')})) { [Console]::Out.WriteLine("fleet-work $p $(Get-Mark $p);") }`);

type Shell = { os: ReturnType<typeof getAgentOS>; shell: ReturnType<typeof getAgentShell> };

/** Prints one line `fleet-work <pid> <mark>;` for each pid. */
export function lookCommand(pids: number[], { os }: Shell): string {
  if (os === 'windows') return psLook(pids);
  return posixScript(`for p in ${pids.join(' ')}; do echo "fleet-work $p $(id "$p");"; done`);
}

/**
 * Ends the process when it still is the recorded one, with everything below
 * it, and prints a line for each of them that is left. The last line is
 * `fleet-work-end`, else the answer says nothing.
 */
export function endCommand(pid: number, mark: string, { os, shell }: Shell): string {
  if (!MARK_RE.test(mark) || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('not a recorded process');
  if (os !== 'windows') {
    return posixScript([
      'tree() { echo "$1"; for c in $(pgrep -P "$1" 2>/dev/null); do tree "$c"; done; }',
      'l=""',
      `if [ "$(id ${pid})" = "${mark}" ]; then for p in $(tree ${pid}); do l="$l $p=$(id "$p")"; done; ${getOsCommands(os, shell).killPid(pid)}; fi`,
      'n=0; while [ $n -lt 5 ]; do r=""; for e in $l; do [ "${e#*=}" != gone ] && [ "$(id "${e%%=*}")" = "${e#*=}" ] && r="$r $e"; done; [ -z "$r" ] && break; n=$((n+1)); sleep 1; done',
      'for e in $r; do echo "fleet-work ${e%%=*} ${e#*=};"; done',
      `s=$(id ${pid}); if [ "$s" = unknown ]; then echo "fleet-work ${pid} unknown;"; fi`,
      'echo fleet-work-end',
    ].join('; '));
  }
  const ps = wrapPowerShellEncoded([
    PS_ID,
    `$n = ${pid}; $m = '${mark}'; $l = @{}`,
    // The open handle keeps the number of the process from being used again until this is over.
    `$x = Get-Process -Id $n -ErrorAction SilentlyContinue; if ($x) { try { $null = $x.Handle } catch {} }`,
    `$s = Get-Mark $n; if ($s -eq 'unknown') { [Console]::Out.WriteLine("fleet-work $n unknown;") }`,
    'if ($s -eq $m) {'
      + ' $k = @{}; $c = @{}; Get-CimInstance -Query \'SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process\' | ForEach-Object { $q = [int]$_.ProcessId; $c[$q] = $_.CreationDate; $k[[int]$_.ParentProcessId] += ,$q };'
      + ' $w = New-Object Collections.Queue; $w.Enqueue($n);'
      + ' while ($w.Count) { $q = $w.Dequeue(); if ($l.ContainsKey($q)) { continue }; $l[$q] = Get-Mark $q; foreach ($h in $k[$q]) { if ($h -ne $q -and $c[$h] -ge $c[$q]) { $w.Enqueue($h) } } };'
      + ' cmd /c "taskkill /F /T /PID $n >nul 2>&1"; $global:LASTEXITCODE = 0;'
      + ' foreach ($q in @($l.Keys)) { if ($l[$q] -like \'w-*\' -and (Get-Mark $q) -eq $l[$q]) { try { Stop-Process -Id $q -Force -ErrorAction Stop } catch {} } } }',
    `for ($i = 0; $i -lt 20; $i++) { $r = @($l.Keys | Where-Object { $l[$_] -like 'w-*' -and (Get-Mark $_) -eq $l[$_] }); if (-not $r.Count) { break }; Start-Sleep -Milliseconds 250 }`,
    `foreach ($q in $r) { [Console]::Out.WriteLine("fleet-work $q $($l[$q]);") }`,
    `[Console]::Out.WriteLine('fleet-work-end')`,
  ].join('; '));
  if (!isPosixShell(os, shell)) return ps;
  // Git Bash: its own tree kill first (an exec breaks the parent chain that Windows knows).
  return `case "$(${psLook([pid])})" in *'fleet-work ${pid} ${mark};'*) ${getOsCommands(os, shell).killPid(pid)};; esac; ${ps}`;
}

function parse(stdout: string): Map<number, string> {
  const out = new Map<number, string>();
  // What a shell profile printed may stand before it in the line.
  for (const m of stdout.matchAll(/fleet-work (\d{1,10}) ([A-Za-z0-9:-]{1,120});/gm)) out.set(Number(m[1]), m[2]);
  return out;
}

function readRecord(v: unknown): WorkRecord | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as WorkRecord;
  const ok = typeof r.sprintId === 'string' && ORDER_SPRINT_ID_RE.test(r.sprintId) && typeof r.memberId === 'string' && typeof r.server === 'string' && Number.isFinite(r.at)
    && (r.pid === null || (Number.isSafeInteger(r.pid) && r.pid > 0)) && (r.mark === null || (typeof r.mark === 'string' && MARK_RE.test(r.mark)))
    && (r.message === undefined || typeof r.message === 'string');
  return ok ? r : null;
}

export function createOrderWork(deps: OrderWorkDeps): OrderWork {
  const server = crypto.randomUUID();
  let list: WorkRecord[] | null = null;
  /** Per member: one that does not answer holds up no other. */
  const looking = new Map<string, Promise<void>>();
  let warned = false;
  /** The file as this server last read or wrote it. null: the list in memory is not on disk. */
  let stamp: string | null = null;
  const stampNow = (): string => { try { const s = fs.statSync(deps.file); return `${s.mtimeMs} ${s.size}`; } catch { return 'none'; } };

  /**
   * Read again when it is another file than before: while one server takes over
   * from another both write it, and a person may delete it, which clears it.
   * Throws while it cannot be read.
   */
  function records(): WorkRecord[] {
    const now = stampNow();
    if (list && (stamp === null || stamp === now)) return list;
    list = null;
    let text: string;
    try { text = fs.readFileSync(deps.file, 'utf-8'); } catch (err: any) {
      if (err?.code === 'ENOENT') { stamp = 'none'; return (list = []); }
      throw err;
    }
    try {
      const doc = JSON.parse(text);
      if (doc?.version !== FORMAT || !Array.isArray(doc.records)) throw new Error('format');
      const read = doc.records.map(readRecord);
      if (read.includes(null)) throw new Error('record');
      stamp = now;
      return (list = read);
    } catch {
      if (!warned) deps.log(`cloud orders: ${deps.file} is damaged or from a newer version; no sprint is started for the cloud on this computer (${logSafe(os.hostname())}) while it cannot be read. ${CLEAR_HELP}`);
      warned = true;
      throw new Error('the record of running work is damaged');
    }
  }

  function save(next: WorkRecord[]): void {
    list = next;
    stamp = null;
    // The list in memory stays right when the write fails.
    try { fs.mkdirSync(path.dirname(deps.file), { recursive: true, mode: 0o700 }); writeAtomic(deps.file, { version: FORMAT, records: next }, { flush: true }); stamp = stampNow(); } catch (err: any) {
      deps.log(`cloud orders: ${deps.file} could not be written (${String(err?.code ?? 'error')})`);
    }
  }

  const shellOf = (a: Agent): Shell => ({ os: getAgentOS(a), shell: getAgentShell(a) });

  async function look(agent: Agent, pids: number[]): Promise<Map<number, string>> {
    try { return parse((await deps.exec(agent, lookCommand(pids, shellOf(agent)), LOOK_TIMEOUT_MS)).stdout); } catch { return new Map(); }
  }

  /** The recorded process has ended: gone, or its number belongs to another one. */
  const over = (r: WorkRecord, seen: string | undefined): boolean => seen === 'gone' || (seen !== undefined && seen !== 'unknown' && r.mark !== null && seen !== r.mark);

  function note(d: DispatchPid): void {
    if (!ORDER_SPRINT_ID_RE.test(d.sprintId)) return;
    const rec: WorkRecord = { sprintId: d.sprintId, memberId: d.memberId, pid: d.pid, mark: null, server, at: deps.now(), ...(d.message !== undefined ? { message: d.message } : {}) };
    // On disk before anything is asked: a crash in between leaves the pid at least.
    try { save([...records(), rec]); } catch { return; }
    if (rec.pid === null) return;
    const { pid } = rec;
    looking.set(d.memberId, (looking.get(d.memberId) ?? Promise.resolve()).then(async () => {
      const agent = deps.getMember(d.memberId);
      if (!agent) return;
      const mine = records().filter((r) => r.memberId === d.memberId && r.pid !== null);
      const seen = await look(agent, [...new Set(mine.map((r) => r.pid!))]);
      const mark = seen.get(pid);
      // The prompt still runs, so the process that was looked at is its own.
      if (mark && MARK_RE.test(mark) && mark !== 'gone' && mark !== 'unknown' && (rec.message !== undefined || deps.currentPid(d.memberId) === pid)) rec.mark = mark;
      save(records().filter((r) => !mine.includes(r) || !over(r, seen.get(r.pid!))));
    }).catch(() => { /* the record stays without a mark */ }));
  }

  function answered(message: string): void {
    try { if (records().some((r) => r.message === message)) save(records().filter((r) => r.message !== message)); } catch { /* it cannot be read: nothing rests on it */ }
  }

  function hint(sprintId: string, memberId: string, file = deps.file): string {
    const name = logSafe(deps.getMember(memberId)?.friendlyName ?? memberId);
    let own: WorkRecord[] = [];
    try { own = records().filter((r) => r.sprintId === sprintId && r.memberId === memberId); } catch { /* said when it was read */ }
    const session = own.find((r) => r.message !== undefined && r.pid !== null);
    const blind = own.find((r) => r.pid === null);
    const process = own.find((r) => r.message === undefined && r.pid !== null);
    if (blind) return `member "${name}": it cannot be seen whether a prompt of the earlier sprint ${sprintId} still runs. Close what works there, then delete ${file}`;
    if (process) return `member "${name}": process ${process.pid} of the earlier sprint ${sprintId} ${process.mark === null ? 'may still run. End it if it is a prompt' : 'could not be ended. Make the member reachable, or end it there'}`;
    if (session) return `member "${name}": an interactive session (process ${session.pid}) may still work for the earlier sprint ${sprintId}. This is over when it answers or is closed`;
    return `member "${name}": a prompt of the earlier sprint ${sprintId} could not be ended`;
  }

  async function end(sprintId: string, memberId: string): Promise<EndResult> {
    // Only what a sprint of an order left is ever ended from here.
    if (!ORDER_SPRINT_ID_RE.test(sprintId)) return 'unknown';
    await looking.get(memberId);
    const outcome = await deps.stopPrompt(memberId, sprintId);
    const own = () => records().filter((r) => r.sprintId === sprintId && r.memberId === memberId);
    const drop = (r: WorkRecord, left: WorkRecord[] = []) => save([...records().filter((x) => x !== r), ...left]);
    if (outcome === 'not_confirmed' && own().length === 0) save([...records(), { sprintId, memberId, pid: null, mark: null, server, at: deps.now() }]);

    let result: EndResult = outcome !== 'not_confirmed' ? 'ended' : own().some((r) => r.message !== undefined) ? 'session' : 'silent';
    const worse = (r: EndResult) => { if (WORSE.indexOf(r) > WORSE.indexOf(result)) result = r; };
    const agent = deps.getMember(memberId);
    for (const r of own()) {
      if (r.message !== undefined) {
        // The server that waits for the answer now knows that it runs.
        if (r.pid === null || !agent) { worse(outcome === 'not_confirmed' ? 'session' : 'unknown'); continue; }
        const seen = (await look(agent, [r.pid])).get(r.pid);
        if (over(r, seen)) drop(r); else worse(seen === undefined ? 'silent' : seen === r.mark ? 'session' : 'unknown');
        continue;
      }
      if (r.pid === null) {
        if (r.server !== server) worse('unknown'); else if (outcome !== 'not_confirmed') drop(r);
        continue;
      }
      if (!agent) { worse('unknown'); continue; }
      if (r.mark === null) {
        const seen = (await look(agent, [r.pid])).get(r.pid);
        if (over(r, seen)) drop(r); else worse(seen === undefined ? 'silent' : 'unknown');
        continue;
      }
      let stdout = '';
      try { ({ stdout } = await deps.exec(agent, endCommand(r.pid, r.mark, shellOf(agent)), END_TIMEOUT_MS)); } catch { /* no answer */ }
      if (!/fleet-work-end\s*$/m.test(stdout)) { worse('silent'); continue; }
      const left = [...parse(stdout)];
      if (left.some(([pid, mark]) => pid === r.pid && mark === 'unknown')) { worse('unknown'); continue; }
      if (left.length) worse('running');
      drop(r, left.map(([pid, mark]) => ({ ...r, pid, mark: mark !== 'unknown' && MARK_RE.test(mark) ? mark : null })));
    }
    return result;
  }

  return { note, answered, hint, end, records: () => [...records()], async idle() { await Promise.all(looking.values()); } };
}
