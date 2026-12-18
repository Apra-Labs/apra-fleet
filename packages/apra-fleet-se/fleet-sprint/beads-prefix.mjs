// Sprint-start check of the beads database's configured issue prefix against
// the ids of the sprint's target beads.
//
// WHY: bd refuses to create any bead whose id does not start with the
// database's configured `issue_prefix` -- and a child id is always
// `<parentId>.<seq>`, i.e. it carries the PARENT's prefix. So when a target
// bead's prefix differs from the configured one, no follow-up task can ever
// be filed under it: every final-review newTask falls back to the parent's
// notes. The sprint still passes, and the findings are effectively lost.
//
// HOW A DATABASE GETS THERE: a project whose prefix contains a hyphen (say
// `my-proj`) gets a Dolt database named with an underscore (`my_proj`), since
// Dolt database names cannot hold a hyphen. `bd bootstrap` that IMPORTS the
// git-tracked JSONL (rather than cloning the Dolt remote) records the
// DATABASE name as the prefix -- `my_proj` -- even though every imported bead
// is `my-proj-*` and even when config.yaml says `issue-prefix: "my-proj"`
// (verified against bd 1.3.0). Every bead created afterwards is `my_proj-*`,
// and the original beads can no longer have children.
//
// WHAT THIS DOES, before any dispatch:
//   * prefixes agree -> nothing (one `bd config get`).
//   * the configured prefix is the underscored spelling of the prefix the
//     target beads use, AND bd's own dry run confirms the repair only touches
//     the configuration (no bead id rewritten) -> repair it with
//     `bd rename-prefix <prefix>-` and push the beads, so the database stops
//     minting mismatched ids. This is the exact state a JSONL bootstrap
//     leaves behind.
//   * anything else (for example a database already holding beads of both
//     prefixes, where a repair would rewrite ids) -> a WARNING naming the
//     affected targets, the consequence and the operator's repair command.
//     Ids are never rewritten automatically.
// Never throws: a check that cannot be evaluated is logged and skipped.

export const BEADS_PREFIX_GET_CMD = 'bd config get issue_prefix --json';
export const BEADS_PREFIX_LABEL = 'beads-prefix check';
export const BEADS_PREFIX_WARNING_PREFIX = '[beads-prefix] WARNING: ';

// bd's own rule for a prefix passed to `bd rename-prefix` (lowercase letters,
// digits and hyphens, starting with a letter) -- also what makes it safe to
// interpolate into a command line on every member shell.
const RENAMEABLE_PREFIX_RE = /^[a-z][a-z0-9-]*$/;

/**
 * @param {string} prefix  without the trailing hyphen
 * @param {{ dryRun?: boolean, repair?: boolean }} [opts]
 * @returns {string}
 */
export function beadsRenamePrefixCommand(prefix, { dryRun = false, repair = false } = {}) {
    return `bd rename-prefix ${prefix}-${repair ? ' --repair' : ''}${dryRun ? ' --dry-run' : ''}`;
}

/**
 * Reads the value out of `bd config get issue_prefix --json` output
 * (`{"key": "issue_prefix", "value": "x"}`), tolerating leading noise such as
 * an `Exit code: 0` line or a bd warning.
 * @param {unknown} output
 * @returns {string|null}
 */
export function parseIssuePrefix(output) {
    const text = String(output ?? '');
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
        const obj = JSON.parse(match[0]);
        return obj && typeof obj.value === 'string' && obj.value.trim() ? obj.value.trim() : null;
    } catch {
        return null;
    }
}

/**
 * The ids that do NOT carry `<prefix>-`.
 * @param {string[]} ids
 * @param {string} prefix
 * @returns {string[]}
 */
export function findPrefixMismatches(ids, prefix) {
    return (ids || []).map(String).filter((id) => id && !id.startsWith(`${prefix}-`));
}

/**
 * When the configured prefix is the underscored spelling of a hyphenated
 * prefix that EVERY mismatched id uses, returns that hyphenated prefix
 * (the one the database was meant to have); otherwise null.
 * @param {string} prefix
 * @param {string[]} mismatched
 * @returns {string|null}
 */
export function hyphenatedPrefixCandidate(prefix, mismatched) {
    if (!prefix || !prefix.includes('_') || !mismatched.length) return null;
    const candidate = prefix.replace(/_/g, '-');
    if (!RENAMEABLE_PREFIX_RE.test(candidate)) return null;
    return mismatched.every((id) => id.startsWith(`${candidate}-`)) ? candidate : null;
}

/**
 * True when `bd rename-prefix` output says it changes the configuration only
 * and rewrites no bead id (bd 1.3.0: "would repair config only: 'a_b' ->
 * 'a-b' (N issue IDs already correct)" / "Repaired config prefix: ... none
 * rewritten"). Anything else -- including bd's refusal on a database that
 * holds several prefixes -- is not a config-only repair.
 * @param {unknown} output
 * @returns {boolean}
 */
