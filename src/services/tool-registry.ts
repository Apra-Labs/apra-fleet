import { logKbCall, callerKind } from './knowledge/kb-call-log.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { FULL_TOOL_SCOPE, isToolInScope, resolvedSelfFolderOfCall, runWithSessionMember, scopeHasKbMaintainer, scopeIsEngineOrigin, scopeMemberId, type ToolScope } from './tool-scope.js';
import { recordMemberToolCall } from './member-call-counts.js';
import { assertNoRemovedKbScopeKeys } from './knowledge/kb-removed-scope-keys.js';
import { isRepoFolderTool, requestedRepoFolder, withoutRepoFolder } from './knowledge/kb-repo-folder-input.js';
import { describeRepository, repositoryReplyLine } from './knowledge/repository-header.js';
import { requestedFolderOrigin, type OriginRead } from './knowledge/call-origin.js';
import { SessionRootsCache } from './session-roots.js';
import { installClientCancelTracker } from './mcp-client-cancel.js';
import { readKbToolProfileFromDisk } from './knowledge/kb-config.js';
import { FULL_KB_TOOL_PROFILE, kbToolAllowedByProfile, type KbToolProfile } from './kb-tool-profile.js';
import { logWarn } from '../utils/log-helpers.js';
import { createToolLoader } from './tool-loader.js';
import { advertiseToolSchema } from './tool-json-schema.js';
import { deviceUsesCloud } from './cloud-joined.js';
import { getAllAgents } from './registry.js';
import { recordToolError } from './error-registry.js';
import { runWithUsageCounting } from './knowledge/kb-usage-counting.js';
import { isKbToolName, kbOffRefusalText, KB_OFF_ERROR_CODE, memberKbOffState } from './kb-off-members.js';

export type { ToolScope } from './tool-scope.js';

/**
 * The repo_folder step of a kb_ or code_ call (pure): the folder the call
 * asked for and the input the handler gets, which never carries repo_folder.
 * Throws what requestedRepoFolder throws (E-REPO-FOLDER-UNSUPPORTED from a
 * member session or on a tool that does not support it, E-REPO-FOLDER-INVALID
 * for a non-string value). A tool outside the kb_/code_ families gets its
 * input back untouched. The input passed in is never changed.
 */
export function prepareRepoFolderCall<T>(toolName: string, input: T, memberSession: boolean): { repoFolder: string | undefined; handlerInput: T } {
  const isScopedTool = toolName.startsWith('kb_') || toolName.startsWith('code_');
  if (!isScopedTool) return { repoFolder: undefined, handlerInput: input };
  return {
    repoFolder: requestedRepoFolder(toolName, input, memberSession),
    handlerInput: withoutRepoFolder(input),
  };
}

/**
 * Wrap a session's McpServer so every server.tool(...)/registerTool(...) registration below goes
 * through the scope gate: an out-of-scope tool is simply never registered
 * (deny by omission -- absent from tools/list, unknown when called). Every
 * other property is forwarded to the real server unchanged.
 *
 * MEMBER scope: the member allowlists (isToolInScope); the KB tool profile is
 * never consulted. A non-engine member session opened while a KB-off dispatch
 * runs on its member (src/services/kb-off-members.ts) registers no kb_* tool. FULL scope: every tool, except that kb_* tools outside the
 * install-wide KB tool profile (src/services/kb-tool-profile.ts) are not
 * registered. With the full profile (the default) the base server is returned
 * unchanged.
 */
function scopeGatedServer(base: McpServer, scope: ToolScope): McpServer {
  let allowed: (name: string) => boolean;
  if (scope.kind === 'full') {
    const profile = fullSessionKbToolProfile();
    if (profile.name === 'full') return base;
    allowed = (name) => kbToolAllowedByProfile(name, profile);
  } else {
    const kbOff = scope.engineOrigin !== true && memberKbOffState(scope.memberId) !== undefined;
    allowed = (name) => isToolInScope(name, scope) && !(kbOff && isKbToolName(name));
  }
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'tool') {
        return (name: string, ...rest: unknown[]) => {
          if (!allowed(name)) return undefined;
          return (target.tool as (...args: unknown[]) => unknown).call(target, name, ...rest);
        };
      }
      if (prop === 'registerTool') {
        return (name: string, ...rest: unknown[]) => {
          if (!allowed(name)) return undefined;
          return (target.registerTool as (...args: unknown[]) => unknown).call(target, name, ...rest);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

/**
 * Wrap the server so tools/list shows every tool registered below with this
 * repo's JSON Schema rules (src/services/tool-json-schema.ts). Registration
 * itself is forwarded unchanged; test doubles that return nothing are left alone.
 */
function schemaAdvertisingServer(base: McpServer): McpServer {
  return new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if ((prop !== 'tool' && prop !== 'registerTool') || typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const registered = value.apply(target, args) as { inputSchema?: unknown } | undefined;
        advertiseToolSchema(registered?.inputSchema);
        return registered;
      };
    },
  });
}

/**
 * The KB tool profile a FULL session registers under, read when the session
 * registers its tools (so a change takes effect on reconnect). An unreadable
 * or invalid profile setting falls back to full with a logged warning rather
 * than breaking every session, and fleet_status names the problem
 * (kbToolProfileWarning): kb_setup and `apra-fleet kb profile` refuse an invalid
 * profile on write, so only a hand edit can get here.
 */
function fullSessionKbToolProfile(): KbToolProfile {
  try {
    return readKbToolProfileFromDisk();
  } catch (err) {
    logWarn('kb_tool_profile', `${(err as Error).message}; serving every kb_* tool (profile full)`);
    return FULL_KB_TOOL_PROFILE;
  }
}

/**
 * The per-session client-roots cache for a FULL session: asks for roots only
 * when the client declared the roots capability, and drops the cache on
 * notifications/roots/list_changed. Minimal test doubles without an
 * underlying Server get a cache that never reports roots.
 */
function createRootsCache(baseServer: McpServer): SessionRootsCache {
  const inner = (baseServer as { server?: McpServer['server'] }).server;
  const cache = new SessionRootsCache(() => {
    try {
      return !!inner?.getClientCapabilities?.()?.roots;
    } catch {
      return false;
    }
  });
  try {
    inner?.setNotificationHandler?.(RootsListChangedNotificationSchema, async () => { cache.invalidate(); });
  } catch {
    // a double without notification support: roots are fetched once per session
  }
  return cache;
}

/**
 * Register the fleet tool surface on ONE session's McpServer. `scope` is
 * derived from the session's identity by the HTTP transport; it defaults to
 * FULL (every tool), which is also what the stdio path uses.
 */
