# fleet-gateway

An identity-aware gateway in front of the fleet supervisor. It signs people in with an OpenID Connect
provider (Microsoft Entra ID and Google out of the box), keeps a first-party session cookie, and vouches for every
request it forwards to the supervisor (on loopback) with a short-lived signed assertion. The supervisor, in
`trusted-front` mode, checks that signature with the gateway's public key and enforces the roles viewer,
operator and admin. Browsers reach the gateway either directly on a network address (`listen` transport) or,
from a machine behind a firewall, through Azure Relay (`azure-relay` transport: the gateway dials out, no
inbound port).

```
 browser --HTTPS--> [ transport ] --> fleet-gateway ------------------------> supervisor 127.0.0.1:8787
   |                 listen, or       1. Bearer token or session cookie        FLEET_SUPERVISOR_AUTH=trusted-front
   |                 Azure Relay      2. provider roles -> viewer/operator/admin    verifies X-Fleet-Identity
   |                                  3. CSRF, local-only routes, header strip      with the gateway's jwks.json
   |                                  4. X-Fleet-Identity: ES256, 60 s, per request
   v
 OpenID Connect provider (authorization code + PKCE, from the sign-in page)
```

One gateway fronts one supervisor. On Azure, one Relay namespace holds a hybrid connection per supervisor,
so any number of supervisors share one deployment.

`apra-fleet install` (0.4.7 or newer) installs the gateway to `~/.apra-fleet/gateway` and the
`fleet-gateway-setup` skill for your coding agent. Your own files (settings, signing keys) live in
`~/.apra-fleet/gateway-home`, which installs and updates never touch.

