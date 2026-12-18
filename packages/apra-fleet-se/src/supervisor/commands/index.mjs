// =============================================================================
// fleet-sprint supervisor -- the command registry
// =============================================================================
//
// One registry of named, versioned supervisor commands. Every caller goes
// through dispatch(): the local HTTP route POST /api/commands/:cmd
// (command-routes.mjs), the local dashboard (which calls that route), and
// later a verified cloud channel. A command not in the registry does not
// exist: there is no generic exec or prompt command.
//
// A command is { name, versions, validateArgs(args) -> args, run(args, ctx) }.
//   * versions     -- the contract versions it accepts (`v` in the body);
//   * validateArgs -- returns the normalized args or throws CommandError
//                     (bad_args, with the offending field);
//   * run          -- returns the result object. Which model, tier or chain
//                     of calls a command uses is internal to its run().
//
// Error codes (the HTTP status in parentheses): unknown_command (404),
// bad_args (400), unsupported_version (409). A command may throw its own
// CommandError with another code and status (sprint commands: not_live).
// =============================================================================

/** A command failure with a stable code, an HTTP status and an optional field. */
export class CommandError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     * @param {{ status?: number, field?: string }} [opts]
     */
    constructor(code, message, opts = {}) {
        super(message);
        this.name = 'CommandError';
        this.code = code;
        this.status = opts.status ?? 400;
        if (opts.field) this.field = opts.field;
    }
}

/** bad_args (400) naming the offending field. */
export function badArgs(field, message) {
    return new CommandError('bad_args', message, { status: 400, field });
}

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * @param {Array<{ name: string, versions: number[], validateArgs: (args: any) => any, run: (args: any, ctx?: object) => Promise<object>|object }>} commands
 */
export function createCommandRegistry(commands = []) {
    const byName = new Map();
    for (const c of commands) {
        if (!c || typeof c.name !== 'string' || !c.name) throw new TypeError('a command needs a name');
        if (!Array.isArray(c.versions) || c.versions.length === 0) throw new TypeError(`command '${c.name}' needs versions`);
        if (typeof c.validateArgs !== 'function' || typeof c.run !== 'function') throw new TypeError(`command '${c.name}' needs validateArgs() and run()`);
        if (byName.has(c.name)) throw new TypeError(`duplicate command '${c.name}'`);
        byName.set(c.name, c);
    }

    return {
        has: (name) => byName.has(name),
        /** `{ [cmd]: versions }` -- what this supervisor can run (for advertisement). */
        list() {
            const out = {};
            for (const [name, c] of byName) out[name] = [...c.versions];
            return out;
        },
        /**
         * Validates and runs one command. Never throws for a caller error:
         * answers `{ status, body }` where body is the result (200) or
         * `{ error: <code>, message, field? }`.
         * @param {string} name
         * @param {unknown} body - `{ v?, args }`
         * @param {object} [ctx]
         * @returns {Promise<{ status: number, body: object }>}
         */
        async dispatch(name, body, ctx = {}) {
            const command = typeof name === 'string' ? byName.get(name) : undefined;
            if (!command) {
                return { status: 404, body: { error: 'unknown_command', message: `unknown command '${String(name)}'` } };
            }
            try {
                if (!isPlainObject(body)) throw badArgs('body', 'the body must be a JSON object { v, args }');
                const v = body.v === undefined ? command.versions[command.versions.length - 1] : body.v;
                if (!Number.isInteger(v)) throw badArgs('v', 'v must be an integer');
                if (!command.versions.includes(v)) {
                    throw new CommandError('unsupported_version', `command '${name}' does not support v ${v} (supported: ${command.versions.join(', ')})`, { status: 409, field: 'v' });
                }
                if (!isPlainObject(body.args)) throw badArgs('args', 'args must be a JSON object');
                const args = command.validateArgs(body.args);
                const result = await command.run(args, { ...ctx, v });
                return { status: 200, body: result };
            } catch (err) {
                if (err instanceof CommandError) {
                    const payload = { error: err.code, message: err.message };
                    if (err.field) payload.field = err.field;
                    return { status: err.status, body: payload };
                }
                throw err;
            }
        },
    };
}
