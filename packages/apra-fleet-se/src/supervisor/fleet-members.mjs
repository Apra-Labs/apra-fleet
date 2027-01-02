// =============================================================================
// fleet-sprint supervisor -- fleet-backed member listing (apra-fleet-eft.4.8.1
// wiring helper)
// =============================================================================
//
// api.mjs's createSprintController() accepts an injected `listMembers()`
// collaborator (defaults to `() => ({ members: [] })` when omitted) used by:
//   * GET /api/members (the raw list, overlaid with THIS supervisor's own
//     ledger reservations), and
//   * the default eft.5.2/eft.26.2 member-overlap guard's second reservation
//     source (the fleet server's own `reservedBy` record).
//
// The supervisor process itself is NOT a fleet MCP client (it has no
// standing transport -- bin/cli.mjs's per-sprint children own that), so this
// module opens a SHORT-LIVED StreamableHttp connection per call, mirroring
// bin/cli.mjs's own `fleetApi.listMembers({ format: 'json' })` call (the
// single source of truth for that request shape), and tears the connection
// down again immediately after. This is deliberately NOT connected once at
// supervisor boot: `fleet-se serve` must stay independently up (and answer
// GET /api/health) even when no fleet HTTP singleton is reachable yet -- the
// supervisor's OWN lifecycle never depends on the fleet server's.
// =============================================================================

import { toAlignCommandResult } from '../../fleet-sprint/member-align.mjs';
import { StreamableHttpTransport } from '@apralabs/apra-fleet-client/transport';
import { McpClient } from '@apralabs/apra-fleet-client/client';
import { withFleetAccessSecret } from '@apralabs/apra-fleet-client/server-resolution';
import { ApraFleet } from '@apralabs/apra-fleet-client';
import { endSprintPrompts, STOP_PROMPTS_MS } from '../../fleet-sprint/sprint-stop.mjs';

/**
 * "The fleet member list could not be read" marker, attached to a
 * listFleetMembers() result as a NON-ENUMERABLE symbol-keyed property whose
 * value is the human-readable reason. Non-enumerable on purpose: the existing
 * callers (GET /api/members, the dolt orphan sweep, the member-overlap guard)
 * only read `.members` and keep seeing exactly `{ members: [] }` (deepEqual
 * included), while callers that MUST tell "fleet unreachable" apart from "no
 * members registered" (the backlog-member ensure and the launch-time backlog
 * pin) read it through fleetMembersUnavailableReason().
 */
export const FLEET_MEMBERS_UNAVAILABLE = Symbol.for('apra-fleet-se.fleetMembersUnavailable');
/** Set (with the client's actionable message) when the fleet server was stopped with 'apra-fleet stop'. */
export const FLEET_STOPPED_BY_USER = Symbol.for('apra-fleet-se.fleetStoppedByUser');

/**
 * The "stopped by the user" message carried by a listMembers()-shaped
 * result, or null. A launch must surface it verbatim (the fix is
 * 'apra-fleet start'), not a generic "fleet unavailable".
 * @param {*} result
 * @returns {string|null}
 */
export function fleetMembersStoppedByUserReason(result) {
    if (!result || (typeof result !== 'object' && typeof result !== 'function')) return null;
    const reason = result[FLEET_STOPPED_BY_USER];
    return typeof reason === 'string' ? reason : null;
}

/**
 * Mark a listMembers()-shaped result as "unavailable". Returns the same
 * object (created as `{ members: [] }` when omitted), for use by
 * listFleetMembers() itself and by test fakes of the listMembers seam.
 * @param {object} [result]
 * @param {string} [reason]
 * @returns {object}
 */
export function markFleetMembersUnavailable(result = { members: [] }, reason = 'fleet member list unavailable') {
    Object.defineProperty(result, FLEET_MEMBERS_UNAVAILABLE, {
        value: String(reason), enumerable: false, configurable: true, writable: false,
    });
    return result;
}

/**
 * The unavailable reason carried by a listMembers()-shaped result, or null
 * when the list was actually read (an empty list included).
 * @param {*} result
 * @returns {string|null}
 */
