// The few GitHub calls the service makes, signed in as a GitHub App.
import fs from 'node:fs';
import { createSign } from 'node:crypto';

export class GitHub {
    constructor({ appId, keyFile, fetchImpl = fetch, api = 'https://api.github.com' }) {
        Object.assign(this, { appId, keyFile, fetchImpl, api, tokens: new Map() });
    }

    async raw(method, url, token, body) {
        const res = await this.fetchImpl(`${this.api}${url}`, {
            method, signal: AbortSignal.timeout(30_000),
            headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'pr-reviewer', ...(body ? { 'content-type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        if (!res.ok) throw Object.assign(new Error(`GitHub ${method} ${url}: ${res.status} ${text.slice(0, 300)}`), { status: res.status });
        return text ? JSON.parse(text) : null;
    }

    appToken() {
        const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const now = Math.floor(Date.now() / 1000);
        const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: String(this.appId) })}`;
        return `${data}.${createSign('RSA-SHA256').update(data).sign(fs.readFileSync(this.keyFile), 'base64url')}`;
    }

    /** A token for one repository only. */
    async token(repo) {
        const have = this.tokens.get(repo);
        if (have && have.until > Date.now() + 5 * 60_000) return have.token;
        const app = this.appToken();
        const { id } = await this.raw('GET', `/repos/${repo}/installation`, app);
        const t = await this.raw('POST', `/app/installations/${id}/access_tokens`, app, { repositories: [repo.split('/')[1]] });
        this.tokens.set(repo, { token: t.token, until: Date.parse(t.expires_at) });
        return t.token;
    }

    async call(method, repo, url, body) {
        return this.raw(method, `/repos/${repo}${url}`, await this.token(repo), body);
    }

    async all(repo, url) {
        const out = [];
        for (let page = 1; page <= 10; page++) {
            const part = await this.call('GET', repo, `${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
            const items = Array.isArray(part) ? part : part.check_runs ?? [];
            out.push(...items);
            if (items.length < 100) break;
        }
        return out;
    }
}
