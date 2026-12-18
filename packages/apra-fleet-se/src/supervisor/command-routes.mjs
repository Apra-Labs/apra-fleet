// =============================================================================
// fleet-sprint supervisor -- POST /api/commands/:cmd
// =============================================================================
//
// The local HTTP face of the command registry (commands/index.mjs). Body
// `{ v?, args }`. 200 with the command's result; 400 bad_args (field);
// 404 unknown_command; 409 unsupported_version. Same request guards and
// route policy (auth.mjs ROUTE_POLICY, role operator) as the other
// mutating /api routes.
// =============================================================================

import { readJsonBody, sendJson } from './server.mjs';

/**
 * @param {{ route: Function }} supervisor
 * @param {{ dispatch: (name: string, body: unknown, ctx?: object) => Promise<{ status: number, body: object }> }} registry
 */
export function registerCommandRoutes(supervisor, registry) {
    supervisor.route('POST', '/api/commands/:cmd', async (req, res, ctx) => {
        const body = await readJsonBody(req);
        const actor = ctx?.auth?.actor;
        const out = await registry.dispatch(ctx.params.cmd, body ?? null, actor ? { actor } : {});
        sendJson(res, out.status, out.body);
    });
}
