# fleet-gateway

An identity-aware gateway in front of the fleet supervisor. It signs people in with an OpenID Connect
provider, keeps a first-party session cookie, and vouches for every request it forwards to the supervisor
(on loopback) with a short-lived signed assertion. It is reachable either directly on a network address
(`listen` transport) or through a reverse tunnel when the machine is behind a firewall (`azure-relay`
transport).

It is the "front" of the supervisor's authentication design: see
`packages/apra-fleet-se/docs/supervisor-auth.md` (supervisor mode `trusted-front`). The supervisor never
talks to the identity provider; it only checks the gateway's signature with the gateway's public key file.

```
 browser --HTTPS--> [ transport ] --> fleet-gateway ------------------------> supervisor 127.0.0.1:8787
   |                 listen, or       1. Bearer token or session cookie        FLEET_SUPERVISOR_AUTH=trusted-front
   |                 Azure Relay      2. provider roles -> viewer/operator/admin    verifies X-Fleet-Identity
   |                                  3. CSRF, local-only routes, header strip      with the gateway's jwks.json
   |                                  4. X-Fleet-Identity: ES256, 60 s, per request
   v
 OpenID Connect provider (authorization code + PKCE, from the sign-in page)
```

- [docs/identity-providers.md](docs/identity-providers.md): what the gateway needs from a provider;
  Microsoft Entra ID step by step; Amazon Cognito (untested); any other OpenID Connect provider.
- [docs/transports.md](docs/transports.md): `listen` versus `azure-relay`; why server-sent events are refused
  over the relay; a possible future transport.
- [docs/security.md](docs/security.md): what is reachable anonymously, keys, cookies, CSRF, threat notes.
- [deploy/azure/README.md](deploy/azure/README.md): scripted Azure Relay + Entra ID deployment (dry run by
  default).
- [docs/trial-deployment-runbook.md](docs/trial-deployment-runbook.md): a first end-to-end trial in a
  subscription you choose, step by step, with who does what.

## Quick start: on a LAN or behind your own reverse proxy

1. Register the gateway with your provider (see docs/identity-providers.md): a public client for the
   sign-in page with redirect URI `<public origin><prefix>/_gateway/login`, and an API (audience) whose
   tokens carry the user's groups or roles.
2. Write a config file, starting from one in [examples/](examples/): for example `entra-lan.json` (Entra ID,
   loopback listener behind a TLS-terminating reverse proxy) or `generic-oidc-listen.json`.
3. Create the gateway key and read the matching supervisor command line:

   ```bash
   node packages/apra-fleet-gateway/bin/fleet-gateway.mjs keys --config gateway.json
   ```

4. Start the supervisor in `trusted-front` mode with the command that printed (it names the gateway's
   `jwks.json` and issuer). `keys` prints the supervisor from the same apra-fleet checkout when that
   supervisor has trusted-front mode; otherwise the installed one, which must be a build that includes it
   (its `src/supervisor/auth.mjs` exists). For example:

   ```bash
   FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS=/path/keys/jwks.json \
   FLEET_SUPERVISOR_FRONT_ISSUER=fleet-gateway node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs --beads-dir <project>
   ```

5. Check and start the gateway:

   ```bash
   node packages/apra-fleet-gateway/bin/fleet-gateway.mjs check --config gateway.json
   node packages/apra-fleet-gateway/bin/fleet-gateway.mjs run --config gateway.json
   ```

6. Open the public origin in a browser. You are sent to the sign-in page, then to the dashboard, which says
   "Signed in as <you> (<role>)".

The listener binds `127.0.0.1` by default. To accept connections from the network directly, set
`transport.host` (for example `0.0.0.0`) and `transport.public: true` (or pass `--public`), set
`gateway.publicOrigin`, and either configure `transport.tls` or terminate TLS in front: the session cookie is
`Secure` and provider tokens travel in requests, so plain http on a network is refused unless
`gateway.cookieSecure` is false (tests only).

## Quick start: from the internet through Azure Relay

