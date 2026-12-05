# fleet-gateway security notes

The gateway is the only network path to a supervisor running in `trusted-front` mode. The supervisor trusts
two things: an unsigned request from its own machine (the local operator, full control) and a request
carrying an assertion signed with the gateway's key. Everything below follows from that.

## What is reachable without signing in

Exactly these, all under `<prefix>/_gateway/`:

| Route | What it reveals |
|---|---|
| `GET login`, `GET login/`, `GET login/login.js`, `GET login/login-lib.js` | The sign-in page and its scripts (static, the same for everyone) |
| `GET login/config.json` | The provider's authorization and token endpoints, the public client id, scopes, redirect URI, the prefix. All of it is public by nature (it is in every sign-in URL). With the Google preset: no token endpoint, and never the client secret |
| `GET healthz` | `{"ok":true}` |
| `POST session` | Needs a valid provider token; answers 401 / 403 / 200 |
| `POST exchange` | Google preset only (404 otherwise): same-origin JSON `{code, codeVerifier, nonce}`; the gateway redeems the code at the provider and answers 400 / 401 / 403 / 415 / 503 / 200 with short error codes only |
| `POST logout` | Same-origin requests only; clears the cookie |
| `OPTIONS` anything | `204`, no CORS grant, never forwarded |

The sign-in page is served from an exact list of file names (no directory access, no decoding, no traversal),
with `Content-Security-Policy` (`script-src 'self'`, `connect-src` limited to the gateway and the provider's
token endpoint, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
`nosniff` and `no-store`.

Everything else requires a session cookie or a valid `Authorization: Bearer <provider token>`; otherwise a
page load is redirected (`302`) to the sign-in page and any other request gets `401`. The supervisor is not
contacted for a refused request.

## Order of checks for a forwarded request

1. In-flight cap (`503`).
2. Local-only supervisor routes (`/api/dolt-push-mutex`, `/api/child-id-allocator` and everything under
   them) are refused with `403` before anything else, after percent-decoding (repeatedly), lower-casing,
   turning `\` into `/` and collapsing repeated slashes. An undecodable path is refused.
3. Authentication. A present `Authorization` header is authoritative: if it is not a valid Bearer provider
   token the request is `401`, even with a valid cookie. Otherwise the session cookie.
4. Role mapping: no mapped fleet role -> `403` ("No access" page for navigations).
5. CSRF: a cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` needs `Origin` equal to `gateway.publicOrigin`,
   or no `Origin` and `Sec-Fetch-Site: same-origin`; otherwise `403`. Bearer requests are exempt (a browser
   never attaches them by itself). The cookie is also `SameSite=Lax`.
6. Server-sent events: `204` when the transport buffers responses (`sse: refuse204`).
7. Body cap (`413`).
8. A fresh ES256 assertion is signed for this request. If signing fails the answer is `503` and the request
   is **not** forwarded: an unsigned request from the gateway would be the supervisor's local operator.
9. Headers sent to the supervisor: everything the browser sent except hop-by-hop headers, `Host`,
   `Authorization`, `Proxy-Authorization`, `Origin`, `Forwarded`, `Sec-Fetch-*`, every `X-Fleet-*` (including
   a forged `X-Fleet-Identity`), every `X-Forwarded-*` (including `X-Forwarded-Prefix`), `X-Relay-*`,
   `X-Gateway-*`, and the gateway's own session cookie (other cookies pass). Then the gateway adds `Host`
   (the supervisor's loopback address), `X-Fleet-Identity`, and `X-Forwarded-Prefix` when a prefix is
   published. A mutating request with an empty or untyped JSON body gets `Content-Type: application/json`.

On the way back: `Access-Control-*` headers are dropped, a root-relative `Location` is put under the prefix,
and a `Set-Cookie` for the gateway's cookie from upstream is removed.

## The assertion

`X-Fleet-Identity`: compact JWS, header `{"alg":"ES256","kid":"<RFC 7638 thumbprint>","typ":"JWT"}`, claims
`iss` (`gateway.issuer`), `aud` (`gateway.audience`), `sub` (the provider's stable user id), `roles` (mapped
fleet roles only), `iat`, `exp = iat + 60`, `jti` (random), and `name` / `email` when known. It never contains
the provider token. An assertion is a bearer token for its 60 s: it only ever travels on loopback.

## Keys

- `keyDir/gateway-private.pem`: the EC P-256 private key, created on first start (`fleet-gateway keys` or
  `run`) with mode `0600` where the file system supports POSIX modes. On Windows the file inherits the
  folder's ACL: keep `keyDir` in a folder only the gateway's account can read (for example under that user's
  profile) and check with `icacls`. Whoever holds this key can act as any user with any role towards the
  supervisor. Never copy it to another machine, commit it, or paste it anywhere; the gateway never logs it.
- `keyDir/jwks.json`: the public key only. Give its path to the supervisor (`FLEET_SUPERVISOR_FRONT_JWKS`).
- The same key signs browser sessions (audience `fleet-gateway-session`, so a session is never accepted as an
  assertion or the other way round).
- **Rotation** (by hand): stop the gateway, move the old `gateway-private.pem` away, start the gateway (a new
  key and a new `jwks.json` are written). The supervisor re-reads `jwks.json` on change, so no supervisor
  restart is needed; existing sessions end (users sign in again). To rotate without a gap, add the new public
  key to the file the supervisor reads before switching, as described in the supervisor's guide.
- Deleting `keyDir` invalidates every session and every assertion.

## Session cookie

`fleet_gateway_session=<JWT>; Path=<prefix>/; HttpOnly; SameSite=Lax; Secure; Max-Age=<seconds>`. The JWT is
signed by the gateway key and holds the user id, name, email and mapped roles; it never holds the provider
token. It lasts until the provider token's expiry and at most 8 hours. `Secure` can be turned off only with
`gateway.cookieSecure: false` (tests over plain http). A `__Host-` name cannot be used because the cookie is
scoped to the prefix path.

## Provider tokens

Verified on every use: signature with a key from the provider's JWKS (algorithm from an allow list, never
`none` or HMAC; a `crit` header is refused), exact issuer, audience (in the configured claim), `token_use`
when configured, `exp`/`nbf`/`iat` with a 30 s skew, and a non-empty user id. Unknown key ids trigger at most
one JWKS refetch per 30 s. The gateway does not keep provider tokens and never logs them.

## Google sign-in: the client secret and the server-side exchange

Google's token endpoint wants the client secret of a "Web application" OAuth client, so with the `google`
preset the gateway, not the browser, redeems the authorization code (backend-for-frontend):

1. The sign-in page creates the PKCE verifier (S256), `state` and `nonce`, keeps them in
   `sessionStorage` and sends the browser to Google, exactly as for Entra.
2. On return it checks `state` (a response it did not start is refused before anything is posted) and
   POSTs `{code, codeVerifier, nonce}` as JSON to `<prefix>/_gateway/exchange`.
3. The gateway accepts only a same-origin request (`Origin` equal to `gateway.publicOrigin`, or
   `Sec-Fetch-Site: same-origin`) with `Content-Type: application/json`, a body of at most 8 KiB and
   bounded values (the verifier must be an RFC 7636 verifier). A cross-site form cannot post here.
4. It POSTs `grant_type=authorization_code`, the code, the redirect URI **it computes itself**
   (`<publicOrigin><prefix>/_gateway/login`), the client id, the client secret and the verifier to the
   `token_endpoint` of the discovery document of the configured issuer (`https://accounts.google.com`;
   the preset fixes the issuer, discovery and JWKS URLs, audience, claims and algorithms, and refuses a
   config file that sets them).
   That URL must be https without credentials; nothing in the request chooses where the gateway connects,
   and redirects are not followed. Google checks the verifier against the challenge (code injection
   fails) and spends the code (replay fails).
5. The returned ID token is verified like any provider token (signature from the JWKS, `iss`
   `https://accounts.google.com` or `accounts.google.com`, `aud` = the client id, `exp`/`nbf`/`iat`),
   plus: `nonce` equal to the one the page sent, `email_verified` `true`, and `hd` equal to
   `identity.hostedDomain` when set. Roles come from `identity.roleAssignments` / `identity.domainRoles`
   (verified email address, case-insensitive; verified `hd`). Only then is the session cookie set.
   Google's access token is discarded; the page never receives any token.

**Where the secret lives.** `FLEET_GATEWAY_CLIENT_SECRET` if set, else the file `identity.clientSecretFile`
(default `client-secret` next to the config file). It is never a config setting: `gateway.json` holds only
the file name. The gateway refuses to start without it, naming the file; on Linux and macOS it refuses a file
other accounts can read (mode `0600` expected, as ssh does for keys); on Windows the folder's ACL applies
(keep the gateway home in your own profile). The gateway reads it at start, once to check it and once for
the exchange function, which then holds it; when it comes from `FLEET_GATEWAY_CLIENT_SECRET` it also stays
in the gateway's own environment, but is removed from the environment of the `az` helper the relay
transport runs for its tokens. It is never logged (the start log says only where it came from), never in `config.json`, the sign-in page,
cookies, sessions, assertions or error bodies (tests check all of these), and any provider error text the
gateway logs is scrubbed of it. The deploy kit never reads or writes it, and the fleet-gateway-setup skill
tells the agent never to handle it: the operator types it into the file.

**Errors.** The browser gets short codes only (`exchange_failed` with `invalid_grant`, `invalid_client`,
`invalid_id_token`, ..., or 403 `email_not_verified`, `hosted_domain_mismatch`, `no_access`); the
provider's own description goes to the gateway log, scrubbed.

**Bearer tokens.** A Google ID token for this client is also accepted as `Authorization: Bearer` on
forwarded requests (as an Entra access token is), with the same `email_verified`, `hd` and role checks.
`<prefix>/_gateway/session` is not available with the `google` preset (404): a session cookie is only set
by the code exchange, for an ID token bound to the sign-in's nonce.

## The relay accepts anonymous senders

With the `azure-relay` transport the hybrid connection has client authorization off: anyone who knows the URL
can send requests, and the relay forwards them to the gateway. Nothing reaches the supervisor without passing
the checks above, but anonymous traffic can use listener capacity and relay quota (cost). The gateway caps
concurrency and body size. Rate limiting is not implemented.

The gateway's relay listener token comes from the operator's `az` login in an isolated profile
(`AZURE_CONFIG_DIR`). Whoever can read that profile folder can act as that user in Azure. For production sign that profile in as a
dedicated user that holds only *Azure Relay Listener* on the one hybrid connection (setup-azure.md, "Run the
gateway as a less privileged user"); a service principal can hold the role but the gateway cannot use one yet.

All supervisors published through one relay namespace share one origin
(`https://<namespace>.servicebus.windows.net`): the same-origin check and the path-scoped session cookie do not
isolate one supervisor's pages from another's. Roles belong to the deployment, so this grants no extra role; use
separate deployments (another name prefix) where supervisors must be isolated from each other.

## A supervisor that would not enforce roles

A supervisor in its default `none` mode treats every request as the local operator and ignores the identity
assertion. The gateway therefore reads the supervisor's mode (unsigned `GET /api/whoami` over loopback, cached
for 5 seconds) before forwarding, and refuses (503 `supervisor_not_trusted_front`, logged as a WARNING) unless
the mode is `trusted-front`. `fleet-gateway check` reports the same.

## Trust boundaries you inherit from the supervisor

- Every process on the supervisor's machine is the local operator. Run the gateway and the supervisor on a
  machine whose users you trust.
- Whoever can write the supervisor's settings or the `jwks.json` it reads can add a key; keep them writable
  only by the accounts that run the gateway and the supervisor.

## Logging

The gateway logs: the key id and the `jwks.json` path at start, the supervisor command line, sign-ins
(`sub` and roles) and refused sign-ins (`sub`), provider discovery and key-fetch problems, relay connection
state. It never logs the private key, provider tokens, session cookies, assertions or the OAuth client secret
(tests check this).
