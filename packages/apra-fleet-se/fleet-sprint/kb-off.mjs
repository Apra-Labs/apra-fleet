// =============================================================================
// KB-off launch switch (sprint arg `kb`, 'on' by default).
//
// With the switch off the engine treats the knowledge bank as absent for that
// sprint: the runner builds every KB client without a member channel (inert:
// no kb_* call, priming, candidate read, KB write or bible commit), injects no
// KNOWLEDGE BANK block (createKbOffInjection), and strips the KB steps from the
// role prompts it sends (withoutKbSchemaFields: the role output schemas appended
// to a dispatched prompt lose their kb_* fields, so no role is asked to report
// captures, promotions, demotions or usage), and opens every dispatch prompt
// with KB_OFF_DISPATCH_NOTICE, which the role agent definitions gate their KB
// steps on. Pure helpers, no I/O.
// =============================================================================

/** The one launch log line stating the KB is off. */
export const KB_OFF_LOG_LINE =
    '[kb] The knowledge bank is OFF for this sprint (kb=off): no KNOWLEDGE BANK block, priming, KB reads or writes, '
    + 'or bible commits; role output schemas carry no KB fields, and roles skip their KB steps on the dispatch notice.';

/**
 * The notice that opens every dispatch prompt of a KB-off sprint. Role agent
 * definitions are installed on the member and keep their knowledge-bank steps,
 * so each one gates those steps on this notice. No tool names here: a KB-off
 * prompt carries no KB tool text.
 */
export const KB_OFF_DISPATCH_NOTICE =
    'The knowledge bank is off for this dispatch: skip every knowledge-bank step in your role instructions, '
    + 'call no knowledge-bank tool, and leave every knowledge-bank output field out.';

/** `prompt` opened with KB_OFF_DISPATCH_NOTICE when the KB is off; unchanged otherwise. */
export function withKbOffNotice(kbOff, prompt) {
    return kbOff ? `${KB_OFF_DISPATCH_NOTICE}

${prompt}` : prompt;
}

/**
 * A kbInjection stand-in whose blocks are always empty, so every call site that
 * prefers the engine-gated block gets "none injected".
 */
export function createKbOffInjection() {
    return {
        shouldInject: () => false,
        blockFor: async () => [],
    };
}

/** The toolUse report's `kb` field (how the role used the kb_* tools) is KB text too. */
function stripToolUseKb(toolUse) {
    if (!toolUse || typeof toolUse !== 'object' || !toolUse.properties || !('kb' in toolUse.properties)) return toolUse;
    const { kb: _kb, ...properties } = toolUse.properties;
    const out = { ...toolUse, properties };
    if (Array.isArray(toolUse.required)) out.required = toolUse.required.filter((k) => k !== 'kb');
    return out;
}

/**
 * A copy of a schema without its top-level kb_* properties (and any mention of
 * them in `required`) and the toolUse report's `kb` field.
 * @param {object} schema
 * @returns {object}
 */
export function stripKbFields(schema) {
    if (!schema || typeof schema !== 'object' || !schema.properties || typeof schema.properties !== 'object') return schema;
    const properties = {};
    for (const [k, v] of Object.entries(schema.properties)) if (!k.startsWith('kb_')) properties[k] = k === 'toolUse' ? stripToolUseKb(v) : v;
    // The copy drops $id: the schema compiler registers each $id once per process, and a
    // second copy of the same schema (another sprint) would otherwise be refused.
    const { $id: _id, ...rest } = schema;
    const out = { ...rest, properties };
    if (Array.isArray(schema.required)) out.required = schema.required.filter((k) => !String(k).startsWith('kb_'));
    return out;
}

/**
 * `schemas` unchanged when the KB is on; with it off, the same map with every
 * schema stripped of its kb_* fields.
 * @param {boolean} kbOff
 * @param {Record<string, object>} schemas
 */
export function withoutKbSchemaFields(kbOff, schemas) {
    if (!kbOff) return schemas;
    return Object.fromEntries(Object.entries(schemas).map(([name, s]) => [name, stripKbFields(s)]));
}

/**
 * The KB-off check of one dispatch-accounting record ({index, member, role,
 * kb, reason}): a WARN line when the dispatch's session made kb_* calls
 * (contaminated) or they could not be counted (unverified); null when its
 * count is 0. The dispatch itself is never failed.
 */
export function kbOffDispatchWarning(record) {
    if (!record || typeof record !== 'object') return null;
    const who = `dispatch ${record.index} (role ${record.role || '-'}, member '${record.member}')`;
    if (Number.isInteger(record.kb) && record.kb > 0) {
        return `[kb] WARN: KB-off sprint: ${who} made ${record.kb} kb_* call(s); the no-KB baseline is contaminated `
            + '(the session of that member was not denied the kb_* tools).';
    }
    if (Number.isInteger(record.kb)) return null;
    return `[kb] WARN: KB-off sprint: ${who} kb_* calls could not be counted (${record.reason || 'unknown'}); `
        + 'the no-KB baseline is unverified for it.';
}

/**
 * The KB-off baseline audit over every dispatch-accounting record, for the
 * PR body: { contaminated: [{ member, role, kb }], unverified }. Pure.
 */
export function kbOffAudit(records) {
    const list = Array.isArray(records) ? records : [];
    const contaminated = [];
    let unverified = 0;
    for (const r of list) {
        if (!r || typeof r !== 'object') continue;
        if (Number.isInteger(r.kb)) {
            if (r.kb > 0) contaminated.push({ member: String(r.member), role: r.role ? String(r.role) : null, kb: r.kb });
        } else {
            unverified++;
        }
    }
    return { contaminated, unverified };
}