- **Set up on Azure (Entra ID sign-in, Azure Relay): [docs/setup-azure.md](docs/setup-azure.md).** Or ask your
  coding agent to "set up my fleet gateway". For Google sign-in over the same relay:
  [Use Google sign-in instead of Microsoft Entra ID](docs/setup-azure.md#use-google-sign-in-instead-of-microsoft-entra-id).
- **Other identity providers, or a LAN / your own reverse proxy:**
  [docs/identity-providers.md](docs/identity-providers.md) (section F for the LAN steps).
- [docs/transports.md](docs/transports.md): `listen` versus `azure-relay`; why server-sent events are refused
  over the relay.
- [docs/security.md](docs/security.md): what is reachable anonymously, keys, cookies, CSRF, threat notes.
- [deploy/azure/README.md](deploy/azure/README.md): reference of the Azure deploy scripts.
- The supervisor side: `packages/apra-fleet-se/docs/supervisor-auth.md` (mode `trusted-front`).

## Command line

Installed: `apra-fleet gateway <command> ...`, or `node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs <command> ...`.
From a checkout: `node packages/apra-fleet-gateway/bin/fleet-gateway.mjs <command> ...`.

```
fleet-gateway run   --config <file.json> [--public]   start the gateway
fleet-gateway keys  --config <file.json>              create the key if needed; print jwks.json and the supervisor command
fleet-gateway check --config <file.json>              validate config; supervisor reachable and in trusted-front mode; provider discovery
```

`--config` can also come from `FLEET_GATEWAY_CONFIG`. Exit status: 0 ok, 1 a check or the configuration
failed (the message names the setting), 2 usage error. `run` creates the key pair on first start, logs the
`jwks.json` path, the key id and the supervisor command line, and never logs the private key, provider
tokens, cookies or assertions.

## Configuration reference

One JSON file. Relative paths are resolved against the folder of the config file. Unknown settings are
refused (typos fail loudly). `"$comment"` at the top level is allowed.

### `supervisor`

| Setting | Default | Meaning |
|---|---|---|
| `url` | `http://127.0.0.1:8787` | The supervisor. Must be `http://` on a loopback address (127.x, `localhost`, `[::1]`): the supervisor accepts the gateway only over loopback. |

### `gateway`

| Setting | Default | Meaning |
|---|---|---|
| `issuer` | `fleet-gateway` | `iss` of every assertion; the supervisor's `FLEET_SUPERVISOR_FRONT_ISSUER` |
| `audience` | `fleet-supervisor` | `aud` of every assertion; the supervisor's `FLEET_SUPERVISOR_FRONT_AUDIENCE` |
| `keyDir` | `keys` | Folder of `gateway-private.pem` (created on first start, mode 0600 where supported) and `jwks.json` (public; give its path to the supervisor) |
| `publicOrigin` | listen on loopback: `http(s)://<host>:<port>`; azure-relay: `https://<namespace>` | The origin browsers use: CSRF checks and the sign-in redirect URI. Required when listening on a network address |
| `prefix` | `''` (listen); `/<hybridConnection>` (azure-relay, fixed) | Path the supervisor is published under; sent as `X-Forwarded-Prefix` when not empty. Segments of letters, digits, `. _ ~ -`; no `.` or `..` |
| `cookieSecure` | `true` | `Secure` attribute of the session cookie. `false` only for tests over plain http |
| `roleMap` | `{"fleet.admin":"admin","fleet.operator":"operator","fleet.viewer":"viewer"}` | Provider role or group name -> fleet role (`viewer`, `operator`, `admin`). Unmapped names are dropped; a user with none is refused |
| `sse` | `pass` (listen); `refuse204` (azure-relay, required) | `pass` streams server-sent events; `refuse204` answers them with 204 (for transports that buffer responses) |
| `maxBodyBytes` | `5242880` | Largest request body forwarded (413 above); 1024 to 5242880 |
| `maxInflight` | `64` | Concurrent requests; 503 above |

### `identity`

A preset fills in provider-specific values; anything set explicitly wins.

| Preset | Provider | Parameters | Token checked | Code redeemed by | Roles from | Status |
|---|---|---|---|---|---|---|
| `entra` | Microsoft Entra ID | `tenantId`, `apiAppId`, `clientId`, optional `scope` | access token | the browser (public client) | the token's `roles` via `gateway.roleMap` | verified live |
| `google` | Google (Workspace and personal accounts) | `clientId`; `roleAssignments`, `domainRoles`, `hostedDomain`, `clientSecretFile` | ID token (`nonce`, `email_verified`, `hd`) | the gateway, with the client secret | `identity.roleAssignments` / `identity.domainRoles` | tested offline (fake Google) |
| `cognito` | Amazon Cognito | `region`, `userPoolId`, `clientId` | access token | the browser | `cognito:groups` via `gateway.roleMap` | untested |
| `dev` | the test provider | `issuer` | access token | the browser | `gateway.roleMap` | tests only |
| none | any OpenID Connect provider | the settings below | `loginToken` | the browser | `rolesClaim` via `gateway.roleMap` | |

| Setting | Default | Meaning |
|---|---|---|
| `preset` | none (generic) | `entra`, `google`, `cognito`, or `dev` (tests only). Preset parameters: `entra`: `tenantId`, `apiAppId`, `clientId` (and optional `scope`); `google`: `clientId`; `cognito`: `region`, `userPoolId`, `clientId` |
| `issuer` | from preset | OpenID Connect issuer, compared exactly with the token's `iss`; https only |
| `discoveryUrl` | `<issuer>/.well-known/openid-configuration` | Discovery document (authorization, token and JWKS endpoints); fetched at start, retried on demand |
| `jwksUrl` | `jwks_uri` from discovery | Provider signing keys |
| `audience` | from preset | Expected audience value |
| `audienceClaim` | `aud` | Claim holding the audience (`client_id` for access tokens that carry no `aud`) |
| `tokenUse` | none | Required value of the `token_use` claim, if set |
| `userIdClaim` | `["oid", "sub"]` | Claim(s) for the stable user id (first present wins); becomes the assertion's `sub` |
| `rolesClaim` | `roles` | Claim with the role or group names (array or single string) |
| `nameClaim` | `["name"]` | Display name claim(s) |
| `emailClaim` | `["preferred_username", "email"]` | Sign-in name / email claim(s) |
| `algorithms` | `["RS256"]` | Accepted signature algorithms (RS256/384/512, PS256/384, ES256/384); never `none` or HS* |
| `clockSkewSeconds` | `30` | Allowed skew on `exp`, `nbf`, `iat` |
| `clientId` | from preset | Client id the sign-in page uses at the provider (public client, no secret) |
| `scopes` | `openid profile` (presets set their own) | Scopes requested at sign-in; must include `openid` |
| `loginToken` | `access` | Which token the sign-in page posts to the gateway: `access` or `id` (the `id` token's `nonce` is checked by the page) |
| `prompt` | `select_account` (entra) | Optional `prompt` parameter of the authorization request |
| `roleAssignments` | none (`google` only, required unless `domainRoles`) | `{ "admin" \| "operator" \| "viewer": [email addresses] }`; case-insensitive match on the verified email; each address once |
| `domainRoles` | none (`google` only) | `{ "<domain>": "viewer" \| "operator" \| "admin" }`: role for every account of that Google Workspace domain (`hd` claim) |
| `hostedDomain` | none (`google` only) | Admit only accounts whose `hd` claim equals this domain |
| `clientSecretFile` | `client-secret` (`google` only) | File holding the OAuth client secret (relative to the config file; mode 0600 on Linux/macOS). `FLEET_GATEWAY_CLIENT_SECRET` wins. The secret itself is never a setting |

### `transport`

`type: "listen"`:

| Setting | Default | Meaning |
|---|---|---|
| `host` | `127.0.0.1` | Bind address. Anything not loopback needs `public: true` (or `--public`) |
| `port` | `8790` | TCP port |
| `public` | `false` | Allow a non-loopback `host` |
| `tls` | none | `{ "cert": "<file>", "key": "<file>" }`: serve HTTPS directly |

`type: "azure-relay"`:

| Setting | Default | Meaning |
|---|---|---|
| `namespace` | required | Relay host, `<name>.servicebus.windows.net` |
| `hybridConnection` | required | Hybrid connection name; also the published prefix `/<name>` |
| `tokenMode` | `azcli` | How the gateway gets its relay listener token: `azcli` (`az account get-access-token`, honours `AZURE_CONFIG_DIR`); `none` for tests against a fake relay |
| `tenant` | none | Tenant GUID passed to `az` as `--tenant` |
| `framing` | `fragments` | How streamed responses are framed on the rendezvous socket (`fragments` was verified live; `messages` is the alternative) |
| `urlOverride` | none | `ws(s)://` listener URL, for tests against a fake relay |

### Environment overrides

They win over the file; relative `FLEET_GATEWAY_KEY_DIR` resolves against the working directory.

| Variable | Setting |
|---|---|
| `FLEET_GATEWAY_CONFIG` | the config file (instead of `--config`) |
| `FLEET_GATEWAY_SUPERVISOR_URL` | `supervisor.url` |
| `FLEET_GATEWAY_KEY_DIR` | `gateway.keyDir` |
| `FLEET_GATEWAY_PUBLIC_ORIGIN` | `gateway.publicOrigin` |
| `FLEET_GATEWAY_ISSUER` | `gateway.issuer` |
| `FLEET_GATEWAY_COOKIE_SECURE` | `gateway.cookieSecure` (`true` / `false`) |
| `FLEET_GATEWAY_LISTEN_HOST`, `FLEET_GATEWAY_LISTEN_PORT` | `transport.host`, `transport.port` |
| `FLEET_GATEWAY_RELAY_TENANT`, `FLEET_GATEWAY_RELAY_URL_OVERRIDE` | `transport.tenant`, `transport.urlOverride` |

`FLEET_GATEWAY_CLIENT_SECRET` is not an override of a setting: it is the OAuth client secret of the `google`
preset (instead of the file `identity.clientSecretFile`). The gateway never logs or shows it.

## Routes the gateway answers itself

Everything under `<prefix>/_gateway/` is handled by the gateway and never forwarded.

| Route | Auth | Purpose |
|---|---|---|
| `GET <prefix>/_gateway/login[?return=<path>]` | none | Sign-in page (`web/login.html`, `web/login.js`, `web/login-lib.js`) |
| `GET <prefix>/_gateway/login/config.json` | none | Provider endpoints, client id, scopes, redirect URI, which token to post |
| `POST <prefix>/_gateway/session` | `Authorization: Bearer <provider token>` | Verifies the token, maps roles, sets the session cookie (403 `no_access` with no mapped role) |
| `POST <prefix>/_gateway/exchange` | same origin, JSON `{code, codeVerifier, nonce}` | `google` only (404 otherwise): redeems the code at the provider with the client secret, verifies the ID token, assigns roles, sets the session cookie |
| `POST <prefix>/_gateway/logout` | same origin | Clears the cookie |
| `GET <prefix>/_gateway/healthz` | none | `{"ok":true}` |

Every other path is forwarded to the supervisor after authentication, except the supervisor's local-only
routes (`/api/dolt-push-mutex`, `/api/child-id-allocator` and everything under them), which get `403`.
`OPTIONS` is answered with `204` and no CORS grant.

## Tests

`npm test --workspace=@apralabs/apra-fleet-gateway` (also part of the root `npm test`). Everything runs
offline on loopback with free ports, temporary folders and keys and certificates generated at run time: a
fake Azure Relay service, a fake supervisor that verifies every assertion against the gateway's
`jwks.json`, a development OpenID Connect provider, a fake Google and a fake Entra (`test/helpers/fake-oidc.mjs`)
driven by the real sign-in page script (`test/helpers/login-browser.mjs`), and the Azure deploy kit in dry run
against a fake `az` (`test/docs-google-walkthrough.test.mjs` follows the Google section of setup-azure.md
literally).
`test/supervisor-integration.test.mjs` runs the real supervisor server from `packages/apra-fleet-se` in
`trusted-front` mode and is skipped, with the reason, when that supervisor has no trusted-front support;
`FLEET_GATEWAY_SUPERVISOR_PKG=<path to packages/apra-fleet-se>` points it at another checkout.

## Not implemented (follow-ups)

- Google groups as a role source (Workspace Directory API); today Google roles are by address and domain.

- Relayed WebSocket sockets (the prototype's notification socket and streamed-GET socket): the azure-relay
  transport refuses every sender socket with 404, because a socket would reach the supervisor without a
  per-request assertion. Live updates over the relay use polling.
- Rate limiting of sign-in and of anonymous traffic.
- Key rotation tooling (rotation by hand is described in docs/security.md).
- A token provider for a service principal with a certificate (the relay listener token comes from `az`).
- One gateway serving several supervisors on one hybrid connection (by path), to cut the per-listener cost
  when many supervisors share a machine.
