// The GitHub calls of the service, made with gh. Fleet signs in as the App and hands gh a fresh token.
import { execFile } from 'node:child_process';

function run(command, args, input) {
    return new Promise((resolve, reject) => {
        const child = execFile(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true }, (err, stdout, stderr) => {
            if (err) reject(Object.assign(new Error(String(stderr || err.message).trim().slice(0, 500)), { status: Number(/HTTP (\d{3})/.exec(stderr)?.[1]) || undefined }));
            else resolve(stdout);
        });
        child.stdin.on('error', () => {}); // a command that never started reports itself above
        child.stdin.end(input ?? '');
    });
}

export class GitHub {
    constructor({ fleetCommand = 'apra-fleet', label = 'github', exec = run } = {}) { Object.assign(this, { fleetCommand, label, exec }); }

    async api(method, url, { body, flags = [] } = {}) {
        try {
            const out = await this.exec(this.fleetCommand, ['operator-auth', 'exec', '--label', this.label, '--', 'gh', 'api', '--method', method, ...flags, ...(body ? ['--input', '-'] : []), url], body && JSON.stringify(body));
            return out.trim() ? JSON.parse(out) : null;
        } catch (err) {
            err.message = `GitHub ${method} ${url}: ${err.message}`;
            throw err;
        }
    }

    call(method, repo, url, body) { return this.api(method, `repos/${repo}${url}`, { body }); }

    async all(repo, url) {
        const pages = await this.api('GET', `repos/${repo}${url}${url.includes('?') ? '&' : '?'}per_page=100`, { flags: ['--paginate', '--slurp'] });
        return pages.flatMap((p) => (Array.isArray(p) ? p : p.check_runs ?? p.check_suites ?? []));
    }
}