export function fleetMembersUnavailableReason(result) {
    if (!result || (typeof result !== 'object' && typeof result !== 'function')) return null;
    const reason = result[FLEET_MEMBERS_UNAVAILABLE];
    return typeof reason === 'string' ? reason : null;
}

/** U+274C, the prefix fleet tools put on a refusal reply's text. */
const FLEET_TOOL_FAILURE_MARK = String.fromCodePoint(0x274c);

function errorText(err) {
    return err && err.message ? err.message : String(err);
}

/**
 * The text of a tool result. The tool-registry wrapper may prepend an
 * <apra-fleet-display> (user-audience) content item; the result is the first
 * text item that is not one.
 */
function toolResultText(res) {
    const items = res && Array.isArray(res.content) ? res.content : [];
    const resultItem = items.find((c) => c && typeof c.text === 'string'
        && !c.text.trimStart().startsWith('<apra-fleet-display')
        && !(c.annotations && Array.isArray(c.annotations.audience)
            && c.annotations.audience.length > 0 && !c.annotations.audience.includes('assistant')));
    return resultItem ? resultItem.text : JSON.stringify(res);
}

/**
 * Fetches the fleet's registered members via a short-lived MCP connection.
 * Never throws: any resolution/connection/parse failure resolves to an empty
 * member list rather than taking down the caller (GET /api/members degrades
 * to "no members known" instead of a hard failure; the member-overlap guard
 * that also consumes this already treats it as a best-effort second source).
 *
 * @param {{
 *   resolveConnection?: () => Promise<{ mode: string, url?: string, reason?: string }>,
 *   logger?: { log?: Function, error?: Function },
 * }} [deps]
 * @returns {Promise<{ members: Array<object> }>}
 */
export async function listFleetMembers(deps = {}) {
    const logger = deps.logger ?? console;
    const logError = (...a) => (logger.error ?? logger.log)?.(...a);
    const resolveConnection = deps.resolveConnection;
    if (typeof resolveConnection !== 'function') {
        throw new TypeError('listFleetMembers requires a resolveConnection() collaborator');
    }

    let connection;
    try {
        connection = await resolveConnection();
    } catch (err) {
        logError('[fleet-members] failed to resolve fleet server connection:', err);
        const result = markFleetMembersUnavailable({ members: [] }, `could not resolve the fleet server connection: ${errorText(err)}`);
        if (err && err.code === 'SERVER_STOPPED_BY_USER') {
            Object.defineProperty(result, FLEET_STOPPED_BY_USER, { value: errorText(err), enumerable: false, configurable: true, writable: false });
        }
        return result;
    }
    if (!connection || connection.mode !== 'http') {
        logError(`[fleet-members] no reachable fleet HTTP singleton (${connection && connection.reason})`);
        return markFleetMembersUnavailable({ members: [] }, `no reachable fleet HTTP singleton (${connection && connection.reason})`);
    }

    const transport = new StreamableHttpTransport(connection.url, withFleetAccessSecret());
    try {
        await transport.start();
        const mcpClient = new McpClient(transport);
        const fleetApi = new ApraFleet(mcpClient);
        const listRes = await fleetApi.listMembers({ format: 'json' });
        const text = toolResultText(listRes);
        const parsed = JSON.parse(text);
        if (!parsed || !Array.isArray(parsed.members)) {
            return markFleetMembersUnavailable({ members: [] }, 'list_members returned no members array');
        }
        return { members: parsed.members };
    } catch (err) {
        logError('[fleet-members] failed to list fleet members:', err);
        return markFleetMembersUnavailable({ members: [] }, `failed to list fleet members: ${errorText(err)}`);
    } finally {
        // close(), not stop(): stop() only aborts local streams and leaves the
        // server session (and its McpServer) open.
        try { await transport.close(); } catch { /* best-effort teardown */ }
    }
}

/**
 * Runs one shell command on one member via the same SHORT-LIVED MCP connection
 * pattern as listFleetMembers() above (the supervisor holds no standing fleet
 * transport, deliberately). Added for the orphaned-`dolt sql-server` sweep
 * (dolt-orphan-sweep.mjs, docs/dolt-sync-redesign.md Part 3.3), which is the
 * only supervisor-side thing that must touch a member directly.
 *
 * Never throws: a failure resolves to `{ ok: false, error }` so the sweep --
 * a safety net -- can log and move on rather than taking the supervisor down.
 *
 * @param {{ member: string, command: string, timeoutSeconds?: number,
 *   resolveConnection?: () => Promise<{ mode: string, url?: string, reason?: string }>,
 *   logger?: { log?: Function, error?: Function } }} opts
 * @returns {Promise<{ ok: boolean, output?: string, error?: string }>}
 */
