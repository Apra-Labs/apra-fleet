// A minimal stand-in for a browser that runs the gateway's REAL sign-in page script (web/login.js)
// in Node: just enough DOM (two elements and buttons), window.location, history, sessionStorage, a
// cookie jar for the gateway origin, and fetch() that sends same-origin requests to the gateway (with
// Origin and Sec-Fetch-Site, as a browser does) and everything else to the fake provider. It records
// every request the page makes, so tests can pin the exact browser flow of each identity preset.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PKG_ROOT, sleep } from './common.mjs';

// Node's own fetch, captured before any page replaces globalThis.fetch.
const LOGIN_JS = pathToFileURL(path.join(PKG_ROOT, 'web', 'login.js')).href;
let runs = 0;

/**
 * @param {{ origin: string, loginPath: string, providerFetch: typeof fetch }} o
 */
export function createBrowser({ origin, loginPath, providerFetch }) {
  const cookies = new Map();
  const storage = new Map();
  const requests = []; // { url, method, headers, body, sameOrigin }

  function cookieHeader() { return [...cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
  function keepCookies(res) {
    for (const c of res.headers.getSetCookie?.() || []) {
      const [pair, ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === '') cookies.delete(name); else cookies.set(name, value);
    }
  }

  async function browserFetch(base, input, init = {}) {
    const url = new URL(String(input), base);
    const method = (init.method || 'GET').toUpperCase();
    const same = url.origin === origin;
    const headers = { ...(init.headers || {}) };
    let body = init.body;
    if (body instanceof URLSearchParams) { headers['content-type'] ||= 'application/x-www-form-urlencoded;charset=UTF-8'; body = body.toString(); }
    requests.push({ url: url.href, method, headers: { ...headers }, body: body === undefined ? undefined : String(body), sameOrigin: same });
    if (same) {
      if (method !== 'GET' && method !== 'HEAD') headers.origin = origin;
      headers['sec-fetch-site'] = 'same-origin';
      if (init.credentials !== 'omit' && cookies.size) headers.cookie = cookieHeader();
      const res = await ORIGINAL_FETCH(url.href, { method, headers, body, redirect: 'manual' });
      keepCookies(res);
      return res;
    }
    headers.origin = origin;
    return providerFetch(url.href, { method, headers, body });
  }

  /**
   * Loads the sign-in page at `pageUrl` and runs login.js until it navigates away or shows an error.
   * @returns {Promise<{ navigatedTo: string|null, how: string|null, status: string, error: boolean, buttons: string[] }>}
   */
  async function load(pageUrl) {
    const page = new URL(pageUrl, origin);
    const base = `${origin}${loginPath}/`; // the page's <base href>
    const out = { navigatedTo: null, how: null };
    const el = (id) => ({ id, textContent: '', className: '', children: [], appendChild(c) { this.children.push(c); }, querySelectorAll() { return this.children; } });
    const els = { status: el('status'), actions: el('actions') };
    Object.defineProperty(els.actions, 'textContent', { get: () => '', set: () => { els.actions.children = []; } });
    const loc = {
      get href() { return page.href; }, get search() { return page.search; }, get pathname() { return page.pathname; }, get origin() { return page.origin; },
      assign: (u) => { out.navigatedTo = String(u); out.how = 'assign'; },
      replace: (u) => { out.navigatedTo = String(u); out.how = 'replace'; },
    };
    Object.assign(globalThis, {
      window: { location: loc },
      document: {
        getElementById: (id) => els[id],
        createElement: () => ({ type: '', textContent: '', disabled: false, addEventListener() {} }),
      },
      history: { replaceState: (_s, _t, p) => { const n = new URL(p, page); page.href = n.href; } },
      sessionStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      fetch: (input, init) => browserFetch(base, input, init),
    });
    try {
      await import(`${LOGIN_JS}?run=${++runs}`);
      const end = Date.now() + 15_000;
      while (!out.navigatedTo && els.status.className !== 'error' && Date.now() < end) await sleep(10);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH; // Node's own fetch for the test code again
    }
    return { ...out, status: els.status.textContent, error: els.status.className === 'error', buttons: els.actions.children.map((b) => b.textContent) };
  }

  /** Follows the provider's authorization redirect (a top-level navigation) back to the gateway. */
  async function authorize(authorizeUrl) {
    const r = await providerFetch(authorizeUrl, { redirect: 'manual' });
    const location = r.headers.get('location');
    if (r.status !== 302 || !location) throw new Error(`authorization endpoint answered ${r.status}: ${await r.text()}`);
    return location;
  }

  /** A same-origin request with the session cookie (after sign-in). */
  async function get(p, headers = {}) {
    const res = await ORIGINAL_FETCH(new URL(p, origin).href, { headers: { ...headers, ...(cookies.size ? { cookie: cookieHeader() } : {}) }, redirect: 'manual' });
    return res;
  }

  return { load, authorize, get, cookies, storage, requests };
}

const ORIGINAL_FETCH = globalThis.fetch;
