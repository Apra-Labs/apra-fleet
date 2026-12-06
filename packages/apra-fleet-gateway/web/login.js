// Sign-in page of the fleet gateway, served at <prefix>/_gateway/login (same origin as the
// supervisor pages, so the session cookie is first-party).
//
// Flow (OpenID Connect authorization code with PKCE, public client, no library, no build step):
//   1. read ./config.json (provider endpoints, client id, scopes, redirect URI, which token to use);
//   2. generate a PKCE verifier, state and nonce, keep them in sessionStorage, redirect to the
//      provider's authorization endpoint;
//   3. on return, check `state`, redeem the code at the token endpoint from the browser;
//   4. POST the token once to <prefix>/_gateway/session: the gateway verifies it, sets an HttpOnly
//      session cookie and does not keep the token;
//   5. go to the validated return path.
// Dev mode (tests only): pick a user of the development identity provider instead of steps 2-3.
import {
  safeReturn, sameOriginUrl, randomString, pkceChallenge, buildAuthorizeUrl, tokenRequestBody, parseCallback, pickToken,
} from './login-lib.js';

const PENDING_KEY = 'fleet-gateway-sign-in';
const statusEl = document.getElementById('status');
const actionsEl = document.getElementById('actions');

function show(text, { error = false } = {}) {
  statusEl.textContent = text;
  statusEl.className = error ? 'error' : '';
}

function button(label, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', onClick);
  actionsEl.appendChild(b);
  return b;
}

const setButtons = (enabled) => actionsEl.querySelectorAll('button').forEach((b) => { b.disabled = !enabled; });
const clearButtons = () => { actionsEl.textContent = ''; };

async function loadConfig() {
  const r = await fetch('config.json', { cache: 'no-store', credentials: 'same-origin' });
  if (r.status === 503) throw new Error('the identity provider cannot be reached from the gateway right now; try again in a minute');
  if (!r.ok) throw new Error(`config.json: HTTP ${r.status}`);
  return r.json();
}

// Exchange the provider token for the gateway's session cookie, then leave the page.
async function startSession(cfg, token, ret) {
  show('Signing in...');
  const r = await fetch(cfg.sessionPath, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    credentials: 'same-origin',
  });
  if (r.ok) {
    window.location.replace(sameOriginUrl(safeReturn(ret, cfg.prefix), window.location.origin));
    return true;
  }
  let body = {};
  try { body = await r.json(); } catch { /* not JSON */ }
  if (r.status === 403) {
    const who = body.user?.email || body.user?.name || 'This account';
    show(`${who} has no access to the fleet supervisor. Ask an administrator to assign you a fleet role (viewer, operator or admin).`, { error: true });
  } else {
    show(`Sign-in failed (HTTP ${r.status}${body.error ? `: ${body.error}` : ''}).`, { error: true });
  }
  return false;
}

async function redirectToProvider(cfg, ret) {
  const verifier = randomString(32);
  const state = randomString(16);
  const nonce = randomString(16);
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ verifier, state, nonce, ret }));
  show('Redirecting to sign in...');
  window.location.assign(buildAuthorizeUrl(cfg, { state, nonce, challenge: await pkceChallenge(verifier) }));
}

async function completeSignIn(cfg, cb) {
  let pending = null;
  try { pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null'); } catch { /* ignore */ }
  sessionStorage.removeItem(PENDING_KEY);
  // Drop code and state from the address bar and history.
  history.replaceState(null, '', window.location.pathname);
  const retry = () => button('Try again', () => redirectToProvider(cfg, pending?.ret || cfg.defaultReturn));
  if (cb.error) {
    show(`Sign-in did not complete: ${cb.error}${cb.errorDescription ? ` (${cb.errorDescription})` : ''}`, { error: true });
    return retry();
  }
  if (!pending || !pending.state || cb.state !== pending.state) {
    show('This sign-in response does not belong to a sign-in started here (state mismatch).', { error: true });
    return retry();
  }
  show('Completing sign-in...');
  let tokens;
  try {
    const r = await fetch(cfg.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: tokenRequestBody(cfg, cb.code, pending.verifier),
      credentials: 'omit',
    });
    tokens = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(tokens.error_description || tokens.error || `token endpoint answered HTTP ${r.status}`);
  } catch (e) {
    show(`Sign-in did not complete: ${e.message}`, { error: true });
    return retry();
  }
  let token;
  try { token = pickToken(cfg, tokens, pending.nonce); } catch (e) {
    show(`Sign-in did not complete: ${e.message}`, { error: true });
    return retry();
  }
  if (!(await startSession(cfg, token, pending.ret))) {
    clearButtons();
    button('Use another account', () => redirectToProvider({ ...cfg, prompt: 'select_account' }, pending.ret));
  }
}

async function devFlow(cfg, ret) {
  show('Development sign-in (tests only): pick a user.');
  for (const user of cfg.devUsers || []) {
    button(user, async () => {
      setButtons(false);
      try {
        const r = await fetch(`${cfg.idpUrl}/token`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user }),
        });
        if (!r.ok) throw new Error(`development identity provider answered HTTP ${r.status}`);
        const tokens = await r.json();
        const token = cfg.loginToken === 'id' ? tokens.id_token : tokens.access_token;
        if (!(await startSession(cfg, token, ret))) setButtons(true);
      } catch (e) {
        show(e.message, { error: true });
        setButtons(true);
      }
    });
  }
}

(async () => {
  try {
    const cfg = await loadConfig();
    if (cfg.mode === 'dev') {
      const ret = safeReturn(new URLSearchParams(window.location.search).get('return') || '', cfg.prefix);
      return await devFlow(cfg, ret);
    }
    const cb = parseCallback(window.location.search);
    if (cb) return await completeSignIn(cfg, cb);
    const ret = safeReturn(new URLSearchParams(window.location.search).get('return') || '', cfg.prefix);
    await redirectToProvider(cfg, ret);
  } catch (e) {
    show(`Sign-in page error: ${e.message}`, { error: true });
  }
})();