export async function executeFleetCommand(opts = {}) {
    const { member, command, timeoutSeconds = 60, resolveConnection, logger = console } = opts;
    const logError = (...a) => (logger.error ?? logger.log)?.(...a);
    if (typeof resolveConnection !== 'function') {
        throw new TypeError('executeFleetCommand requires a resolveConnection() collaborator');
    }
    if (!member || !command) throw new TypeError('executeFleetCommand requires a member and a command');

    let connection;
    try {
        connection = await resolveConnection();
    } catch (err) {
        return { ok: false, error: `could not resolve fleet server connection: ${err && err.message ? err.message : err}` };
    }
    if (!connection || connection.mode !== 'http') {
        return { ok: false, error: `no reachable fleet HTTP singleton (${connection && connection.reason})` };
    }

    const transport = new StreamableHttpTransport(connection.url, withFleetAccessSecret());
    try {
        await transport.start();
        const fleetApi = new ApraFleet(new McpClient(transport));
        const res = await fleetApi.executeCommand({ command, member_name: member, timeout_s: timeoutSeconds });
        const text = res && res.content && res.content[0] ? res.content[0].text : (typeof res === 'string' ? res : JSON.stringify(res));
        if (res && res.isError) {
            return { ok: false, error: String(text ?? 'unknown error') };
        }
        // The fleet server's execute_command does NOT set isError on a
        // non-zero exit; it reports the real exit code (and clean, unprefixed
        // stdout/stderr) in structuredContent instead, while `text` is the
        // display form `Exit code: N\n<output>`. Surface those fields
        // ADDITIVELY (only when the server sent them) so a caller that needs
        // exit-code truth -- the beads view's dolt command adapter
        // (beads-view.mjs) -- can read it, while `ok`/`output` keep their
        // existing meaning for the orphan sweep.
        const sc = res && res.structuredContent;
        if (sc && typeof sc.exitCode === 'number') {
            return {
                ok: true,
                output: String(text ?? ''),
                exitCode: sc.exitCode,
                stdout: typeof sc.stdout === 'string' ? sc.stdout : '',
                stderr: typeof sc.stderr === 'string' ? sc.stderr : '',
            };
        }
        return { ok: true, output: String(text ?? '') };
    } catch (err) {
        logError(`[fleet-members] execute_command failed on member '${member}':`, err);
        return { ok: false, error: err && err.message ? err.message : String(err) };
    } finally {
        // close(), not stop(): stop() only aborts local streams and leaves the
        // server session (and its McpServer) open.
        try { await transport.close(); } catch { /* best-effort teardown */ }
    }
}

/**
 * ONE short-lived connection for a batch of member reads (the sprint set-up
 * check): member_detail and execute_command, side by side. close() cancels
 * whatever is still running on the members, which is what bounds the check.
 * Unlike the helpers above, opening it throws when the fleet server cannot be
 * reached. `run` resolves toAlignCommandResult()'s soft shape
 * (`{ ok, output, error, unreachable }`) and never rejects.
 *
 * @param {{ resolveConnection: () => Promise<{ mode: string, url?: string, reason?: string }> }} opts
 * @returns {Promise<{ memberDetail: (member: string) => Promise<object>, run: (member: string, command: string, timeoutS: number) => Promise<object>, close: () => Promise<void> }>}
 */