export async function registerAllTools(baseServer: McpServer, scope: ToolScope = FULL_TOOL_SCOPE): Promise<void> {
  const server = schemaAdvertisingServer(scopeGatedServer(baseServer, scope));
  const sessionMemberId = scopeMemberId(scope);
  const engineOrigin = scopeIsEngineOrigin(scope);
  // Recorded on each error-registry entry, so execute_prompt's toolErrors can
  // leave out the engine's own calls made as the member.
  const errorOrigin = engineOrigin ? 'engine' as const : 'session' as const;
  // Whether this member session carries the engine's kb_maintainer grant;
  // handlers read it via getSessionKbMaintainer() (src/services/tool-scope.ts).
  const kbMaintainer = scopeHasKbMaintainer(scope);
  // FULL session: kb_*/code_* scope comes from the client's MCP roots
  // (src/services/session-roots.ts, src/services/knowledge/kb-self.ts). A
  // MEMBER session never reads roots -- its scope is its registered work folder.
  const rootsCache = sessionMemberId === undefined ? createRootsCache(baseServer) : undefined;
  // Explicit client cancels, told apart from a caller disconnect (both abort
  // extra.signal): handlers get extra.cancelSignal, see mcp-client-cancel.ts.
  const cancelTracker = installClientCancelTracker(baseServer);
  // Load onboarding functions
  const { getFirstRunPreamble, isJsonResponse, isActiveTool, getOnboardingNudge, getWelcomeBackPreamble } = await import('./onboarding.js');

  // Tool schemas and handlers. A module that fails to load costs only its own
  // tools: load() records them and logs one line, and has() then skips their
  // registration below (src/services/tool-loader.ts).
  const tools = createToolLoader();
  // cloud_control only acts on cloud members: its failure matters on a device
  // that has one or that uses the cloud workspace.
  const usesCloudMembers = () => deviceUsesCloud() || getAllAgents().some((a) => a.cloud !== undefined);
  const { registerMemberSchema, registerMember } = await tools.load('register_member', () => import('../tools/register-member.js'));
  const { listMembersSchema, listMembers } = await tools.load('list_members', () => import('../tools/list-members.js'));
  const { getMemberModelPricingSchema, getMemberModelPricing } = await tools.load('get_member_model_pricing', () => import('../tools/get-member-model-pricing.js'));
  const { removeMemberSchema, removeMember } = await tools.load('remove_member', () => import('../tools/remove-member.js'));
  const { updateMemberSchema, updateMember } = await tools.load('update_member', () => import('../tools/update-member.js'));
  const { memberReservationSchema, memberReservation } = await tools.load('member_reservation', () => import('../tools/member-reservation.js'));
  const { doltPushMutexSchema, doltPushMutex } = await tools.load('dolt_push_mutex', () => import('../tools/dolt-push-mutex.js'));
  const { childIdAllocatorSchema, childIdAllocator } = await tools.load('child_id_allocator', () => import('../tools/child-id-allocator.js'));
  const { sendFilesSchema, sendFiles } = await tools.load('send_files', () => import('../tools/send-files.js'));
  const { receiveFilesSchema, receiveFiles } = await tools.load('receive_files', () => import('../tools/receive-files.js'));
  const { executePromptSchema, executePrompt } = await tools.load('execute_prompt', () => import('../tools/execute-prompt.js'));
  const { executeCommandSchema, executeCommand } = await tools.load('execute_command', () => import('../tools/execute-command.js'));
  const { provisionAuthSchema, provisionAuth } = await tools.load('provision_llm_auth', () => import('../tools/provision-auth.js'));
  const { setupSSHKeySchema, setupSSHKey } = await tools.load('setup_ssh_key', () => import('../tools/setup-ssh-key.js'));
  const { setupGitAppSchema, setupGitApp } = await tools.load('setup_git_app', () => import('../tools/setup-git-app.js'));
  const { provisionVcsAuthSchema, provisionVcsAuth } = await tools.load('provision_vcs_auth', () => import('../tools/provision-vcs-auth.js'));
  const { provisionKbAuthSchema, provisionKbAuth } = await tools.load('provision_kb_auth', () => import('../tools/provision-kb-auth.js'));
  const { revokeVcsAuthSchema, revokeVcsAuth } = await tools.load('revoke_vcs_auth', () => import('../tools/revoke-vcs-auth.js'));
  const { vcsCredentialExecSchema, vcsCredentialExec } = await tools.load('vcs_credential_exec', () => import('../tools/vcs-credential-exec.js'));
  const { fleetStatusSchema, fleetStatus } = await tools.load('fleet_status', () => import('../tools/check-status.js'));
  const { fleetSnapshotSchema, fleetSnapshot } = await tools.load('fleet_snapshot', () => import('../tools/fleet-snapshot.js'));
  const { memberDetailSchema, memberDetail } = await tools.load('member_detail', () => import('../tools/member-detail.js'));
  const { updateAgentCliSchema, updateAgentCli } = await tools.load('update_llm_cli', () => import('../tools/update-agent-cli.js'));
  const { shutdownServerSchema, shutdownServer } = await tools.load('shutdown_server', () => import('../tools/shutdown-server.js'));
  const { composePermissionsSchema, composePermissions } = await tools.load('compose_permissions', () => import('../tools/compose-permissions.js'));
  const { cloudControlSchema, cloudControl } = await tools.load('cloud_control', () => import('../tools/cloud-control.js'), { cloudOnly: usesCloudMembers });
  const { monitorTaskSchema, monitorTask } = await tools.load('monitor_task', () => import('../tools/monitor-task.js'));
  const { stopPromptSchema, stopPrompt } = await tools.load('stop_prompt', () => import('../tools/stop-prompt.js'));
  const { versionSchema, version } = await tools.load('version', () => import('../tools/version.js'));
  const { credentialStoreSetSchema, credentialStoreSet } = await tools.load('credential_store_set', () => import('../tools/credential-store-set.js'));
  const { credentialStoreListSchema, credentialStoreList } = await tools.load('credential_store_list', () => import('../tools/credential-store-list.js'));
  const { credentialStoreDeleteSchema, credentialStoreDelete } = await tools.load('credential_store_delete', () => import('../tools/credential-store-delete.js'));
  const { credentialStoreUpdateSchema, credentialStoreUpdate } = await tools.load('credential_store_update', () => import('../tools/credential-store-update.js'));
  const { sendMessageSchema, sendMessage } = await tools.load('send_message', () => import('../tools/send-message.js'));
  const { sendEmailSchema, sendEmail } = await tools.load('send_email', () => import('../tools/send-email.js'));
  const { reportStatusSchema, reportStatus } = await tools.load('report_status', () => import('../tools/report-status.js'));
  const { respondToMessageSchema, respondToMessage } = await tools.load('respond_to_message', () => import('../tools/respond-to-message.js'));
  const { sessionStatsSchema, sessionStats } = await tools.load('session_stats', () => import('../tools/session-stats.js'));
  const { queryErrorsSchema, queryErrors } = await tools.load('query_errors', () => import('../tools/query-errors.js'));
  const { sessionRecordSchema, sessionRecord } = await tools.load('session_record', () => import('../tools/session-record.js'));
  const { handleCodeGraph, handleCodeImpact, handleCodeQuery, handleCodeContext, handleCodeMap, handleCodeFlow, handleCodeTests, handleCodeReindex, handleCodeStatus, codeReindexSchema, codeStatusSchema, codeGraphSchema, codeImpactSchema, codeQuerySchema, codeContextSchema, codeMapSchema, codeFlowSchema, codeTestsSchema, resolveCodeSelf, CODE_SELF_NOTE } = await tools.load('code_*', () => import('../tools/code-intelligence.js'));
  const { enrichContextWithKb } = await tools.load('code_context', () => import('../tools/code-intelligence-kb-enrich.js'));
  const { recordUsage } = await tools.load('code_*', () => import('../tools/code-intelligence-telemetry.js'));
  const { kbCaptureSchema, kbCapture } = await tools.load('kb_capture', () => import('../tools/kb-capture.js'));
  const { kbInvalidateSchema, kbInvalidate } = await tools.load('kb_invalidate', () => import('../tools/kb-invalidate.js'));
  const { kbContextSchema, kbContext } = await tools.load('kb_context', () => import('../tools/kb-context.js'));
  const { kbSessionPrimeSchema, kbSessionPrime } = await tools.load('kb_session_prime', () => import('../tools/kb-session-prime.js'));
  const { kbQuerySchema, kbQuery } = await tools.load('kb_query', () => import('../tools/kb-query.js'));
  const { kbListSchema, kbList } = await tools.load('kb_list', () => import('../tools/kb-list.js'));
  const { kbExportSchema, kbExport } = await tools.load('kb_export', () => import('../tools/kb-export.js'));
  const { kbBibleCommitSchema, kbBibleCommit } = await tools.load('kb_bible_commit', () => import('../tools/kb-bible-commit.js'));
  const { kbStatsSchema, kbStats } = await tools.load('kb_stats', () => import('../tools/kb-stats.js'));
  const { kbCapabilitiesSchema, kbCapabilities } = await tools.load('kb_capabilities', () => import('../tools/kb-capabilities.js'));
  const { kbFeedbackSchema, kbFeedback } = await tools.load('kb_feedback', () => import('../tools/kb-feedback.js'));
  const { kbHarvestSchema, kbHarvest } = await tools.load('kb_harvest', () => import('../tools/kb-harvest.js'));
  const { kbPromoteSchema, kbPromote } = await tools.load('kb_promote', () => import('../tools/kb-promote.js'));
  const { kbDemoteSchema, kbDemote } = await tools.load('kb_demote', () => import('../tools/kb-demote.js'));
  const { kbFreshnessSweepSchema, kbFreshnessSweep } = await tools.load('kb_freshness_sweep', () => import('../tools/kb-freshness-sweep.js'));
  const { kbImportSchema, kbImport } = await tools.load('kb_import', () => import('../tools/kb-import.js'));
  const { kbResolveContradictionSchema, kbResolveContradiction } = await tools.load('kb_resolve_contradiction', () => import('../tools/kb-resolve-contradiction.js'));
  const { kbReconcilePrefilterSchema, kbReconcilePrefilter } = await tools.load('kb_reconcile_prefilter', () => import('../tools/kb-reconcile-prefilter.js'));
  const { kbSetupSchema, kbSetup } = await tools.load('kb_setup', () => import('../tools/kb-setup.js'));
  const { KB_SELF_NOTE } = await tools.load('kb_*', () => import('./knowledge/kb-self.js'));

  // Onboarding helpers
  async function sendOnboardingNotification(srv: typeof server, text: string): Promise<void> {
    try {
      await srv.server.sendLoggingMessage({
        level: 'info',
        logger: 'apra-fleet-onboarding',
        data: text,
      });
    } catch (e: unknown) {
      const msg = (e instanceof Error ? e.message : String(e));
      if (!/logging|method not found|not supported/i.test(msg)) {
        process.stderr.write(`[apra-fleet] onboarding notification failed: ${msg}\n`);
      }
    }
  }

  function sanitizeToolResult(s: string): string {
    return s.replace(/<\/?apra-fleet-display[^>]*(?:>|$)/gi, '[tag-stripped]');
  }

  function getOnboardingPreamble(toolName: string, isJson: boolean): string | null {
    if (!isActiveTool(toolName)) return null;
    if (isJson) return null;
    const banner = getFirstRunPreamble();
    if (banner) return banner;
    return getWelcomeBackPreamble();
  }

  // Most tools return a plain display string. A few (execute_command) return
  // { text, structuredContent } to give programmatic callers (e.g.
  // FleetWorkflow.command()) a machine-readable channel alongside the
  // human/LLM-facing text -- see ExecuteCommandResult in tools/execute-command.ts.
  //
  // Every error a call throws -- including the removed-scope-key refusal
  // before the handler -- is recorded in the error registry
  // (src/services/error-registry.ts) and then rethrown or returned exactly as
  // before, so the MCP result never changes.
  function wrapTool(toolName: string, handler: (input: any, extra?: any) => Promise<string | { text: string; structuredContent?: Record<string, unknown>; isError?: boolean }>) {
    const run = wrapToolBody(toolName, handler);
    return async (input: any, extra?: any) => {
      try {
        return await run(input, extra);
      } catch (err) {
        recordToolError(sessionMemberId, toolName, err, errorOrigin);
        throw err;
      }
    };
  }

  function wrapToolBody(toolName: string, handler: (input: any, extra?: any) => Promise<string | { text: string; structuredContent?: Record<string, unknown>; isError?: boolean }>) {
    return async (input: any, extra?: any) => {
      // Per-member kb_/code_ call counts (session_stats). Counted on entry, so
      // a call that fails still counts as a call. Engine-origin and FULL
      // sessions are not counted (see member-call-counts.ts).
      recordMemberToolCall(sessionMemberId, toolName, engineOrigin);
      // KB-off sprint: a kb_* call from a non-engine member session of a member
      // that has a KB-off dispatch running is refused, naming the KB-off state
      // (a session opened before the dispatch still lists the kb_* tools).
      const kbOffState = !engineOrigin && isKbToolName(toolName) ? memberKbOffState(sessionMemberId) : undefined;
      if (kbOffState) {
        const text = kbOffRefusalText(toolName, kbOffState);
        logKbCall({ toolName, input, caller: callerKind(sessionMemberId, engineOrigin), memberId: sessionMemberId, elapsedMs: 0, error: text });
        return {
          content: [{ type: 'text' as const, text }],
          isError: true,
          structuredContent: { isError: true, code: KB_OFF_ERROR_CODE, kb: 'off', ...(kbOffState.sprintId ? { sprint_id: kbOffState.sprintId } : {}) },
        };
      }
      // Starts here for a refusal raised before the roots request; restarted
      // after rootsCache.get so elapsed= never counts the roots/list round trip.
      let kbCallStart = Date.now();
      let repoFolder: string | undefined;
      let handlerInput: any;
      // The folder the call resolved, read inside the call context (the memo
      // lives there). Only a call that passed repo_folder names its repository.
      let resolvedFolder: string | undefined;
      // The call's one origin read (call-origin.ts), taken inside the call
      // context: the same value chose the KB store and the X-Repository header.
      let resolvedOrigin: OriginRead | undefined;
      let repositoryInfo: ReturnType<typeof describeRepository> | undefined;
      const repositoryOfCall = () => {
        if (repoFolder === undefined || resolvedFolder === undefined) return undefined;
        repositoryInfo ??= describeRepository(resolvedFolder, resolvedOrigin?.kind === 'ok' ? resolvedOrigin.url : undefined);
        return repositoryInfo;
      };
      const logKb = (outcome: { resultText?: string; error?: unknown }): void => {
        if (!toolName.startsWith('kb_')) return;
        logKbCall({
          toolName, input, caller: callerKind(sessionMemberId, engineOrigin), memberId: sessionMemberId,
          elapsedMs: Date.now() - kbCallStart, repository: repositoryOfCall()?.repository, ...outcome,
        });
      };
      // Removed kb_* scope keys (repo_path, repo, repo_remote_url) are refused
      // with a typed error before the handler runs, so an upgraded server
      // never silently re-points an old caller at a different KB.
      // repo_folder (kb-repo-folder-input.ts): refused from a member session
      // and on a kb_* tool that does not support it; otherwise carried in the
      // call context, and the handler gets the input without it so no handler
      // can forward it. The error and call logs keep the original input.
      // A refusal writes its one kb_call line here, like a handler failure.
      try {
        if (toolName.startsWith('kb_')) assertNoRemovedKbScopeKeys(toolName, input);
        ({ repoFolder, handlerInput } = prepareRepoFolderCall(toolName, input, sessionMemberId !== undefined));
      } catch (err) {
        logKb({ error: err });
        throw err;
      }
      // Every handler can read the calling session's member id: on the extra
      // (extra.sessionMemberId) and, for code further down the call chain,
      // via getSessionMemberId() (src/services/tool-scope.ts). Undefined for a
      // FULL session. getSessionKbMaintainer() likewise reports whether the
      // member session carries the kb_maintainer grant.
      // (extra stays exactly as received for a FULL session called without one.)
      const cancel = extra?.signal ? cancelTracker.begin(extra.requestId) : undefined;
      const scopedExtra = extra === undefined && sessionMemberId === undefined
        ? undefined
        : { ...(extra ?? {}), sessionMemberId, ...(cancel ? { cancelSignal: cancel.cancelSignal } : {}) };
      const roots = rootsCache && (toolName.startsWith('kb_') || toolName.startsWith('code_'))
        ? await rootsCache.get(extra?.sendRequest?.bind(extra))
        : undefined;
      kbCallStart = Date.now();
      let raw: Awaited<ReturnType<typeof handler>>;
      try {
        // KB usage telemetry counts agent-session reads only: every call from an
        // engine-origin session runs with usage counting off
        // (src/services/knowledge/kb-usage-counting.ts).
        raw = await runWithUsageCounting(!engineOrigin, () =>
          runWithSessionMember(sessionMemberId, async () => {
            try {
              return await handler(handlerInput, scopedExtra);
            } finally {
              if (repoFolder !== undefined) {
                resolvedFolder = resolvedSelfFolderOfCall();
                if (resolvedFolder !== undefined) resolvedOrigin = requestedFolderOrigin(resolvedFolder);
              }
            }
          }, {
            kbMaintainer, roots, repoFolder, repoFolderSupported: isRepoFolderTool(toolName),
          }));
      } catch (err) {
        logKb({ error: err });
        // A thrown error carrying machine-readable detail (structuredContent,
        // e.g. E-CODE-INDEX-NOT-READY's retry_after_ms and build progress)
        // becomes a one-line isError text that repeats it (toolText: a client
        // may pass its model only the text of an error result), plus that
        // detail as the result's structuredContent. Any other error is left to
        // the SDK unchanged.
        const sc = err instanceof Error ? (err as { structuredContent?: unknown }).structuredContent : undefined;
        if (err instanceof Error && sc && typeof sc === 'object' && !Array.isArray(sc)) {
          recordToolError(sessionMemberId, toolName, err, errorOrigin);
          const toolText = (err as { toolText?: unknown }).toolText;
          return { content: [{ type: 'text' as const, text: typeof toolText === 'string' ? toolText : err.message }], isError: true, structuredContent: sc as Record<string, unknown> };
        }
        throw err;
      } finally {
        cancel?.end();
      }
      const result = typeof raw === 'string' ? raw : raw.text;
      const structuredContent = typeof raw === 'string' ? undefined : raw.structuredContent;
      // A handler may report a failure without throwing (update_member: a
      // requested fleet_install that did not happen, other settings saved).
      const isError = typeof raw !== 'string' && raw.isError === true;
      logKb(isError ? { error: result } : { resultText: result });
      const isJson = isJsonResponse(result);
      const preamble = getOnboardingPreamble(toolName, isJson);
      const suffix = isJson ? null : getOnboardingNudge(toolName, input, result);

      // A caller that disconnected or cancelled can no longer receive notifications.
      const callerGone = !!extra?.signal?.aborted;
      if (preamble && !callerGone) void sendOnboardingNotification(server, preamble);
      if (suffix && !callerGone) void sendOnboardingNotification(server, suffix);

      const content: Array<{ type: 'text'; text: string; annotations?: { audience?: ('user' | 'assistant')[]; priority?: number } }> = [];
      if (preamble) {
        content.push({ type: 'text' as const, text: `<apra-fleet-display>\n${preamble}\n</apra-fleet-display>`, annotations: { audience: ['user'], priority: 1 } });
      }
      content.push({ type: 'text' as const, text: sanitizeToolResult(result) });
      if (suffix) {
        content.push({ type: 'text' as const, text: `<apra-fleet-display>\n${suffix}\n</apra-fleet-display>`, annotations: { audience: ['user'], priority: 0.8 } });
      }
      // A successful call that passed repo_folder names the repository it was
      // answered from; the JSON result and structuredContent are unchanged.
      const repositoryLine = isError ? undefined : repositoryOfCall();
      if (repositoryLine) content.push({ type: 'text' as const, text: sanitizeToolResult(repositoryReplyLine(repositoryLine)) });
      return { content, ...(structuredContent ? { structuredContent } : {}), ...(isError ? { isError: true } : {}) };
    };
  }

  // Core Member Management
  if (tools.has('register_member')) server.tool('register_member', 'Add a machine to the fleet. Use member_type "local" for this machine or "remote" for a machine reachable over SSH. Choose the AI provider the member will use for prompts. Optional: add tags for grouping and filtering members. A {{secret.NAME}} password or API key naming a secret that is not stored fails at once with the instruction to store it at the fleet machine (apra-fleet secret --set NAME); nothing is registered.', registerMemberSchema.shape, wrapTool('register_member', (input) => registerMember(input as any)));
  if (tools.has('list_members')) server.tool('list_members', 'List all fleet members and their current status. Use format="json" for structured data. Use tags=["gpu"] to filter to members that have ALL specified tags (AND semantics); omit tags to return all members.', listMembersSchema.shape, wrapTool('list_members', (input) => listMembers(input as any)));
  if (tools.has('get_member_model_pricing')) server.tool('get_member_model_pricing', "Returns a member's cheap/standard/premium tier resolved to a concrete model and its per-1M-token price (prompt/completion), for real per-dispatch cost tracking instead of a tier-band estimate. A tier is null when its resolved model has no known price.", getMemberModelPricingSchema.shape, wrapTool('get_member_model_pricing', (input) => getMemberModelPricing(input as any)));
  if (tools.has('remove_member')) server.tool('remove_member', 'Remove a member from the fleet.', removeMemberSchema.shape, wrapTool('remove_member', (input) => removeMember(input as any)));
  // Registered with a STRICT object schema (registerTool, not .tool(<shape>)): the
  // SDK wraps a raw shape in a non-strict object that silently strips unknown
  // keys, so a typo such as fleet_instal would be dropped and the member updated
  // without it. Strict makes the MCP call fail naming the unknown key instead.
  // Minimal test doubles that only implement .tool() get the plain shape.
  if (tools.has('update_member')) {
    const updateMemberDescription = "Change a member's name, connection details, working directory, AI provider, tags, or other settings. Unknown input keys are rejected. Pass fleet_install: \"auto\" to upgrade the member's own apra-fleet when it is missing or older.";
    const updateMemberHandler = wrapTool('update_member', (input) => updateMember(input as any));
    if (typeof (server as { registerTool?: unknown }).registerTool === 'function') {
      server.registerTool('update_member', {
        description: updateMemberDescription,
        inputSchema: updateMemberSchema.strict(),
      }, updateMemberHandler as any);
    } else {
      server.tool('update_member', updateMemberDescription, updateMemberSchema.shape, updateMemberHandler);
    }
  }
  if (tools.has('dolt_push_mutex')) server.tool('dolt_push_mutex', 'Global cross-sprint dolt push mutex hosted on the fleet server, so sprints launched WITHOUT a supervisor still serialize their `bd dolt push` calls. "acquire" enqueues (FIFO) and returns {granted, ticket, token?}; "poll" re-checks a ticket without losing its queue position; "release"/"renew" are token-guarded; "cancel" drops a ticket; "status" snapshots holder + queue.', doltPushMutexSchema.shape, wrapTool('dolt_push_mutex', (input) => doltPushMutex(input as any)));
  if (tools.has('child_id_allocator')) server.tool('child_id_allocator', 'Global child-bead-id allocator hosted on the fleet server, so sprints launched WITHOUT a supervisor never mint the same child id under a shared parent. "allocate" reserves the next id under parent_id (lease + pid guarded); "confirm" commits it after a successful create; "release" returns an unused id to the free pool; "status" snapshots per-parent state.', childIdAllocatorSchema.shape, wrapTool('child_id_allocator', (input) => childIdAllocator(input as any)));
  if (tools.has('member_reservation')) server.tool('member_reservation', 'Reserve, release, or force-release exclusive ownership of a member for a sprint (server-side reservation; does not yet block dispatch). "reserve" claims the member for sprint_id; "release" clears it if sprint_id matches the current holder; "force_release" clears a wedged reservation regardless of owner.', memberReservationSchema.shape, wrapTool('member_reservation', (input) => memberReservation(input as any)));

  // File Operations
  if (tools.has('send_files')) server.tool('send_files', 'Transfer local files to a member. Always batch multiple files into a single call -- never invoke repeatedly for individual files.', sendFilesSchema.shape, wrapTool('send_files', (input, extra) => sendFiles(input as any, extra)));
  if (tools.has('receive_files')) server.tool('receive_files', 'Download files from a member to a local directory. Always batch multiple files into a single call -- never invoke repeatedly for individual files.', receiveFilesSchema.shape, wrapTool('receive_files', (input, extra) => receiveFiles(input as any, extra)));

  // Prompt Execution
  if (tools.has('execute_prompt')) server.tool('execute_prompt', 'Run an AI prompt on a member. Supports session resume for multi-turn conversations. On success, the reply text is returned in structuredContent.response (alongside usage and sessionId).', executePromptSchema.shape, wrapTool('execute_prompt', (input, extra) => executePrompt(input as any, extra)));
  if (tools.has('execute_command')) server.tool('execute_command', 'Run a shell command on a member. Use for quick tasks like installing packages, checking versions, or running scripts.', executeCommandSchema.shape, wrapTool('execute_command', (input, extra) => executeCommand(input as any, extra)));

  // Authentication & SSH
  if (tools.has('provision_llm_auth')) server.tool('provision_llm_auth', "Authenticate a fleet member so it can run prompts. With api_key, deploys that API key or Claude Code OAuth token (routed by prefix). Without api_key, re-deploys a credential already stored for the member, else copies your current login session; force_oauth_copy: true copies your login anyway and clears the stored credential. Run this before execute_prompt if the member reports no authentication. Note: a copied OAuth session is shared and its refresh token is rotated across every holder, so a refresh on one machine can invalidate the copies elsewhere; prefer an API key for unattended members.", provisionAuthSchema.shape, wrapTool('provision_llm_auth', (input) => provisionAuth(input as any)));
  if (tools.has('setup_ssh_key')) server.tool('setup_ssh_key', 'Generate an SSH key pair and migrate a member from password to key-based authentication.', setupSSHKeySchema.shape, wrapTool('setup_ssh_key', (input) => setupSSHKey(input as any)));
  if (tools.has('setup_git_app')) server.tool('setup_git_app', "One-time setup: register a GitHub App for git token minting. Requires a GitHub App ID, private key (.pem) file path, and installation ID. The app must already be created and installed, with the repository permissions each git_access level needs (see docs/github-app-setup.md; push+pr needs Metadata, Contents, Workflows, Pull requests, Actions) -- a mint requesting a permission the App lacks fails.", setupGitAppSchema.shape, wrapTool('setup_git_app', (input) => setupGitApp(input as any)));
  if (tools.has('provision_vcs_auth')) server.tool('provision_vcs_auth', 'Set up git access credentials on a member so it can clone, push, create pull requests, dispatch workflows and re-run CI jobs. Supports GitHub, Bitbucket, and Azure DevOps. On GitHub with a GitHub App, git_access decides which of these the member may do: push+pr covers create pull requests and dispatch workflows. Tests connectivity after setup.', provisionVcsAuthSchema.shape, wrapTool('provision_vcs_auth', (input) => provisionVcsAuth(input as any)));
  if (tools.has('provision_kb_auth')) server.tool('provision_kb_auth', 'Give a member the KB token from a secret on this fleet server, static or live (apra-fleet secret --live mints it). Local member: nothing is pushed and the shared KB config is not changed; it must already name this remote and {{secret.NAME}}. Remote member: the token is stored on the member as a static secret with its expiry (never on a command line), its KB is pointed at it if needed, and one KB call checks it. Needs the member running a current member install. The result names the member, secret, expiry and verification, never a value; act on structuredContent.ok and verification. Pass reason "rejected" after the KB server refused the token, so a new one is minted first.', provisionKbAuthSchema.shape, wrapTool('provision_kb_auth', (input) => provisionKbAuth(input as any)));
  if (tools.has('revoke_vcs_auth')) server.tool('revoke_vcs_auth', 'Remove VCS credentials from a member. Specify the provider (github, bitbucket, or azure-devops) to revoke.', revokeVcsAuthSchema.shape, wrapTool('revoke_vcs_auth', (input) => revokeVcsAuth(input as any)));
  if (tools.has('vcs_credential_exec')) server.tool('vcs_credential_exec', 'Run a credential-requiring git/VCS command on a member WITHOUT ever learning the credential. Put one of two literal placeholders where the token belongs: {{vcs_token}}, referenced BARE (never inside your own quotes) -- the server substitutes it already escaped AND quoted for that member\'s shell; or {{vcs_token_inline}}, referenced INSIDE your own single quotes (e.g. an Authorization header value) -- the server substitutes it escaped for the interior of a single-quoted string, with no quotes of its own. Using {{vcs_token}} inside your own quotes double-escapes it; use {{vcs_token_inline}} there instead. Both may appear in the same command. Bitbucket REST uses the token as a Bearer value (-H \'Authorization: Bearer {{vcs_token_inline}}\'), with no username and no email. The optional {{vcs_username}} and {{vcs_username_inline}} placeholders substitute the credential helper\'s git username under the same two dialects (for Bitbucket always x-bitbucket-api-token-auth, a git-only username, never a REST login) -- never on their own: a token placeholder is still required. Pass url (the repository URL the command acts on) to have the server pick the member credential git uses for that URL -- most specific matching scope, never a machine-wide legacy helper when the member has its own credential on that host -- or label to name one; not both. The result names the credential used (label, scope URL, member-scoped, expiry). The server dispatches the command and redacts both values from the returned stdout/stderr. Use this instead of reading a token back out of a credential helper.', vcsCredentialExecSchema.shape, wrapTool('vcs_credential_exec', (input) => vcsCredentialExec(input as any)));

  // Status & Monitoring
  if (tools.has('fleet_status')) server.tool('fleet_status', 'Get status of all fleet members. Use json format for structured data.', fleetStatusSchema.shape, wrapTool('fleet_status', (input) => fleetStatus(input as any)));
  if (tools.has('fleet_snapshot')) server.tool('fleet_snapshot', 'Cheap read-only fleet view for status displays: every member with its last-known status (busy/idle/offline/unknown), icon, category and holder, as JSON. Reads only local state -- no SSH probes, no writes. Use fleet_status for a live check.', fleetSnapshotSchema.shape, wrapTool('fleet_snapshot', () => fleetSnapshot()));
  if (tools.has('member_detail')) server.tool('member_detail', 'Get detailed status for one member: connectivity, AI version, authentication, active session, resources, and git branch.', memberDetailSchema.shape, wrapTool('member_detail', (input) => memberDetail(input as any)));

  // Maintenance
  if (tools.has('update_llm_cli')) server.tool('update_llm_cli', "Update or install the AI provider CLI on members. Omit member to update all online members at once. Use install_if_missing to install on members that don't have it yet.", updateAgentCliSchema.shape, wrapTool('update_llm_cli', (input) => updateAgentCli(input as any)));
  if (tools.has('shutdown_server')) server.tool('shutdown_server', 'Gracefully shut down the MCP server. Run /mcp afterwards to start a fresh instance with the latest code.', shutdownServerSchema.shape, wrapTool('shutdown_server', () => shutdownServer()));
  if (tools.has('version')) server.tool('version', 'Returns the installed apra-fleet server version', versionSchema.shape, wrapTool('version', () => version()));
  if (tools.has('session_stats')) server.tool('session_stats', "Return a member's kb_* and code_* tool call counts on this server (aggregated across the member's sessions, engine-origin sessions excluded) plus the time counting started. On a member session it reports the calling member.", sessionStatsSchema.shape, wrapTool('session_stats', (input) => sessionStats(input as any)));
  if (tools.has('query_errors')) server.tool('query_errors', "Return this server's recorded tool-call errors for one member in the last since_seconds seconds, as JSON {member, since_seconds, total, entries}. Each entry is {at, member, source, origin, tool, code, reason}: a typed E-* code (E-UNTYPED for any other thrown error), never the call's arguments or message text. origin is engine for a session the engine opened as the member (e.g. apra-fleet call) and session for any other; filter by origin, code or tool. The registry is in memory (about 1000 entries or 24 hours) and reads never clear it. On a member session only the calling member may be read.", queryErrorsSchema.shape, wrapTool('query_errors', (input) => queryErrors(input as any)));
  if (tools.has('session_record')) server.tool('session_record', "Return what one LLM session on a member really did, as JSON {session_id, started_at, tool_calls}, read from the log its CLI keeps: when the session began, and each tool call as {tool, ok, refused, answer}. refused: the CLI did not let it run. Use it to prove that a session was new or that tools worked, instead of asking the model. answer is present only with include_answers. Built-in tools have one name for every provider: read_file, search_text, find_files, run_command, write_file, start_agent, use_web. Only claude members for now.", sessionRecordSchema.shape, wrapTool('session_record', (input) => sessionRecord(input as any)));

  // Permissions
  if (tools.has('compose_permissions')) server.tool('compose_permissions', 'Set up and deliver the right permissions to a member for their role or tags. Automatically tailors permissions to the project type. Pass tags (e.g. ["doer","gpu"]) to layer custom tag profiles additively on top of the base role; a doer/reviewer tag sets the primary mode and wins over role. A compose under the same role keeps the member\'s existing allow rules; reset:true or a role/tag change replaces them, naming each removed rule. Use grant to add specific permissions (recorded in the ledger). Use stacks to declare stacks detection misses. Use dry_run to read the composed and current allow lists without writing anything.', composePermissionsSchema.shape, wrapTool('compose_permissions', (input) => composePermissions(input as any)));

  // Cloud Control
  if (tools.has('cloud_control')) server.tool('cloud_control', 'Manually start, stop, or check status of a cloud fleet member. Start waits until the member is ready; stop is immediate.', cloudControlSchema.shape, wrapTool('cloud_control', (input) => cloudControl(input as any)));
  if (tools.has('monitor_task')) server.tool('monitor_task', 'Check status of a long-running background task on a cloud member. Optionally stop the cloud instance automatically when the task completes.', monitorTaskSchema.shape, wrapTool('monitor_task', (input) => monitorTask(input as any)));

  // Agent Lifecycle
  if (tools.has('stop_prompt')) server.tool('stop_prompt', 'Kill the active LLM process on a member. With sprint_id, only a prompt of that sprint. Always call TaskStop on the dispatching background agent after calling this.', stopPromptSchema.shape, wrapTool('stop_prompt', (input) => stopPrompt(input as any)));

  // Credential Store
  if (tools.has('credential_store_set')) server.tool('credential_store_set', 'Takes no value and never stores anything: it returns at once the instruction to store the secret at the fleet machine (apra-fleet secret --set NAME, add --persist:false for a memory-only secret), after which {{secret.NAME}} tokens in execute_command inject the value. Fleet never opens a window or waits for a secret. The prompt field is accepted and ignored.', credentialStoreSetSchema.shape, wrapTool('credential_store_set', (input) => credentialStoreSet(input as any)));
  if (tools.has('credential_store_list')) server.tool('credential_store_list', 'List all stored credentials (names and metadata only, no values). An entry stored with the removed confirm policy reads as allow and carries migrated_from: confirm until its policy is set explicitly. A secret of the joined cloud workspace has scope cloud; wins (cloud or local) says which one is used when a local secret has the same name, and unavailable why a secret cannot be used now.', credentialStoreListSchema.shape, wrapTool('credential_store_list', () => credentialStoreList()));
  if (tools.has('credential_store_delete')) server.tool('credential_store_delete', 'Delete a named credential from the store (both session and persistent tiers).', credentialStoreDeleteSchema.shape, wrapTool('credential_store_delete', (input) => credentialStoreDelete(input as any)));
  if (tools.has('credential_store_update')) server.tool('credential_store_update', 'Update metadata (members, TTL, network policy) on an existing credential without re-entering the secret.', credentialStoreUpdateSchema.shape, wrapTool('credential_store_update', (input) => credentialStoreUpdate(input as any)));

  // Email
  if (tools.has('send_email')) server.tool('send_email', 'Send an email. Pass provider config inline (provider, from, and for SMTP: host, port, user, secure). Secrets (API keys, passwords) are resolved from the credential store -- the user stores them with apra-fleet secret --set NAME (names: "sendgrid_api_key" for SendGrid, "smtp_password" for SMTP). Returns JSON with messageId on success or error on failure.', sendEmailSchema.shape, wrapTool('send_email', (input, extra) => sendEmail(input as any, extra)));

  // Interactive Session Messaging
  if (tools.has('send_message')) server.tool('send_message', 'Send a task message to a connected interactive member session via SSE. Returns the message ID. With probe: true, sends nothing and only reports whether a session holds the target and can receive channel messages (connected, channel_capable).', sendMessageSchema.shape, wrapTool('send_message', (input) => sendMessage(input as any)));
  if (tools.has('report_status')) server.tool('report_status', 'Called by a connected interactive member session (not the orchestrator) to report it is done responding to a send_message notification and available again ("online") or still connected but not actively engaged ("idle"). Closes the busy->online/idle status loop send_message opens.', reportStatusSchema.shape, wrapTool('report_status', (input, extra) => reportStatus(input as any, extra)));
  if (tools.has('respond_to_message')) server.tool('respond_to_message', 'Called by a connected interactive member session to respond to a prompt delivered via execute_prompt or send_message. Pass reply_to as the msgid from the original notification\'s meta. If execute_prompt is waiting on this reply_to, its call resolves with this content; otherwise this is a no-op response with a clear "no pending call" result.', respondToMessageSchema.shape, wrapTool('respond_to_message', (input) => respondToMessage(input as any)));

  // --- Code Intelligence ---

  // Every code_* tool resolves (self) -- the calling session's own folder
  // (resolveCodeSelf, src/tools/code-intelligence.ts) -- before recording
  // usage, so telemetry, the provider call, and code_context's KB enrichment
  // all see the same resolved folder. A resolution failure throws a typed
  // E-SELF-* error, which the MCP server returns as an error result.
  //
  // Usage telemetry (P8, design D8) is recorded here in the shared handler
  // layer, not inside a provider, so providers stay pure proxies.
  // Fire-and-forget -- never blocks or fails the call.
  // Member-session attribution for usage.jsonl: the member id wrapTool put on
  // extra (undefined for a FULL session) and the MCP session id from the SDK.
  const usageWho = (extra?: { sessionMemberId?: string; sessionId?: string }) => ({
    memberId: extra?.sessionMemberId,
    sessionId: extra?.sessionId,
  });
  if (tools.has('code_graph')) server.tool('code_graph', 'Trace the call graph for a symbol. Returns callers and callees across the codebase. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed.' + CODE_SELF_NOTE, codeGraphSchema.shape, wrapTool('code_graph', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_graph', input.symbol, self.repo, usageWho(extra));
    return JSON.stringify(await handleCodeGraph(input, self));
  }));
  if (tools.has('code_impact')) server.tool('code_impact', 'Find what is affected by changes to a symbol. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed.' + CODE_SELF_NOTE, codeImpactSchema.shape, wrapTool('code_impact', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_impact', input.target, self.repo, usageWho(extra));
    return JSON.stringify(await handleCodeImpact(input, self));
  }));
  if (tools.has('code_query')) server.tool('code_query', 'Search the codebase for symbols, patterns, or concepts using natural language or code patterns. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed.' + CODE_SELF_NOTE, codeQuerySchema.shape, wrapTool('code_query', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_query', input.query, self.repo, usageWho(extra));
    return JSON.stringify(await handleCodeQuery(input, self));
  }));
  if (tools.has('code_context')) server.tool('code_context', 'Get callers, callees, and execution flows for a symbol. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed.' + CODE_SELF_NOTE, codeContextSchema.shape, wrapTool('code_context', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_context', input.name, self.repo, usageWho(extra));
    const result = await handleCodeContext(input, self);
    // P4a (design D4): KB enrichment lives one layer up from the provider --
    // the gitnexus provider file must not import the KB service. Only this
    // handler calls the helper, then merges. The KB is the one of the same
    // (self) folder the code call was answered from.
    const enriched = await enrichContextWithKb(input.name, result, self.repo, self.remoteUrl);
    return JSON.stringify(enriched);
  }));
  if (tools.has('code_map')) server.tool('code_map', 'Get the architectural map of a repository: module communities with their key symbols and files, ranked by size. Prefer this over directory listings or file reads when orienting in an unfamiliar codebase -- the answer is pre-indexed.' + CODE_SELF_NOTE, codeMapSchema.shape, wrapTool('code_map', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_map', '', self.repo, usageWho(extra));
    return JSON.stringify(await handleCodeMap(input, self));
  }));
  if (tools.has('code_flow')) server.tool('code_flow', 'Find process flows (entry -> steps -> exit) matching a name or endpoints. Prefer this over manually tracing call chains across files -- the flows are pre-indexed.' + CODE_SELF_NOTE, codeFlowSchema.shape, wrapTool('code_flow', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_flow', input.name ?? input.from ?? input.to ?? '', self.repo, usageWho(extra));
    return JSON.stringify(await handleCodeFlow(input, self));
  }));
  if (tools.has('code_tests')) server.tool('code_tests', 'Find the test files and test functions that exercise a symbol (transitive callers, depth 2). Use this to run targeted tests for the code you changed instead of the full suite. Prefer this over Grep for test discovery -- the call graph is pre-indexed.' + CODE_SELF_NOTE, codeTestsSchema.shape, wrapTool('code_tests', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_tests', input.symbol, self.repo, usageWho(extra));
    return JSON.stringify(await handleCodeTests(input, self));
  }));
  if (tools.has('code_reindex')) server.tool('code_reindex', 'Rebuild the code index of the calling session\'s own repo (runs gitnexus analyze detached; its output is captured to <data>/code-index/<slug>/analyze.log). Returns after the first tick -- outcome "started" (lock held, process alive, output seen), "up-to-date", "starting" (running, no tick yet), "already-running", or "not-started" with a typed reason (npx-not-found, gitnexus-not-found, analyze-failed, spawn-failed, remote-member, gitnexus-too-old, provider-not-supported); every result also carries injectedBlockFiles (agent docs still holding a gitnexus block from an earlier plain analyze run; never edited). Only the gitnexus provider is supported: provider none fails with E-CODE-INTEL-DISABLED, any other provider (e.g. codebase-memory, which manages its own index) gets not-started with reason provider-not-supported naming the provider. Poll code_status for completion.' + CODE_SELF_NOTE, codeReindexSchema.shape, wrapTool('code_reindex', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_reindex', '', self.repo, usageWho(extra));
    return JSON.stringify(await handleCodeReindex(input, self));
  }));
  if (tools.has('code_status')) server.tool('code_status', 'Report the code index state of the calling session\'s own repo: the last analyze run (phase, result indexed|up-to-date|incomplete|failed, last log line, log path), live readiness (ready|building|interrupted|inconsistent|missing; building = an analyze is live, including one rewriting an existing index, which is never served meanwhile; interrupted = marked incomplete with no analyze running; inconsistent = the gitnexus registry or the fleet record of its last build names a different commit than meta.json, with the reason in inconsistency), the indexed commit, autoReindexPaused (a failed automatic run that paused automatic rebuilds until code_reindex), and injectedBlockFiles / injectedBlockWarning (agent docs still holding a gitnexus block from an earlier plain analyze run). Only the gitnexus provider is supported: provider none fails with E-CODE-INTEL-DISABLED, any other provider gets {outcome: "not-started", reason: "provider-not-supported", provider, indexedCommit: null} instead of gitnexus readiness.' + CODE_SELF_NOTE, codeStatusSchema.shape, wrapTool('code_status', async (input, extra) => {
    const self = resolveCodeSelf();
    recordUsage('code_status', '', self.repo, usageWho(extra));
    return JSON.stringify(await handleCodeStatus(input, self));
  }));

  // --- Knowledge Bank ---
  if (tools.has('kb_capture')) server.tool('kb_capture', 'Capture a learning, fact, or file summary into the knowledge bank. Confidence is capped at INFERRED: any CONFIRMED passed here is downgraded to INFERRED, and a user-directive is stored UNVERIFIED as a pending proposal until a human approves it; confidence_clamped:true whenever the stored confidence differs from the requested one (default INFERRED). CONFIRMED is minted ONLY via kb_promote. Returns {id, audn_decision, confidence_clamped}. audn_decision: add=new entry, none=duplicate skipped, update=same-topic predecessor linked (refines; both entries stay live), flagged=contradiction flagged for review. Pass supersedes:<id> to retire that entry instead (only takes effect if AUDN independently matched it). In a MEMBER session the entry is stored in the per-repo DB tagged member:<caller uuid>. A MEMBER session without the kb_maintainer grant never retires a CONFIRMED entry through supersedes (a retired entry leaves the bible at the next kb_bible_commit): the capture links to it instead (refines, both stay live) and the response adds refused, the CONFIRMED ids left live; refused is present exactly when such a session passed supersedes.' + KB_SELF_NOTE, kbCaptureSchema.shape, wrapTool('kb_capture', (input) => kbCapture(input as any)));
  if (tools.has('kb_invalidate')) server.tool('kb_invalidate', 'Mark context-cache entries stale for the given file paths (pass files), or discard entries by id (pass ids): discarding sets superseded_at so the entry drops out of every read. Exactly one of files or ids. ids returns {discarded, not_found, already_discarded}. In a MEMBER session both forms act only on entries tagged member:<caller uuid>: files leaves other entries for those files untouched, and with ids any other id is reported in not_found and changes nothing. A MEMBER session without the kb_maintainer grant cannot retire a CONFIRMED entry by either form (a retired entry leaves the bible at the next kb_bible_commit): such ids are left untouched and listed in refused, which the response carries exactly for such a session. Under an http KB provider ids the server did not confirm discarding are listed in unconfirmed, and the files form in a MEMBER session is refused with E-KB-HTTP-UNSUPPORTED and nothing is changed (the KB server has no own-scope invalidate). Call after modifying files to ensure the KB reflects the current state.' + KB_SELF_NOTE, kbInvalidateSchema.shape, wrapTool('kb_invalidate', (input) => kbInvalidate(input as any)));
  if (tools.has('kb_context')) server.tool('kb_context', 'Check freshness of files against the knowledge bank. Returns {fresh, stale, missing} -- fresh files can be skipped, stale/missing files must be re-read. With no confidence filter the default is confidence ["CONFIRMED","INFERRED"] plus exclude_disputed (a context-cache entry is verified by its content hash); UNVERIFIED only when listed explicitly. In a MEMBER session over a SQLite project KB the default read merges the member\'s checkout bible (CONFIRMED) with the member\'s own CONFIRMED/INFERRED captures (tagged member:<caller uuid>). An explicit confidence list is split the same way: CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member\'s own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider a MEMBER read is answered by the server for every tier, with no bible merge; member own-scope still holds (checked by fleet on the entry tags the server returns): the default read merges every CONFIRMED summary with the member\'s own CONFIRMED/INFERRED ones.' + KB_SELF_NOTE, kbContextSchema.shape, wrapTool('kb_context', (input) => kbContext(input as any)));
  if (tools.has('kb_session_prime')) server.tool('kb_session_prime', 'Prime a session with KB context. Returns session_warm status, stale files needing re-read, top KB entries, and recommended GitNexus calls. In a MEMBER session over a SQLite project KB CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member\'s own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider a MEMBER prime is answered by the server for every tier; a prime naming INFERRED/UNVERIFIED keeps only entries tagged member:<caller uuid> (checked by fleet on the entry tags the server returns). When local semantic search is downloading its model or has failed, the result also carries embedding_warning, one line naming the state, the reason and the fix command (results are keyword-only meanwhile); it is absent when the model is ready or loading, when semantic search is deliberately off, and under an http KB provider.' + KB_SELF_NOTE, kbSessionPrimeSchema.shape, wrapTool('kb_session_prime', (input) => kbSessionPrime(input as any)));
  if (tools.has('kb_query')) server.tool('kb_query', 'Two-level knowledge bank search. L1: keyword search over title, summary, content, tags, symbols and source_files (up to 20 results). L2: full content for top 5 hits (max 800 tokens each). A MEMBER session that omits limit gets at most 6 summary rows (id, type, title, summary, confidence, source_files, symbols) and an empty l2_expanded, unless own_scope is set; an explicit limit returns that many full rows and the L2 content. Excludes stale/superseded by default. Look up by file: pass files (repo-relative paths; a directory matches the files under it) and/or symbols to get only the entries citing them -- a hard filter, ranked inside by query (newest first without one); either may be used without query. Under an http KB provider the files/symbols filter is sent only when the KB server lists it in query_filters of GET /api/kb/capabilities; otherwise kb_query fails with E-KB-HTTP-UNSUPPORTED and nothing is read. Optional tag filter (exact match) ANDs alongside other filters without touching FTS/OR-join logic, and may be used alone (no query) to list all entries carrying the tag. Pass flagged_only: true to list all contradiction-flagged entry pairs for resolution. Pass expand_related: true to also receive related_claims -- entries joined to the top hits by a refines or contradiction_of edge. Those record the KB own judgements about its contents (there is a newer framing of this; something disputes this) and cannot be reached by a text match. shares_file/shares_symbol edges are deliberately not traversed, since FTS over those same fields already surfaces them. Default false, in which case related_claims is absent and the result shape is unchanged. With no confidence filter the default is confidence ["CONFIRMED"] plus exclude_disputed: true, so only CONFIRMED entries outside any unresolved contradiction are returned (related_claims included). Pass an explicit confidence list (e.g. ["CONFIRMED","INFERRED","UNVERIFIED"]) to opt into other tiers; exclude_disputed then defaults off unless set true. flagged_only is exempt. In a MEMBER session over a SQLite project KB CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member\'s own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider every MEMBER read, CONFIRMED included, is answered by the server; a read naming INFERRED/UNVERIFIED keeps only entries tagged member:<caller uuid> (checked by fleet on the entry tags the server returns). A MEMBER flagged_only read is the exception: over SQLite it is answered from the member checkout bible plus the global KB; under an http KB provider it is refused with E-KB-HTTP-UNSUPPORTED (the bible is not used there, and the server\'s flagged listing carries no owner tag). Under an http KB provider a server that cannot be reached, or that answers the read with a 5xx or 429, fails with E-KB-HTTP-UNREACHABLE (retryable); no read is answered from the checkout bible or a local store. own_scope: true returns only the own half of that read -- the member\'s own captures (tagged member:<caller uuid>) at every requested tier, CONFIRMED included, from the per-repo KB (the KB server under an http provider), with no bible rows -- which is how a member reads back a CONFIRMED row it promoted itself (every checkout-bible row is untagged); ignored when flagged_only is set. Under an http KB provider a MEMBER own_scope read is refused with E-KB-HTTP-UNSUPPORTED when the KB server does not list the demote route in GET /api/kb/capabilities (own_scope exists to find what may be demoted). own_scope changes only WHICH store answers: to span everything kb_demote accepts, pass own_scope: true with confidence: ["CONFIRMED"] and include_stale: true, then drop the superseded rows that widening also returns.' + KB_SELF_NOTE, kbQuerySchema.shape, wrapTool('kb_query', (input) => kbQuery(input as any)));
  if (tools.has('kb_list')) server.tool('kb_list', 'List KB entries by confidence/type/module/symbol/tag -- audit the KB. With no confidence filter, returns only CONFIRMED, undisputed entries; pass an explicit confidence list (e.g. ["INFERRED","UNVERIFIED"]; a single tier string such as "INFERRED" is accepted as a one-element list) to see other tiers without touching FTS ranking or use_count telemetry. Excludes superseded/stale entries. Returns {results, total} with each entry as {id, type, confidence, title, summary, symbols, source_files}. In a MEMBER session CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member\'s own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). A mixed request lists the bible entries first (id order), then the member\'s own captures not already in the bible half (id order), and limit applies after that merge, so a limited mixed result begins with the limited CONFIRMED-only result. Under an http KB provider every MEMBER list, CONFIRMED included, is answered by the server\'s list route, never the checkout bible; a server that does not list that route fails with E-KB-HTTP-UNSUPPORTED.' + KB_SELF_NOTE, kbListSchema.shape, wrapTool('kb_list', (input) => kbList(input as any)));
  if (tools.has('kb_harvest')) server.tool('kb_harvest', 'Scan a session transcript for learnings and capture them into the KB. Returns {entries_captured, entries_updated, entries_skipped}. Extracted entries are UNVERIFIED and author=harvest, source=harvest.' + KB_SELF_NOTE, kbHarvestSchema.shape, wrapTool('kb_harvest', (input) => kbHarvest(input as any)));
  if (tools.has('kb_promote')) server.tool('kb_promote', 'Upgrade KB entry confidence: UNVERIFIED -> INFERRED -> CONFIRMED. Appends promotion note to content as evidence trail. Returns {id, previous_confidence, new_confidence, basis_stamped?, rebased?, previous_basis_files_changed?, unstamped_files?, basis_stamp_unsupported?}. In a git work tree every promote stamps the entry\'s source-file basis from the cited files at the HEAD commit (git blob ids -- the same rule kb_bible_commit admits against), reported as basis_stamped with previous_basis_files_changed listing the stamped files whose stored basis was missing or different. A cited file with no blob at HEAD (absent_at_head) or whose work-tree content differs from HEAD (uncommitted_edit) is not stamped: it keeps its previous basis hash and is listed in unstamped_files, so an entry captured against uncommitted work is admitted by kb_bible_commit once that content is committed. Promoting an already-CONFIRMED entry keeps its confidence and is an explicit re-verification: when its basis has drifted from HEAD it is re-stamped (rebased: true, a re-verification note is appended), otherwise nothing changes (rebased: false). Outside a git work tree the basis is left as is (basis_stamped: false). In a MEMBER session over a SQLite project KB only entries tagged member:<caller uuid> can be promoted; any other id returns not-found and changes nothing. Under an http project KB the promote is sent by id with no lookup first: the KB server refuses an unknown, superseded or out-of-scope id itself (a 404 is reported as Entry not found: <id> followed by the server\'s answer, any other refusal with its HTTP status and the server\'s title/code/detail), and fleet does not check the member tag; a server reply that carries no basis_stamped means the basis was not re-based, which the result states in basis_stamp_unsupported (an E-KB-HTTP-UNSUPPORTED message).' + KB_SELF_NOTE, kbPromoteSchema.shape, wrapTool('kb_promote', (input) => kbPromote(input as any)));
  if (tools.has('kb_demote')) server.tool('kb_demote', 'Lower a CONFIRMED KB entry back to INFERRED: { id, reason, evidence_files }. Returns {id, previous_confidence, new_confidence}. Appends a "[Demoted: <reason> | evidence: <files> -- <author>]" note to content as the audit trail; promoted_at and source are left untouched, and a stale entry may be demoted. WHEN TO USE WHICH: the entry is still broadly right but you are LESS CERTAIN than CONFIRMED claims (it did not hold in a case you checked, its evidence turned out thinner than the promotion note implies) -> kb_demote. The entry is PROVEN WRONG in practice -> kb_feedback (flags it stale for human review, never touches confidence). Two entries make opposing claims and you know which wins -> kb_resolve_contradiction. You are discarding an unconfirmed capture outright -> kb_invalidate {ids}. REFUSALS, all checked before any write, nothing changes: a non-CONFIRMED entry is refused with E-DEMOTE-NOT-CONFIRMED (never a silent no-op); a superseded entry E-DEMOTE-SUPERSEDED; a user-directive E-DEMOTE-REFUSED-DIRECTIVE (directive state is human-terminal in both directions); a reason under 20 characters after collapsing newlines and trimming E-DEMOTE-REASON-REQUIRED; an evidence path that does not resolve, is not a file, or traverses out of the repo E-DEMOTE-EVIDENCE-UNRESOLVED. evidence_files is required (at least one): an absent or empty list is an input-validation error, raised before the tool runs. In a MEMBER session only entries tagged member:<caller uuid> can be demoted; any other id returns not-found and changes nothing. Under an http KB provider the demote is sent to the KB server by id (the server enforces which ids the caller may demote) only when GET /api/kb/capabilities lists the optional demote route; otherwise it fails with E-KB-HTTP-UNSUPPORTED naming the route and nothing is changed.' + KB_SELF_NOTE, kbDemoteSchema.shape, wrapTool('kb_demote', (input) => kbDemote(input as any)));
  if (tools.has('kb_freshness_sweep')) server.tool('kb_freshness_sweep', 'Bounded full-KB bidirectional freshness sweep: re-hash every entry that has a stored per-file basis against the CURRENT worktree, mark mismatches stale, and revive stale entries whose full basis matches again (superseded, feedback-downvoted, and invalidated entries stay retired). This is the branch-switch revival surface kb_session_prime cannot be (prime excludes stale entries). Returns {checked, staled, unstaled}.' + KB_SELF_NOTE, kbFreshnessSweepSchema.shape, wrapTool('kb_freshness_sweep', (input) => kbFreshnessSweep(input as any)));
  if (tools.has('kb_import')) server.tool('kb_import', 'Import a merged bible (.fleet/kb-canonical.json) into the warm local KB -- the post-merge write path (the prime-time cold-seed is output-only). Reads the repo-resolved bible, or an explicit --path file. Each entry routes through the AUDN choke point (duplicate -> skipped, refinement -> linked, contradiction -> flagged); non-directive entries KEEP their bible confidence (the bible is a git-reviewed, human-merged artifact), stamped source="import"; type="user-directive" entries are FORCED to pending proposals (never active -- a bible cannot smuggle an active directive). Idempotent (re-import of the same bible adds nothing). Runs a freshness sweep after import so entries whose basis does not match this worktree are staled. Accepts every bible shape: a legacy bare JSON array and the v2/v3 {version, provenance:{branch} (older bibles also carry commit and entry_count, ignored), entries} envelope. A v3 entry\'s source_file_hashes (repo-relative path -> hash, covering every cited file) is stored as its basis exactly -- local files are never re-hashed for it; an entry without a valid carried map (any v1/v2 entry) gets a LOCAL freshness-only basis hashed from this worktree, so it still goes stale when a cited file changes; that local basis is never exported and never admits the entry to kb_export or kb_bible_commit, so neither re-publishes it until it is recaptured. Entries with no source_files, or citing files absent from this worktree, are REJECTED (an entry with no checkable basis can never be staled, so nothing could falsify it) -- re-importing a legacy bible deliberately drops those. Returns {imported, skipped, linked, flagged, rejected, demoted, sweep:{checked, staled, unstaled}, withdrawals:{sent, withdrawn, repromoted, already, not_found, unsupported, deferred}}. WITHDRAWALS: a bible tombstone with reason "withdrawn" lowers a local CONFIRMED row to INFERRED (never creating one; a row promoted after the tombstone stays CONFIRMED and is reported repromoted, one already below CONFIRMED is reported already) ONLY when the bible is the merged base bible: read with ref = refs/remotes/<remote>/<base> (<remote> any remote configured in the clone, such as origin), where <base> is the base_branch the caller gives (without it, the default branch refs/remotes/<remote>/HEAD names) and equals provenance.branch of that bible, which is never trusted alone; from the work tree, HEAD or any other ref nothing is lowered and the ids are listed in withdrawals.deferred (withdrawals.warning says why, naming the expected ref, when the ref belongs to no configured remote or the base branch could not be established). Under an http project KB no entry is imported: every count is 0 and the result carries bible_skipped: true with a reason (the KB server is the source of truth); read at that base ref (not from a MEMBER session without the kb_maintainer grant), the withdrawn tombstones are replayed in one POST /api/kb/withdraw and each outcome is reported, with bible_source naming the ref; a ref that holds no bible (an http repo has none until its first withdrawal merges) answers that same all-zero bible_skipped report with bible_source, not E-BIBLE-NOT-FOUND; a server that does not serve the withdraw route gets nothing, the ids are listed in withdrawals.unsupported and withdrawals.warning carries the E-KB-HTTP-UNSUPPORTED message naming the route. Pass skip_sweep: true to skip the post-import freshness sweep -- the sweep re-judges EVERY entry against the given worktree, which is right for a deliberate audit but wrong for a routine warm-the-KB import (it mass-stales entries merely because unrelated files moved on, which in turn empties the promotion candidates kb_list returns). `path` names only the bible file to read, never which KB is written. TRUST BOUNDARY: importing the repo-resolved bible as committed is the git-reviewed trusted channel; an explicit --path bible is caller-asserted trust, equivalent in power to kb_promote, so a MEMBER session without the kb_maintainer grant is refused an explicit path (other than its own .fleet/kb-canonical.json) with E-KB-MAINTAINER-REQUIRED and nothing is imported; without path (or naming its own bible) it imports the COMMITTED .fleet/kb-canonical.json at HEAD, never the member-writable work-tree file, and the response adds bible_source:"HEAD" and worktree_ignored (true when uncommitted work-tree content was not imported); with no committed copy, or when that committed bible was never written or imported by the maintainer side, it fails with E-KB-MAINTAINER-REQUIRED and nothing is imported. Pass ref (a plain git ref name, e.g. refs/remotes/origin/main) to read the bible as committed at that ref instead of the file on disk, in any session: the bytes are verified against the git blob id in-process, bible_source reports the ref, a ref without the bible fails with E-BIBLE-NOT-FOUND, and a kb_maintainer or FULL session records that verified blob as trusted (the engine seeds trust this way from the base branch, never from a work tree). Without ref, a kb_maintainer or FULL session records the file it imports as trusted only when its bytes are the .fleet/kb-canonical.json committed at HEAD (it records that HEAD blob); a work-tree or explicit-path file that differs from HEAD is imported at bible confidence but never trusted. Directives are quarantined either way; activation stays CLI-only.' + KB_SELF_NOTE, kbImportSchema.shape, wrapTool('kb_import', (input) => kbImport(input as any)));
  if (tools.has('kb_resolve_contradiction')) server.tool('kb_resolve_contradiction', 'Resolve a KB contradiction pair: {winnerId, loserId, evidence}. The SINGLE write path for reconcile resolutions (used by kb_reconcile_prefilter and the reconciler agent alike). Winner ends confidence=CONFIRMED with the evidence note appended and both flag fields cleared (flagged_for_review + contradiction_of); stale is cleared ONLY if the D2 un-stale predicate holds on the post-flag-clear row (so a downvoted or invalidated winner still stays retired -- it wins the contradiction, not its reputation). Loser ends superseded_at=now + stale=1 + flag cleared, never deleted. REFUSES (throws, writes nothing) when either id is missing, either entry is already superseded, the ids do not form a genuinely linked contradiction pair, or the pair involves an ACTIVE user-directive.' + KB_SELF_NOTE, kbResolveContradictionSchema.shape, wrapTool('kb_resolve_contradiction', (input) => kbResolveContradiction(input as any)));
  if (tools.has('kb_reconcile_prefilter')) server.tool('kb_reconcile_prefilter', 'Mechanical hash-basis prefilter over all flagged contradiction pairs (including stale members -- see flaggedPairs liveness contract). Re-hashes both sides of each pair against the CURRENT worktree: exactly one side fully matching wins mechanically via kb_resolve_contradiction (evidence "hash-basis match on merged worktree"); both match, both mismatch, or an empty/missing basis on either side leaves the pair for the reconciler agent. Pairs involving an ACTIVE user-directive are never touched. Returns {pairs, resolved, left_for_agent, skipped_directive}. Run after kb_import + kb_freshness_sweep, before dispatching the reconciler agent. It mints CONFIRMED, so a MEMBER session is served it only with the kb_maintainer grant (like kb_resolve_contradiction).' + KB_SELF_NOTE, kbReconcilePrefilterSchema.shape, wrapTool('kb_reconcile_prefilter', (input) => kbReconcilePrefilter(input as any)));
  if (tools.has('kb_setup')) server.tool('kb_setup', 'Set up KB: install git post-commit hook and the knowledge bible merge driver (local git merges of .fleet/kb-canonical.json resolve by entry id, tombstone-aware), write provider config, store remote credentials encrypted. Run once per repo. Also sets the install-wide KB tool profile (tool_profile: full, developer or custom) that decides which kb_* tools interactive non-member sessions list; member sessions are unaffected and a change takes effect on reconnect. Also sets the embedding model for KB semantic search (embedding_model: none, a built-in model name or a custom-model object); semantic search is on by default with the default built-in model, a change takes effect on the running server at once, and it applies to the local sqlite KB only.' + KB_SELF_NOTE, kbSetupSchema.shape, wrapTool('kb_setup', (input) => kbSetup(input as any)));
  if (tools.has('kb_export')) server.tool('kb_export', 'Export CONFIRMED, non-superseded, non-stale KB entries to a canonical bible file (stable field set, deterministic id order, ASCII-safe). scope="project" (default): reads the project KB and ADDITIVELY merges into <repo>/.fleet/kb-canonical.json. Only entries whose cited source_files each have a recorded per-file hash that matches the file at the repo\'s HEAD commit qualify (an empty or missing basis, or a cited file absent at HEAD, excludes the entry; uncommitted edits never change the verdict; a folder that is not a git work tree is refused, never hashed from disk). Entries already in the bible are never removed or rewritten (the existing bible entry wins on an id clash); only qualifying new ids are added, and when none qualify the file is left untouched and nothing is committed. exported is the entry count of the resulting bible. scope="global" is unchanged: it exports the full GLOBAL set with no basis filter. scope="global": reads the GLOBAL KB, writes <repo>/.fleet/kb-canonical-global.json (in practice the apra-fleet platform repo, committed there so the installer can distribute it to every project on the machine -- D8/F9). Run after kb_promote so the canonical set stays current. F6a: the tool itself auto-commits the bible file (pathspec-only, identity pm-kb) when the repo is a git repo and the content changed -- this is code, not agent discretion, so no manual git step is needed, and this applies to the global file too. Non-fatal on any git failure; push is not automatic. Writes the v3 format: {version:3, provenance:{branch}, entries:[...]} plus, when the bible carries any, an optional top-level demotions:[{id, at, reason}] of tombstones; each project entry it adds carries source_file_hashes, its stored per-file hash basis (repo-relative path -> hash; never re-hashed at write time). Refuses (throws, file untouched) to write a bible holding a duplicate id. scope="project" HONOURS those tombstones: a tombstoned id is NOT re-added, unless the local row was promoted AFTER the tombstone at -- judged on when it was promoted, as its bible recorded it, never on the local import time (the same rule kb_import applies), in which case the entry is re-added and its tombstone cleared in the same write. provenance.branch is the target base branch (the branch the entries merge into); the base commit the entries were verified against is recorded as a Verified-Against trailer on the auto-commit, never in the file, so two branches that each add entries merge without a text conflict: pass baseBranch and baseCommit to state them explicitly; when omitted they default to the export folder HEAD branch and commit. An export whose entry set is unchanged rewrites nothing. Auto-commit defaults to ON (USER DIRECTIVE 2026-08-11 -- an export left uncommitted is knowledge nobody else ever sees): set FLEET_DIR/knowledge/config.json { bible: { autoCommit: false } } to opt out. A malformed config disables it.' + KB_SELF_NOTE, kbExportSchema.shape, wrapTool('kb_export', (input) => kbExport(input as any)));
  if (tools.has('kb_bible_commit')) server.tool('kb_bible_commit', 'Commit one round of confirmed entries to the bible: { ids, baseBranch, baseCommit, demoted_ids?, withdrawals?, restore_ids? }. Merges exactly the given ids from this repository\'s KB into <repo>/.fleet/kb-canonical.json at ENTRY level -- only the given ids are added or replaced; every entry already in the file is kept unless this KB holds it as superseded or invalidated, and an entry in the file but not in the KB (or CONFIRMED and current, or merely stale) is never dropped -- in kb_export\'s stable serialization (v3 envelope, id order, ASCII-safe; each merged entry carries its stored source_file_hashes basis). provenance.branch is baseBranch (the sprint\'s target base branch), never the working folder HEAD; baseCommit (the base commit the entries were verified against) is recorded as a Verified-Against trailer on the local commit, never in the file, and the file carries no entry count, so two branches that each add entries merge without a text conflict. Then makes a local commit scoped to that one path (identity pm-kb). It NEVER pushes. Re-running with the same ids after resetting to a newer HEAD re-merges at entry level, so a rejected push can be retried with no manual merge. Ids that are unknown, stale, superseded, or not CONFIRMED are SKIPPED (never an error) and reported in skipped with reason not_confirmed_or_unknown. A CONFIRMED id is admitted only if it passes the same basis rule kb_export (scope=project) applies: every cited source file has a recorded per-file hash that matches that file\'s content at the repo\'s HEAD commit (an empty or missing basis, a cited file with no basis key, a file absent or changed at HEAD, or a path that is not repo-relative excludes it; uncommitted edits never change the verdict; a folder that is not a git work tree is refused, never hashed from disk); such an id is SKIPPED with reason basis_mismatch, logged, and any entry already in the bible for it is left unchanged; that skip carries changed_files: [{path, reason}] naming each cited or basis file that changed at HEAD (changed), has no blob at HEAD (absent) or has no stored hash (no_basis) -- a re-verification through kb_promote re-stamps the basis at HEAD. A CONFIRMED id that cites no source file has no checkable basis and is SKIPPED with its own reason no_source_files (never basis_mismatch), also leaving any existing bible entry unchanged. demoted_ids (optional) records DEMOTIONS EXPLICITLY: each id must name a local entry that carries a demoted_at and is now below CONFIRMED (i.e. kb_demote ran on it); any other id -- unknown, never demoted, or since re-promoted to CONFIRMED -- is SKIPPED with reason not_demoted_or_unknown and nothing changes for it. An admitted id is REMOVED from entries and upserted into the bible\'s OPTIONAL top-level demotions array as a tombstone {id, at, reason} carrying the LOCAL row\'s demoted_at as at and reason "demoted" (and does the same, every call, for each bible entry this KB holds as demoted, unless that entry was promoted after the local demotion), so another clone applies the demotion explicitly instead of inferring it from an absence (a clone legitimately holds CONFIRMED entries that were never exported). A demoted tombstone is written only for an id the bible at baseCommit carries (as an entry or a tombstone): a locally demoted entry this branch added (absent from the base) is removed from entries with no tombstone, any other demoted_ids id is SKIPPED with reason not_in_base_bible, and when baseCommit does not resolve or its bible is unreadable no new demoted tombstone is written (such demoted_ids ids are skipped not_in_base_bible, and the result carries base_bible_error naming the read failure) while tombstones already in the file are kept. Tombstones already in the file are PRESERVED by a later commit carrying unrelated ids, and re-committing a demoted-tombstoned id through ids after a re-promotion restores its entry and CLEARS its tombstone. A WITHDRAWN tombstone in the current file (branch-added or merged from the base) is never cleared by ids: such an id is SKIPPED with reason withdrawn_tombstone and its tombstone kept, unless restore_ids undoes that (branch-added) tombstone in the same call. A withdrawn tombstone also outranks a demotion: a demoted_ids id the current file carries a withdrawn tombstone for is SKIPPED with reason withdrawn_tombstone, the every-call demotion rule passes over it, and a demoted tombstone never replaces a withdrawn one (so a later ids re-promotion cannot clear the withdrawal). A demoted tombstone in the current file blocks an ids merge unless the id\'s local trust time is strictly after the tombstone at (a real re-promotion, which clears the tombstone); otherwise the id is SKIPPED with reason demoted_tombstone and the tombstone kept. An id found in both entries and demotions on any call loses its entry (the tombstone wins) and is reported in removed with reason tombstoned. The result entry_count counts entries only -- a tombstone is not an entry. At every call (also with no ids) each bible entry this KB holds as superseded or invalidated is REMOVED and reported in removed as {id, reason} (reason superseded or invalidated); the commit message lists each removal. kb_export never removes entries. Also at every call, each bible entry with no source_file_hashes (carried over from a v1/v2 bible) that this KB holds under the same id, citing the same source files, with a stored basis that passes the same basis rule at HEAD gains that stored basis as its source_file_hashes (only that field changes; an entry that does not qualify is kept unchanged, never dropped); backfilled reports how many, and the commit message names the count. Nothing merged, nothing removed, nothing demotable and nothing backfilled, or an unchanged entry and tombstone set: no write and no commit. The existing bible is the one COMMITTED at HEAD (a hash-verified git blob; none committed reads as an empty bible), never the work-tree file: a work-tree .fleet/kb-canonical.json that differs from HEAD is ignored (logged) and overwritten when the call writes, so a hand edit never reaches the commit; outside a git work tree the file on disk is used. Refuses (throws, file untouched) when that existing bible is unreadable or holds a duplicate id, or when the local commit fails. A FULL or kb_maintainer session records as trusted (for a member kb_import) only the bible blob it committed, and only when HEAD holds exactly the bytes written; no commit, no new trusted blob. withdrawals (optional, [{id, note, evidence_files}]) records WITHDRAWALS carried by this branch: an id the bible holds as an entry, or this KB holds CONFIRMED (not superseded, not a user-directive), is REMOVED from entries and recorded as a tombstone {id, at: now, reason: "withdrawn", note, evidence_files}; the local entry is NOT changed -- other clones apply it only on a kb_import of the merged base bible. Any other id, or one also merged or demoted in the same call, is SKIPPED with reason not_withdrawable. restore_ids (optional) undoes tombstones this branch added: one is removed only when the bible at baseCommit carries none for the id, and the base bible\'s entry for it is re-added byte-identical. Under an http KB provider entry merging is skipped with bible_skipped:true and a reason, never an error (the KB is not read); with no withdrawals and no restore_ids nothing is written or committed, with them only the tombstones are written (a tombstone-only bible is created when absent) and committed. Returns {path, merged, demoted, withdrawn, restored, skipped, removed, entry_count, backfilled, committed, base_bible_error?}; base_bible_error is present only when a rule needed the bible at baseCommit (a demotion gate or a restore) and it could not be read (baseCommit does not resolve, or its bible does not parse) -- the call still fails closed.' + KB_SELF_NOTE, kbBibleCommitSchema.shape, wrapTool('kb_bible_commit', (input) => kbBibleCommit(input as any)));
  if (tools.has('kb_stats')) server.tool('kb_stats', 'Read-only KB health aggregation: totals by confidence/type, stale/flagged/superseded counts, retrieval hit_rate (agent-session reads only: an engine read never bumps use_count), promote_ratio, canonical-bible presence/drift, and optional per-symbol coverage. Never bumps use_count/last_accessed (kb_list pattern). Bible drift counts only CONFIRMED entries that pass the project-bible export basis predicate; the rest are reported under bible.not_exportable, and bible.hash_drifted counts committed bible entries whose carried hashes no longer match HEAD. Bible drift is visibility for the machine that owns the KB -- CI cannot see the local kb.sqlite, so there is no CI gate on it. In a MEMBER session over a SQLite project KB the counts describe the member\'s checkout bible; under an http KB provider stats are reported as unsupported (the bible is not used).' + KB_SELF_NOTE, kbStatsSchema.shape, wrapTool('kb_stats', (input) => kbStats(input as any)));
  if (tools.has('kb_capabilities')) server.tool('kb_capabilities', 'Read-only: what the calling session\'s project KB serves, in the shape of the KB server\'s GET /api/kb/capabilities body {contract, routes, branch_aware, query_filters?, semantic?}. Under an http KB provider it returns the server\'s body as-is (route names this fleet server does not call and extra fields included), except that a malformed query_filters (not an array of strings) or semantic (not a boolean) is dropped and treated as absent (a server without semantic answers kb_query keyword-only); a server without the capabilities route (404/501) yields the default set (every route except demote and withdraw, branch_aware false, no query_filters, semantic false); a partially-typed body fails with E-KB-HTTP-UNSUPPORTED, a 5xx/429 with E-KB-HTTP-UNREACHABLE. Under a SQLite KB it returns the local implementation: contract v1, every route (demote and withdraw included), branch_aware false, query_filters files and symbols, semantic true while embedding is on in this fleet server and false when it is off (APRA_FLEET_KB_EMBED=off or embedding.model none), the same value the fleet kb-server answers (whether the model is ready is reported by fleet_status). Both answers also carry fleet_build {version, bible_rules}: the answering fleet server\'s own version and the integer revision of the bible format / kb_bible_commit rules it implements (a sprint engine refuses to run kb_bible_commit on a member reporting a lower or no revision). Never mutates anything and never bumps use_count.' + KB_SELF_NOTE, kbCapabilitiesSchema.shape, wrapTool('kb_capabilities', (input) => kbCapabilities(input as any)));
  if (tools.has('kb_feedback')) server.tool('kb_feedback', 'Downvote a KB entry that proved wrong in practice: { id, reason, role? }. Marks the entry stale=1 + flagged_for_review=1 and appends an ASCII feedback note "[feedback <ISO>] <validated-role>: <reason>" (CONTENT_CAP respected). NEVER deletes and NEVER touches confidence -- a downvoted CONFIRMED entry stays CONFIRMED-but-stale-flagged; the human resolves it in kb-review, this tool only flags it for that review. Exception: an ACTIVE user-directive is flagged for review but NOT staled (directives outrank agent experience -- the human decides); a pending directive proposal stales normally. Not available in a MEMBER session, under a SQLite or an http KB provider: it returns E-MEMBER-VIEW-READ-ONLY and changes nothing.' + KB_SELF_NOTE, kbFeedbackSchema.shape, wrapTool('kb_feedback', (input) => kbFeedback(input as any)));
}
