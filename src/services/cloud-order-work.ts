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
 * Only sprints with the id of an order are recorded. A local sprint is not.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getOsCommands } from '../os/index.js';
import { wrapPowerShellEncoded } from '../os/windows.js';
import type { Agent } from '../types.js';
import { getAgentOS, getAgentShell, isPosixShell } from '../utils/agent-helpers.js';
import { escapeShellArg } from '../utils/shell-escape.js';
import type { DispatchPid } from '../utils/dispatch-pid-hook.js';
import { writeAtomic } from './cloud-command-state.js';

export const CLOUD_ORDER_WORK_FILE = 'cloud-order-work.json';
/** The id of a sprint that an order started (the supervisor gives it). */
export const ORDER_SPRINT_ID_RE = /^cloud-([0-9A-HJKMNP-TV-Z]{26})$/;

const LOOK_TIMEOUT_MS = 20 * 1000;
const END_TIMEOUT_MS = 60 * 1000;
const FORMAT = 1;
const MARK_RE = /^[A-Za-z0-9:-]{3,120}$/;

export interface WorkRecord {
  sprintId: string;
  memberId: string;
  /** null: a prompt whose process nobody here can name (an interactive session). */
  pid: number | null;
  /** The start of the process. null: it could not be read, so it is never ended. */
  mark: string | null;
  /** The server that saw it: only that one knows when a prompt without a pid is over. */
  server: string;
  at: number;
}

/** ended: nothing recorded runs. running: it was asked to end and still runs, or the member gave no answer. unknown: it runs, but it is not certain that it is ours. */
export type EndResult = 'ended' | 'running' | 'unknown';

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
  for (const m of stdout.matchAll(/^\s*fleet-work (\d{1,10}) ([A-Za-z0-9:-]{1,120});/gm)) out.set(Number(m[1]), m[2]);
  return out;
}

function readRecord(v: unknown): WorkRecord | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as WorkRecord;
  const ok = typeof r.sprintId === 'string' && ORDER_SPRINT_ID_RE.test(r.sprintId) && typeof r.memberId === 'string' && typeof r.server === 'string' && Number.isFinite(r.at)
    && (r.pid === null || (Number.isSafeInteger(r.pid) && r.pid > 0)) && (r.mark === null || (typeof r.mark === 'string' && MARK_RE.test(r.mark)));
  return ok ? r : null;
}

export function createOrderWork(deps: OrderWorkDeps): OrderWork {
  const server = crypto.randomUUID();
  let list: WorkRecord[] | null = null;
  let looking = Promise.resolve();
  let warned = false;

  /** Read once: this server is the only one that writes it. Throws while it cannot be read. */
  function records(): WorkRecord[] {
    if (list) return list;
    let text: string;
    try { text = fs.readFileSync(deps.file, 'utf-8'); } catch (err: any) {
      if (err?.code === 'ENOENT') return (list = []);
      throw err;
    }
    try {
      const doc = JSON.parse(text);
      if (doc?.version !== FORMAT || !Array.isArray(doc.records)) throw new Error('format');
      const read = doc.records.map(readRecord);
      if (read.includes(null)) throw new Error('record');
      return (list = read);
    } catch {
      if (!warned) deps.log(`cloud orders: ${deps.file} is damaged or from a newer version; no sprint is started for the cloud while it cannot be read. Delete it once no sprint of an order runs on this computer or its members.`);
      warned = true;
      throw new Error('the record of running work is damaged');
    }
  }

  function save(next: WorkRecord[]): void {
    list = next;
    // The list in memory stays right when the write fails.
    try { fs.mkdirSync(path.dirname(deps.file), { recursive: true, mode: 0o700 }); writeAtomic(deps.file, { version: FORMAT, records: next }, { flush: true }); } catch (err: any) {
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
    const rec: WorkRecord = { sprintId: d.sprintId, memberId: d.memberId, pid: d.pid, mark: null, server, at: deps.now() };
    // On disk before anything is asked: a crash in between leaves the pid at least.
    try { save([...records(), rec]); } catch { return; }
    looking = looking.then(async () => {
      const agent = deps.getMember(d.memberId);
      if (!agent) return;
      const mine = records().filter((r) => r.memberId === d.memberId && r.pid !== null);
      const seen = await look(agent, [...new Set(mine.map((r) => r.pid!))]);
      const mark = seen.get(d.pid);
      // The prompt still runs, so the process that was looked at is its own.
      if (mark && MARK_RE.test(mark) && mark !== 'gone' && mark !== 'unknown' && deps.currentPid(d.memberId) === d.pid) rec.mark = mark;
      save(records().filter((r) => !mine.includes(r) || !over(r, seen.get(r.pid!))));
    }).catch(() => { /* the record stays without a mark */ });
  }

  async function end(sprintId: string, memberId: string): Promise<EndResult> {
    await looking;
    const outcome = await deps.stopPrompt(memberId, sprintId);
    const own = () => records().filter((r) => r.sprintId === sprintId && r.memberId === memberId);
    const drop = (r: WorkRecord, left: WorkRecord[] = []) => save([...records().filter((x) => x !== r), ...left]);
    if (outcome === 'not_confirmed' && own().length === 0) save([...records(), { sprintId, memberId, pid: null, mark: null, server, at: deps.now() }]);

    let result: EndResult = outcome === 'not_confirmed' ? 'running' : 'ended';
    const worse = (r: EndResult) => { if (result !== 'running') result = r; };
    const agent = deps.getMember(memberId);
    for (const r of own()) {
      if (r.pid === null) {
        if (r.server === server && outcome !== 'not_confirmed') drop(r); else worse('unknown');
        continue;
      }
      if (!agent) { worse('unknown'); continue; }
      if (r.mark === null) {
        const seen = (await look(agent, [r.pid])).get(r.pid);
        if (over(r, seen)) drop(r); else worse(seen === undefined ? 'running' : 'unknown');
        continue;
      }
      let stdout = '';
      try { ({ stdout } = await deps.exec(agent, endCommand(r.pid, r.mark, shellOf(agent)), END_TIMEOUT_MS)); } catch { /* no answer */ }
      if (!/^\s*fleet-work-end\s*$/m.test(stdout)) { worse('running'); continue; }
      const left = [...parse(stdout)];
      if (left.some(([pid, mark]) => pid === r.pid && mark === 'unknown')) { worse('unknown'); continue; }
      if (left.length) worse('running');
      drop(r, left.map(([pid, mark]) => ({ ...r, pid, mark: mark !== 'unknown' && MARK_RE.test(mark) ? mark : null })));
    }
    return result;
  }

  return { note, end, records: () => [...records()], async idle() { await looking; } };
}