export async function openFleetSession({ resolveConnection }) {
    const connection = await resolveConnection();
    if (!connection || connection.mode !== 'http') {
        throw new Error(`no reachable fleet HTTP singleton (${connection && connection.reason})`);
    }
    const transport = new StreamableHttpTransport(connection.url, withFleetAccessSecret());
    const close = async () => { try { await transport.close(); } catch { /* best-effort teardown */ } };
    try {
        await transport.start();
    } catch (err) {
        await close();
        throw err;
    }
    const fleetApi = new ApraFleet(new McpClient(transport));
    return {
        memberDetail: async (member) => {
            const text = toolResultText(await fleetApi.memberDetail({ member_name: member, format: 'json' }));
            try {
                return JSON.parse(text);
            } catch {
                throw new Error(text); // a plain-text answer is the tool's own refusal
            }
        },
        run: async (member, command, timeoutS) => {
            try {
                return toAlignCommandResult(await fleetApi.executeCommand({ command, member_name: member, timeout_s: timeoutS }));
            } catch (err) {
                return toAlignCommandResult(undefined, err);
            }
        },
        close,
    };
}

/**
 * send_message and send_email over ONE short-lived connection, opened by the
 * first call, so that a caller's time limit per call covers the connection too.
 * close() also ends a connection that is still being opened.
 *
 * @param {{ resolveConnection: () => Promise<{ mode: string, url?: string, reason?: string }> }} opts
 * @returns {{ sendMessage: (o: object) => Promise<object>, sendEmail: (o: object) => Promise<object>, close: () => Promise<void> }}
 */
export function createFleetNotifyApi({ resolveConnection }) {
    let transport = null;
    let closed = false;
    let opening = null;
    const open = async () => {
        const connection = await resolveConnection();
        if (!connection || connection.mode !== 'http') {
            throw new Error(`no reachable fleet HTTP singleton (${connection && connection.reason})`);
        }
        if (closed) throw new Error('the connection was given up');
        transport = new StreamableHttpTransport(connection.url, withFleetAccessSecret());
        await transport.start();
        return new ApraFleet(new McpClient(transport));
    };
    const api = () => (opening ??= open());
    return {
        sendMessage: async (options) => (await api()).sendMessage(options),
        sendEmail: async (options) => (await api()).sendEmail(options),
        close: async () => {
            closed = true;
            if (transport) try { await transport.close(); } catch { /* best-effort teardown */ }
        },
    };
}

/**
 * The execute_prompt options for one self-contained supervisor prompt, with
 * the tightest limits execute_prompt offers today:
 *   - resume: false and max_turns: 1 -- a fresh session, one turn;
 *   - max_total_s -- a server-side ceiling, so a client-side give-up does not
 *     leave the job running;
 *   - kb_off: true -- the session is denied every kb_* tool (where the
 *     provider CLI has a per-dispatch deny flag);
 *   - fail_on_permission_denial: true -- a tool call the member refuses fails
 *     the dispatch (the caller then falls back) instead of succeeding with a
 *     warning.
 * Not available today, so NOT enforced: a tools-off dispatch (a tool the
 * member's permissions allow can still run) and a dispatch that leaves the
 * member's stored resume session untouched (the fresh session becomes the
 * member's stored one). Use a dedicated naming member for both reasons.
 * @param {{ member: string, prompt: string, model?: string, maxTotalS?: number, timeoutMs?: number, signal?: AbortSignal }} opts
 * @returns {object}
 */
