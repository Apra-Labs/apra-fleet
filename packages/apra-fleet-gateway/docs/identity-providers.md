# Signing users in to the fleet supervisor: identity provider setups

This page explains how fleet-gateway signs users in, what it needs from an OpenID Connect provider, and how
to set it up with:

- **Microsoft Entra ID**: supported, with a preset (`identity.preset: "entra"`) and a scripted Azure deployment:
  follow [setup-azure.md](setup-azure.md).
- **Amazon Cognito**: a preset exists (`identity.preset: "cognito"`) and is covered by unit tests with
  Cognito-shaped tokens, but it is **untested against a real user pool**.
- **Any other OpenID Connect provider**: the generic settings, no preset.

All ids, hosts and names below are placeholders (`<tenant-id>`, `<user-pool-id>`, `example.com`). Replace them
with your own values.

## A. How sign-in works

```
 browser                                   fleet-gateway                                supervisor (loopback)
 1. GET <prefix>/ ---------------------->  no session: 302 <prefix>/_gateway/login?return=<prefix>/
 2. sign-in page reads config.json <-----  provider endpoints, client id, scopes, redirect URI
 3. --> provider /authorize (code + PKCE S256, state, nonce)
 4. <-- back to <prefix>/_gateway/login?code=...&state=...
 5. page checks state, POSTs the code to the provider token endpoint (public client, from the browser)
 6. POST <prefix>/_gateway/session ----->  verify the token (issuer, audience, signature, expiry),
    Authorization: Bearer <token>          map roles, Set-Cookie fleet_gateway_session (HttpOnly)
 7. GET <prefix>/ (cookie) ------------->  sign an assertion for THIS request ----------> X-Fleet-Identity
```

The sign-in page is plain JavaScript served by the gateway (`web/login.html`, `web/login.js`,
`web/login-lib.js`): no library, no build step. The gateway reads the provider's discovery document itself
(at start, and again on demand if that failed) and gives the page the `authorization_endpoint` and
`token_endpoint`. The provider token is posted to the gateway once; the gateway keeps only its own session
(at most 8 hours, never longer than the provider token), and from then on every request is forwarded with a
fresh assertion signed by the gateway's own key. The supervisor never talks to the provider.

### What the gateway needs from any provider

| Need | Setting | Notes |
|---|---|---|
| An OpenID Connect issuer with a discovery document | `identity.issuer` (`identity.discoveryUrl` if not at the standard place) | `iss` must match exactly; https only |
| The issuer's signing keys | `identity.jwksUrl` (default: `jwks_uri` from discovery) | Fetched by the gateway; `RS256` by default (`identity.algorithms`) |
| An audience | `identity.audience`, `identity.audienceClaim` (default `aud`) | The token must be meant for you |
| A stable user id | `identity.userIdClaim` (default `oid`, else `sub`) | Becomes the assertion's `sub` and the audit identity in the supervisor |
| Group or role names | `identity.rolesClaim` (default `roles`) | Mapped with `gateway.roleMap` |
| A public client for the browser | `identity.clientId`, `identity.scopes` | Authorization code with PKCE, no client secret; the token endpoint must accept a cross-origin POST from the gateway's origin (SPA-type clients do) |
| The redirect URI registered | `<publicOrigin><prefix>/_gateway/login` | `fleet-gateway check` prints it |

### Role mapping

`gateway.roleMap` maps the provider's role or group names to the fleet roles `viewer`, `operator` and
`admin`. Default:

```json
{"fleet.admin":"admin","fleet.operator":"operator","fleet.viewer":"viewer"}
```

- Names not in the map are dropped. A user with no mapped role is refused at the gateway ("No access" page,
  or `403 {"error":"no_access"}`); no session is created and the supervisor is not contacted.
- Fleet roles are cumulative in the supervisor (`admin` includes `operator`, which includes `viewer`).
- A value other than `viewer`, `operator` or `admin`, or an empty map, stops the gateway at start.
- Roles are copied into the session at sign-in, so a change takes effect at the user's next sign-in.

## B. Microsoft Entra ID

The preset `entra` expands to:

