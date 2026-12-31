// =============================================================================
// fleet-sprint supervisor -- human-readable sprint names
// =============================================================================
//
// A sprint's identity is its sprint id (`<first-root>-<count>-<hash>-<uuid8>`,
// api.mjs defaultGenerateSprintId): unique, bounded and opaque. An operator
// also wants something readable -- on the dashboard row, the live view title,
// the PR title. POST /api/sprints takes an optional `name` (validated by
// fleet-sprint/sprint-args.mjs validateSprintName, the same check the CLI's
// --sprint-name gets); when it is omitted the supervisor generates one here
// from the root beads' titles. When the branch is left blank, the launch page
// derives it from the name.
//
// Every function here is self-contained (no module-level references, no
// imports) because the launch page embeds their exact source into its client
// script via `.toString()`, the same pattern launch-form.mjs uses for
// buildLaunchRequestBody(): the code under test is the code the browser runs.
// They also produce ASCII only, whatever the bead titles contain, so the
// result always passes validateSprintName().
// =============================================================================

/**
 * Folds a free-text title to printable ASCII on one line: accents are
 * dropped (e -> e for an accented e), any other character outside space..'~'
 * and any brace becomes a space, runs of whitespace collapse to one space,
 * and leading dashes are dropped -- so the result passes validateSprintName().
 * @param {unknown} text
 * @returns {string}
 */
export function toPrintableAscii(text) {
    var s = String(text == null ? '' : text);
    if (typeof s.normalize === 'function') s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    return s.replace(/[^ -~]+/g, ' ').replace(/[{}]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[\s-]+/, '');
}

/**
 * The default sprint name for a set of root beads: the single bead's title,
 * or `<first title> + N more` for several. A bead without a usable title
 * contributes its id instead. Never longer than 80 characters (the
 * validateSprintName() cap): an over-long first title is cut at a word
 * boundary and marked with '...'. Returns '' only when given no beads.
 * @param {Array<{ id?: string, title?: string }|string>} beads - in selection order
 * @returns {string}
 */
export function defaultSprintName(beads) {
    var max = 80;
    var list = Array.isArray(beads) ? beads : [];
    var labels = [];
    for (var i = 0; i < list.length; i += 1) {
        var b = list[i];
        var id = typeof b === 'string' ? b : (b && typeof b.id === 'string' ? b.id : '');
        var title = b && typeof b === 'object' ? toPrintableAscii(b.title) : '';
        var label = title || toPrintableAscii(id);
        if (label) labels.push(label);
    }
    if (labels.length === 0) return '';
    var suffix = labels.length > 1 ? ' + ' + (labels.length - 1) + ' more' : '';
    var first = labels[0];
    var room = max - suffix.length;
    if (first.length > room) {
        var cut = first.slice(0, room - 3);
        var lastSpace = cut.lastIndexOf(' ');
        if (lastSpace >= Math.floor((room - 3) / 2)) cut = cut.slice(0, lastSpace);
        first = cut.replace(/[\s.,;:!?-]+$/, '') + '...';
    }
    return first + suffix;
}

/**
 * A branch-safe slug for a sprint name: lowercase ASCII letters and digits
 * joined by single '-', at most 40 characters (cut at a '-' where possible),
 * never empty ('sprint' when nothing usable remains). Matches the server's
 * branch pattern (letters, digits, '.', '_', '-', '/').
 * @param {unknown} name
 * @returns {string}
 */
export function slugForBranch(name) {
    var maxLen = 40;
    var s = String(name == null ? '' : name);
    if (typeof s.normalize === 'function') s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    s = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (s.length > maxLen) {
        var cut = s.slice(0, maxLen);
        var lastDash = cut.lastIndexOf('-');
        s = (lastDash >= maxLen / 2 ? cut.slice(0, lastDash) : cut).replace(/-+$/g, '');
    }
    return s.length > 0 ? s : 'sprint';
}

/**
 * `fleet-sprint/<slug>-<xxx>`: the branch derived from a sprint name, where
 * <xxx> is 3 random characters from [a-z0-9] so two sprints with the same
 * name do not collide on one branch.
 * @param {unknown} name
 * @param {() => number} [random] - Math.random by default (injectable for tests)
 * @returns {string}
 */
export function branchFromName(name, random) {
    var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    var rnd = typeof random === 'function' ? random : Math.random;
    var suffix = '';
    for (var i = 0; i < 3; i += 1) {
        suffix += chars[Math.floor(rnd() * chars.length) % chars.length];
    }
    return 'fleet-sprint/' + slugForBranch(name) + '-' + suffix;
}
