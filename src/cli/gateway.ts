/**
 * `apra-fleet gateway <run|keys|check> --config <file>`: thin entry to the installed fleet-gateway
 * (~/.apra-fleet/gateway/bin/fleet-gateway.mjs, written by `apra-fleet install`). The gateway is an
 * identity-aware front for the fleet supervisor; this command only imports its CLI and calls its
 * exported main() with the arguments typed after `gateway` (the same import trampoline
 * `apra-fleet workflow` uses), so the binary and `node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs`
 * behave identically. The Azure deploy kit is at ~/.apra-fleet/gateway/deploy/azure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GATEWAY_DIR, GATEWAY_HOME_DIR } from './config.js';

export interface GatewayCliDeps {
  gatewayDir: string;
  importModule(url: string): Promise<Record<string, unknown>>;
  log(msg: string): void;
  error(msg: string): void;
}

function defaultDeps(): GatewayCliDeps {
  return {
    gatewayDir: GATEWAY_DIR,
    importModule: (url) => import(url) as Promise<Record<string, unknown>>,
    log: (m) => console.log(m),
    error: (m) => console.error(m),
  };
}

export function gatewayHelp(gatewayDir: string = GATEWAY_DIR): string {
  return `Usage: apra-fleet gateway <run|keys|check> --config <gateway.json> [--public]

Runs the installed fleet-gateway (${path.join(gatewayDir, 'bin', 'fleet-gateway.mjs')}), an
identity-aware front for the fleet supervisor: OpenID Connect sign-in, roles viewer/operator/admin,
published on a network address or through Azure Relay.

  run     start the gateway (creates its signing key on first start)
  keys    create the signing key if needed; print jwks.json and the matching supervisor command
  check   validate the config, reach the supervisor and the identity provider

Set up on Azure: ${path.join(gatewayDir, 'docs', 'setup-azure.md')}
  (deploy kit: ${path.join(gatewayDir, 'deploy', 'azure')}; your settings and keys: ${GATEWAY_HOME_DIR})
Equivalent: node "${path.join(gatewayDir, 'bin', 'fleet-gateway.mjs')}" <command> ...`;
}

/** Returns the exit code, or null when the gateway keeps running (`run`). */
export async function runGateway(args: string[], deps: GatewayCliDeps = defaultDeps()): Promise<number | null> {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    deps.log(gatewayHelp(deps.gatewayDir));
    return args.length === 0 ? 2 : 0;
  }
  const entry = path.join(deps.gatewayDir, 'bin', 'fleet-gateway.mjs');
  if (!fs.existsSync(entry)) {
    if (args.includes('--help') || args.includes('-h')) {
      deps.log(gatewayHelp(deps.gatewayDir));
      return 0;
    }
    deps.error(`Error: fleet-gateway is not installed (${entry} is missing). Run "apra-fleet install" ` +
      '(the default install includes it; "--workflows none" leaves it out).');
    return 1;
  }
  const mod = await deps.importModule(pathToFileURL(entry).href);
  if (typeof mod.main !== 'function') {
    deps.error(`Error: ${entry} does not export main(); reinstall with "apra-fleet install".`);
    return 1;
  }
  const code = await (mod.main as (argv: string[]) => Promise<number | null>)(args);
  return code ?? null;
}