| Setting | Value |
|---|---|
| `issuer` | `https://login.microsoftonline.com/<tenantId>/v2.0` |
| `audience` / `audienceClaim` | `<apiAppId>` / `aud` (v2 access tokens carry the API app's client id) |
| `userIdClaim` | `oid` (directory object id) |
| `rolesClaim` | `roles` (assigned app roles) |
| `nameClaim` / `emailClaim` | `name` / `preferred_username`, then `email` |
| `clientId` | `<clientId>` (the sign-in app, not the API app) |
| `scopes` | `openid profile api://<apiAppId>/access_as_user` |
| `loginToken` | `access` |
| `prompt` | `select_account` |

```json
"identity": { "preset": "entra", "tenantId": "<tenant-id>", "apiAppId": "<api-app-id>", "clientId": "<sign-in-app-id>" }
```

### B1. App registrations [AUTOMATED: deploy/azure/02-entra.sh]

Two single-tenant app registrations (`signInAudience` `AzureADMyOrg`):

**API app** (the resource whose tokens the gateway accepts):

- Application ID URI: `api://<api-app-id>`.
- `api.requestedAccessTokenVersion`: `2`, so `aud` is `<api-app-id>` and `iss` is the v2 issuer above.
- One delegated scope `access_as_user` (type User).
- Three app roles, `allowedMemberTypes: ["User"]`: `fleet.viewer`, `fleet.operator`, `fleet.admin`. Assigned
  roles appear in the access token's `roles` claim, which the default role map understands.
- A service principal (enterprise application).

**Sign-in app** (the public client the sign-in page uses):

- Platform **Single-page application**, redirect URI exactly `<publicOrigin><prefix>/_gateway/login`. With the
  Azure Relay transport: `https://<relay-namespace>.servicebus.windows.net/<hybrid-connection>/_gateway/login`.
  A mismatch gives AADSTS50011. The SPA platform is what allows the browser to redeem the code at the token
  endpoint cross-origin.
- API permission: the API app's `access_as_user` scope, and pre-authorised on the API app so users get no
  consent prompt for it.
- A service principal.

The script is idempotent (apps found by display name, existing ids kept, redirect URIs merged, nothing
deleted) and writes only ids to `.state.env` in the gateway home (`~/.apra-fleet/gateway-home`). For a LAN
deployment without the relay, register the same two apps by hand and use your own redirect URI (see
[F. On a LAN or behind your own reverse proxy](#f-on-a-lan-or-behind-your-own-reverse-proxy)).

### B2. Assign users to roles

- **[AUTOMATED]** `deploy/azure/02-entra.sh --apply --assign-role fleet.operator --user <user-principal-name>`
  (repeatable; see [setup-azure.md](setup-azure.md), step 5).
- **[MANUAL]** Microsoft Entra admin center > Enterprise applications > `<API app>` > Users and groups > Add
  user/group > pick the user and the role. Optionally set "Assignment required" so only assigned users can get
  a token at all.

### B3. Gateway config [AUTOMATED: deploy/azure/03-gateway-config.sh]

Writes the config file to `~/.apra-fleet/gateway-home/supervisors/<hyco>/gateway.json`
(`examples/entra-azure-relay.json` is the same shape) and prints the commands to start the supervisor and the
gateway. `fleet-gateway check --config <file>` fetches the discovery document and
prints the redirect URI to register.

## C. Amazon Cognito (untested against a real user pool)

Nothing in this section has been run against a real user pool. The preset follows Cognito's documented token
shapes and is exercised only by unit tests with tokens of that shape (`test/units.test.mjs`).

### C1. What Cognito provides and how the preset uses it

| Gateway need | Cognito value | Preset setting |
|---|---|---|
| Issuer | `https://cognito-idp.<region>.amazonaws.com/<user-pool-id>` | `issuer` |
| Discovery, JWKS | `<issuer>/.well-known/openid-configuration`, `<issuer>/.well-known/jwks.json` | defaults |
| Audience | access token: **no `aud`**; the app client id is in `client_id` | `audienceClaim: "client_id"`, `audience: <app-client-id>` |
| Token type | `token_use` is `access` or `id` | `tokenUse: "access"` |
| User id | `sub` | `userIdClaim: ["sub"]` |
| Groups | `cognito:groups` | `rolesClaim: "cognito:groups"` |
| Email / name | access token: `username` only; ID token: `email`, `name` | `emailClaim: ["email", "username"]`, `nameClaim: ["name", "username"]` |
| Browser sign-in | hosted UI / managed login, authorization code with PKCE | `scopes: "openid email profile"`, `loginToken: "access"` |

```json
"identity": { "preset": "cognito", "region": "<region>", "userPoolId": "<user-pool-id>", "clientId": "<app-client-id>" }
```

To use the **ID token** instead (it carries `email`): add `"loginToken": "id", "tokenUse": "id",
"audienceClaim": "aud"` (the ID token's `aud` is the app client id). The sign-in page then checks the ID
token's `nonce`.

### C2. User pool, domain and app client (AWS side)

1. **User pool** (sign-in with email is typical).
2. **Domain** for the hosted sign-in pages, for example `https://<domain-prefix>.auth.<region>.amazoncognito.com`;
   the discovery document points its authorization and token endpoints there.
3. **App client**: public, **no client secret**; OAuth flow **authorization code grant**; scopes `openid email
   profile`; callback URL exactly `<publicOrigin><prefix>/_gateway/login`.
4. **Groups** `fleet-viewer`, `fleet-operator`, `fleet-admin`, and each user in one of them.
5. Role map: `{"fleet-admin":"admin","fleet-operator":"operator","fleet-viewer":"viewer"}` (see
   `examples/cognito-listen.json`).

AWS CLI sketch (untested; placeholders only; add `--region <region>`):

```bash
aws cognito-idp create-user-pool --pool-name fleet-supervisor-users --username-attributes email --auto-verified-attributes email
aws cognito-idp create-user-pool-domain --user-pool-id <user-pool-id> --domain <domain-prefix>
aws cognito-idp create-user-pool-client --user-pool-id <user-pool-id> --client-name fleet-gateway \
  --no-generate-secret --allowed-o-auth-flows-user-pool-client --allowed-o-auth-flows code \
  --allowed-o-auth-scopes openid email profile --supported-identity-providers COGNITO \
  --callback-urls "https://<gateway-host>/_gateway/login"
for g in fleet-viewer fleet-operator fleet-admin; do aws cognito-idp create-group --user-pool-id <user-pool-id> --group-name "$g"; done
aws cognito-idp admin-add-user-to-group --user-pool-id <user-pool-id> --username user@example.com --group-name fleet-operator
```

### C3. To verify when testing against a real pool

- That the pool's token endpoint accepts the browser's cross-origin POST from the gateway origin (CORS).
- That group membership appears in the access token's `cognito:groups`.
- Token lifetime: the gateway session ends with the provider token (Cognito defaults to one hour), so users
  sign in again after about an hour unless the app client's token validity is raised.

## D. Any other OpenID Connect provider

Use the generic settings (see `examples/generic-oidc-listen.json` and the configuration reference in the
README): `issuer`, `audience`, and the claim names your provider uses for the user id, the groups or roles,
the name and the email; a public client id with the redirect URI registered; `scopes` including `openid` and
whatever makes the provider put groups in the token you post (`loginToken`). Run `fleet-gateway check` to see
the discovery result.

## E. Transport is separate from identity

How a browser reaches the gateway (`listen` or `azure-relay`, see transports.md) and who the user is are
independent choices: any provider works over any transport. The relay's own authentication (the gateway's
listener token from `az`) is unrelated to how users sign in.

## F. On a LAN or behind your own reverse proxy

Without Azure Relay, the gateway listens on an address itself (`listen` transport; see
[transports.md](transports.md)). With apra-fleet installed, the gateway is `~/.apra-fleet/gateway`;
`apra-fleet gateway <command>` is the same as `node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs <command>`.

1. Register the gateway with your provider (sections B to D): a public client for the sign-in page with
   redirect URI `<public origin><prefix>/_gateway/login`, and an API (audience) whose tokens carry the user's
   roles or groups.
2. Write a config file from one in [examples/](../examples/): `entra-lan.json` (Entra ID, loopback listener
   behind a TLS-terminating reverse proxy) or `generic-oidc-listen.json`. Keep it, and the `keys` folder the
   gateway creates next to it, outside the install directory (for example in `~/.apra-fleet/gateway-home`).
3. `apra-fleet gateway keys --config gateway.json` creates the signing key and prints the matching
   supervisor command line.
4. Start the supervisor in `trusted-front` mode with that command line.
5. `apra-fleet gateway check --config gateway.json` (every line `[ OK ]`, including the supervisor's auth
   mode), then `apra-fleet gateway run --config gateway.json`.
6. Open the public origin: the sign-in page, then the dashboard ("Signed in as <you> (<role>)").

The listener binds `127.0.0.1` by default. To accept connections from the network directly, set
`transport.host` (for example `0.0.0.0`) and `transport.public: true` (or pass `--public`), set
`gateway.publicOrigin`, and either configure `transport.tls` or terminate TLS in front: the session cookie is
`Secure` and provider tokens travel in requests, so plain http on a network is refused unless
`gateway.cookieSecure` is false (tests only).