For a machine behind a firewall: the gateway dials out to an Azure Relay hybrid connection and browsers use
`https://<namespace>.servicebus.windows.net/<hybrid connection>/`. No inbound port is opened. The deploy kit
in [deploy/azure/](deploy/azure/README.md) creates the relay and the Entra ID app registrations and writes the
gateway config file (every script is a dry run unless you pass `--apply`):

```bash
cd packages/apra-fleet-gateway
cp deploy/azure/config.example.env deploy/azure/config.env    # edit: tenant, subscription, region, prefix
deploy/azure/00-prereqs.sh            # checks; then sign in to the isolated az profile it prints
deploy/azure/01-infra.sh --apply      # relay namespace + hybrid connection + Azure Relay Listener role
deploy/azure/02-entra.sh --apply --assign-role fleet.admin --user <you@your-domain>
deploy/azure/03-gateway-config.sh --apply   # writes deploy/azure/gateway.json, prints the start commands
deploy/azure/04-verify.sh --apply     # after starting the supervisor and the gateway
```

The relay buffers HTTP responses, so over this transport the gateway answers server-sent-event requests
with `204` and the supervisor pages fall back to polling (see docs/transports.md).

## Command line

```
fleet-gateway run   --config <file.json> [--public]   start the gateway
fleet-gateway keys  --config <file.json>              create the key if needed; print jwks.json and the supervisor command
fleet-gateway check --config <file.json>              validate config, GET <supervisor>/api/health, fetch provider discovery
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

| Setting | Default | Meaning |
|---|---|---|
| `preset` | none (generic) | `entra`, `cognito`, or `dev` (tests only). Preset parameters: `entra`: `tenantId`, `apiAppId`, `clientId` (and optional `scope`); `cognito`: `region`, `userPoolId`, `clientId` |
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

## Routes the gateway answers itself

Everything under `<prefix>/_gateway/` is handled by the gateway and never forwarded.

| Route | Auth | Purpose |
|---|---|---|
| `GET <prefix>/_gateway/login[?return=<path>]` | none | Sign-in page (`web/login.html`, `web/login.js`, `web/login-lib.js`) |
| `GET <prefix>/_gateway/login/config.json` | none | Provider endpoints, client id, scopes, redirect URI, which token to post |
| `POST <prefix>/_gateway/session` | `Authorization: Bearer <provider token>` | Verifies the token, maps roles, sets the session cookie (403 `no_access` with no mapped role) |
| `POST <prefix>/_gateway/logout` | same origin | Clears the cookie |
| `GET <prefix>/_gateway/healthz` | none | `{"ok":true}` |

Every other path is forwarded to the supervisor after authentication, except the supervisor's local-only
routes (`/api/dolt-push-mutex`, `/api/child-id-allocator` and everything under them), which get `403`.
`OPTIONS` is answered with `204` and no CORS grant.

## Tests

`npm test --workspace=@apralabs/apra-fleet-gateway` (also part of the root `npm test`). Everything runs
offline on loopback with free ports, temporary folders and keys and certificates generated at run time: a
fake Azure Relay service, a fake supervisor that verifies every assertion against the gateway's
`jwks.json`, a development OpenID Connect provider, and the Azure deploy kit in dry run against a fake `az`.
`test/supervisor-integration.test.mjs` runs the real supervisor server from `packages/apra-fleet-se` in
`trusted-front` mode and is skipped, with the reason, when that supervisor has no trusted-front support;
`FLEET_GATEWAY_SUPERVISOR_PKG=<path to packages/apra-fleet-se>` points it at another checkout.

## Not implemented (follow-ups)

- Relayed WebSocket sockets (the prototype's notification socket and streamed-GET socket): the azure-relay
  transport refuses every sender socket with 404, because a socket would reach the supervisor without a
  per-request assertion. Live updates over the relay use polling.
- Rate limiting of sign-in and of anonymous traffic.
- Key rotation tooling (rotation by hand is described in docs/security.md).
- A token provider for a service principal with a certificate (the relay listener token comes from `az`).