export function fleetPromptOptions({ member, prompt, model, maxTotalS = 25, timeoutMs, signal }) {
    return {
        member_name: member,
        prompt,
        resume: false,
        max_turns: 1,
        max_total_s: maxTotalS,
        kb_off: true,
        fail_on_permission_denial: true,
        ...(model ? { model } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(signal ? { signal } : {}),
    };
}

/**
 * Runs one self-contained LLM prompt on one member via execute_prompt, over
 * the same SHORT-LIVED MCP connection pattern as executeFleetCommand() above.
 * Used by supervisor commands (commands/fleet-prompt.mjs) that need a short
 * LLM answer, with fleetPromptOptions() limits, bounded on the client by
 * `timeoutMs`/`signal`.
 *
 * Never throws: resolves `{ ok: true, text }` (the reply text) or
 * `{ ok: false, error }`.
 *
 * @param {{ member: string, prompt: string, model?: string, maxTotalS?: number,
 *   timeoutMs?: number, signal?: AbortSignal,
 *   resolveConnection?: () => Promise<{ mode: string, url?: string, reason?: string }> }} opts
 * @returns {Promise<{ ok: boolean, text?: string, error?: string }>}
 */
export async function executeFleetPrompt(opts = {}) {
    const { member, prompt, model, maxTotalS = 25, timeoutMs, signal, resolveConnection } = opts;
    if (typeof resolveConnection !== 'function') {
        throw new TypeError('executeFleetPrompt requires a resolveConnection() collaborator');
    }
    if (!member || !prompt) throw new TypeError('executeFleetPrompt requires a member and a prompt');

    let connection;
    try {
        connection = await resolveConnection();
    } catch (err) {
        return { ok: false, error: `could not resolve fleet server connection: ${errorText(err)}` };
    }
    if (!connection || connection.mode !== 'http') {
        return { ok: false, error: `no reachable fleet HTTP singleton (${connection && connection.reason})` };
    }

    const transport = new StreamableHttpTransport(connection.url, withFleetAccessSecret());
    try {
        await transport.start();
        const fleetApi = new ApraFleet(new McpClient(transport));
        const res = await fleetApi.executePrompt(fleetPromptOptions({ member, prompt, model, maxTotalS, timeoutMs, signal }));
        const sc = res && res.structuredContent;
        const text = res && Array.isArray(res.content)
            ? res.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n')
            : '';
        if (!res || res.isError || (sc && sc.isError)) {
            const reason = sc && typeof sc.reason === 'string' ? ` (${sc.reason})` : '';
            return { ok: false, error: `execute_prompt failed${reason}: ${text.slice(0, 300) || 'no detail'}` };
        }
        if (sc && typeof sc.response === 'string') return { ok: true, text: sc.response };
        return { ok: false, error: 'execute_prompt returned no response text' };
    } catch (err) {
        return { ok: false, error: `execute_prompt failed on member '${member}': ${errorText(err)}` };
    } finally {
        try { await transport.close(); } catch { /* best-effort teardown */ }
    }
}

/**
 * Shared short-lived-connection tool call for registerFleetMember() /
 * updateFleetMember() below (same pattern as executeFleetCommand above).
 * Never throws: resolves `{ ok: true, output }` or `{ ok: false, error }`.
 * A tool reply flagged isError, or whose text starts with the fleet tools'
 * failure marker (U+274C), is a failure -- register_member/update_member
 * report refusals as text rather than isError.
 */
async function callFleetMemberTool(toolName, invoke, { resolveConnection, logger = console }) {
    const logError = (...a) => (logger.error ?? logger.log)?.(...a);
    if (typeof resolveConnection !== 'function') {
        throw new TypeError(`${toolName} requires a resolveConnection() collaborator`);
    }
    let connection;
    try {
        connection = await resolveConnection();
    } catch (err) {
        return { ok: false, unavailable: true, error: `could not resolve fleet server connection: ${errorText(err)}` };
    }
    if (!connection || connection.mode !== 'http') {
        return { ok: false, unavailable: true, error: `no reachable fleet HTTP singleton (${connection && connection.reason})` };
    }
    const transport = new StreamableHttpTransport(connection.url, withFleetAccessSecret());
    try {
        await transport.start();
        const fleetApi = new ApraFleet(new McpClient(transport));
        const res = await invoke(fleetApi);
        const text = res && res.content && res.content[0] ? res.content[0].text : (typeof res === 'string' ? res : JSON.stringify(res));
        const textStr = String(text ?? '');
        if ((res && res.isError) || textStr.trimStart().startsWith(FLEET_TOOL_FAILURE_MARK)) {
            return { ok: false, error: textStr || 'unknown error' };
        }
        return { ok: true, output: textStr };
    } catch (err) {
        logError(`[fleet-members] ${toolName} failed:`, err);
        return { ok: false, unavailable: true, error: errorText(err) };
    } finally {
        // close(), not stop(): stop() only aborts local streams and leaves the
        // server session (and its McpServer) open.
        try { await transport.close(); } catch { /* best-effort teardown */ }
    }
}

/**
 * Release one member's fleet-server reservation over a short-lived
 * connection, CONDITIONAL on its holder: member_reservation action "release"
 * with sprint_id = holder only clears the reservation while `holder` still
 * owns it, so a member another sprint re-reserved meanwhile is never cleared.
 * Success is read from the tool's structured `ok`/`outcome`
 * (MemberReservationFields); a "released" result is ok. Never throws.
 * @param {{ member: string, holder: string, resolveConnection: Function, logger?: object }} opts
 * @returns {Promise<{ ok: boolean, outcome?: string|null, output?: string, error?: string, unavailable?: boolean }>}
 */
export async function releaseFleetMemberReservation(opts = {}) {
    const { member, holder, ...deps } = opts;
    if (!member || !holder) throw new TypeError('releaseFleetMemberReservation requires a member and a holder');
    let structured = null;
    const out = await callFleetMemberTool('member_reservation', async (api) => {
        const res = await api.memberReservation({ member_name: member, action: 'release', sprint_id: holder });
        structured = res && res.structuredContent && typeof res.structuredContent.ok === 'boolean' ? res.structuredContent : null;
        return res;
    }, deps);
    if (!structured) {
        // No structured half: fall back to the tool's '[-]' failure prefix.
        if (out.ok && String(out.output ?? '').trimStart().startsWith('[-]')) return { ok: false, error: out.output };
        return out;
    }
    return structured.ok
        ? { ok: true, outcome: structured.outcome ?? null, output: out.output }
        : { ok: false, outcome: structured.outcome ?? null, error: out.output || out.error || `member_reservation release refused (${structured.outcome})` };
}

/**
 * End the prompts a sprint left running on its members (its process was killed,
 * so it could not do it itself), over a short-lived connection. Only that
 * sprint's prompts are touched. Never throws, and bounded: whatever could not
 * be shown to have ended is listed in `notEnded`.
 * @param {{ members: string[], sprintId: string, resolveConnection: Function, timeoutMs?: number }} opts
 * @returns {ReturnType<typeof endSprintPrompts>}
 */
export async function endFleetSprintPrompts({ members, sprintId, resolveConnection, timeoutMs = STOP_PROMPTS_MS }) {
    const allUnknown = (detail) => ({
        endedAt: new Date().toISOString(),
        members: members.map((member) => ({ member, outcome: 'unknown', detail })),
        notEnded: [...members],
    });
    let transport = null;
    const run = async () => {
        try {
            const connection = await resolveConnection();
            if (!connection || connection.mode !== 'http') return allUnknown(`no reachable fleet server (${connection && connection.reason})`);
            transport = new StreamableHttpTransport(connection.url, withFleetAccessSecret());
            await transport.start();
            return await endSprintPrompts({ client: new McpClient(transport), members, sprintId, timeoutMs });
        } catch (err) {
            return allUnknown(`the fleet server could not be asked: ${errorText(err)}`);
        }
    };
    let timer;
    const limit = new Promise((resolve) => {
        timer = setTimeout(() => resolve(allUnknown('the fleet server did not answer in time')), timeoutMs + 5000);
    });
    try {
        return await Promise.race([run(), limit]);
    } finally {
        clearTimeout(timer);
        if (transport) transport.close().catch(() => { /* best-effort teardown */ });
    }
}

/**
 * register_member over a short-lived connection. `options` is the
 * register_member input (friendly_name, member_type, work_folder, ...).
 * @param {{ options: object, resolveConnection: Function, logger?: object }} opts
 * @returns {Promise<{ ok: boolean, output?: string, error?: string, unavailable?: boolean }>}
 */
export async function registerFleetMember(opts = {}) {
    const { options, ...deps } = opts;
    if (!options || !options.friendly_name) throw new TypeError('registerFleetMember requires options.friendly_name');
    return callFleetMemberTool('register_member', (api) => api.registerMember(options), deps);
}

/**
 * update_member over a short-lived connection. `options` is the
 * update_member input (member_name or member_id plus the fields to change).
 * @param {{ options: object, resolveConnection: Function, logger?: object }} opts
 * @returns {Promise<{ ok: boolean, output?: string, error?: string, unavailable?: boolean }>}
 */
export async function updateFleetMember(opts = {}) {
    const { options, ...deps } = opts;
    if (!options || (!options.member_name && !options.member_id)) throw new TypeError('updateFleetMember requires options.member_name or options.member_id');
    return callFleetMemberTool('update_member', (api) => api.updateMember(options), deps);
}