export function isConfigOnlyRepair(output) {
    const text = String(output ?? '');
    if (/multiple prefixes/i.test(text)) return false;
    return /repair config only/i.test(text) || /repaired config prefix[\s\S]*none rewritten/i.test(text);
}

function outputOf(res) {
    if (res && typeof res === 'object') return String(res.output ?? '');
    return String(res ?? '');
}

function failureOf(res) {
    if (res && typeof res === 'object' && res.ok === false) return String(res.error || res.output || 'failed');
    return null;
}

/**
 * The sprint-start prefix check (see the file header). Never throws.
 *
 * @param {{
 *   command: Function, member: string, targetIds: string[],
 *   log?: Function, pushBeads?: Function,
 * }} opts
 * @returns {Promise<{ status: 'ok'|'repaired'|'mismatch'|'unknown', prefix: string|null, mismatched: string[], candidate: string|null }>}
 */
export async function checkBeadsPrefix({ command, member, targetIds, log = () => {}, pushBeads }) {
    const run = async (cmd) => {
        try {
            const res = await command(cmd, { member_name: member, silent: true, failSoft: true, label: BEADS_PREFIX_LABEL });
            const error = failureOf(res);
            return { ok: error === null, output: outputOf(res), error };
        } catch (err) {
            return { ok: false, output: '', error: err && err.message ? err.message : String(err) };
        }
    };

    const ids = (targetIds || []).map(String).filter(Boolean);
    if (!ids.length) return { status: 'ok', prefix: null, mismatched: [], candidate: null };

    const got = await run(BEADS_PREFIX_GET_CMD);
    const prefix = got.ok ? parseIssuePrefix(got.output) : null;
    if (!prefix) {
        log(`[beads-prefix] member '${member}': could not read the beads database's issue prefix ('${BEADS_PREFIX_GET_CMD}' -> ${String(got.error || got.output).slice(0, 200)}); skipping the prefix check.`);
        return { status: 'unknown', prefix: null, mismatched: [], candidate: null };
    }

    const mismatched = findPrefixMismatches(ids, prefix);
    if (!mismatched.length) return { status: 'ok', prefix, mismatched, candidate: null };

    const candidate = hyphenatedPrefixCandidate(prefix, mismatched);
    if (candidate) {
        const dry = await run(beadsRenamePrefixCommand(candidate, { dryRun: true }));
        if (dry.ok && isConfigOnlyRepair(dry.output)) {
            const real = await run(beadsRenamePrefixCommand(candidate));
            const after = real.ok ? parseIssuePrefix((await run(BEADS_PREFIX_GET_CMD)).output) : null;
            if (real.ok && after === candidate) {
                log(
                    `[beads-prefix] member '${member}': the beads database's issue prefix was '${prefix}', the underscored ` +
                    `database name of '${candidate}', which every target bead (${mismatched.join(', ')}) uses -- the state a ` +
                    `JSONL 'bd bootstrap' leaves behind. Repaired it to '${candidate}' with '${beadsRenamePrefixCommand(candidate)}' ` +
                    '(configuration only; no bead id was rewritten), so follow-up tasks can be filed under those beads.',
                );
                if (typeof pushBeads === 'function') {
                    try {
                        await pushBeads();
                    } catch (err) {
                        log(`[beads-prefix] member '${member}': the prefix repair could not be pushed yet (it is pushed with the next beads push): ${err && err.message ? err.message : err}`);
                    }
                }
                return { status: 'repaired', prefix: candidate, mismatched, candidate };
            }
            log(`[beads-prefix] member '${member}': the config-only prefix repair to '${candidate}' did not take effect ('${beadsRenamePrefixCommand(candidate)}' -> ${String(real.error || real.output).slice(0, 200)}).`);
        }
    }

    const repairPrefix = candidate || null;
    const repairHint = repairPrefix
        ? `On one clone, run '${beadsRenamePrefixCommand(repairPrefix, { repair: true, dryRun: true })}' to preview, then ` +
          `'${beadsRenamePrefixCommand(repairPrefix, { repair: true })}', then push the beads database. --repair REWRITES the id of every bead ` +
          'whose prefix differs, and text references to them.'
        : `Preview with 'bd rename-prefix <prefix>- --repair --dry-run' (bd prefixes allow lowercase letters, digits and hyphens), ` +
          "then run it without --dry-run, then push the beads database. --repair REWRITES the id of every bead whose prefix differs.";
    log(
        `${BEADS_PREFIX_WARNING_PREFIX}member '${member}': the beads database's configured issue prefix is '${prefix}', but ` +
        `${mismatched.length} target bead(s) use a different prefix: ${mismatched.join(', ')}. bd refuses to create a child ` +
        'under such a bead, so any follow-up task the review files for it is written into its notes instead of becoming a ' +
        "bead. A usual cause is a JSONL 'bd bootstrap' of a project whose prefix contains a hyphen (it records the " +
        `underscored database name as the prefix). ${repairHint}`,
    );
    return { status: 'mismatch', prefix, mismatched, candidate };
}
