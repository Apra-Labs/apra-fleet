// Parity test: pins apra-fleet-client's hand-maintained JSDoc typedefs in
// api.mjs against the server-side zod schemas (register_member, update_member,
// kb_export, kb_bible_commit), the bible entry interface (CanonicalEntry)
// and the member_detail result shape they claim to mirror.
//
// The typedefs have no compile-time link to the server tools -- see
// apra-fleet-7dir.1.5 -- so this test reads the real source files (never a
// copied fixture) and textually parses:
//   - api.mjs: the JSDoc @typedef blocks for RegisterMemberOptions,
//     UpdateMemberOptions and MemberDetailResult, via a @property regex.
//   - register-member.ts / update-member.ts: the top-level keys of the
//     registerMemberSchema / updateMemberSchema z.object({...}) literals,
//     found by matching lines indented exactly two spaces inside the object
//     block (nested object literals such as model_tiers's {cheap, standard,
//     premium} sit at four spaces and are deliberately excluded).
//   - resolve-member.ts: the memberIdentifier fragment spread into
//     updateMemberSchema via `...memberIdentifier`, parsed the same way.
//   - member-detail.ts: member_detail has no zod schema for its JSON RESULT
//     shape (memberDetailSchema covers only the `format` input flag) -- the
//     result object is built imperatively, so this file's `result.xxx = `
//     assignments plus the initial `const result: Record<string, unknown> =
//     {...}` literal are parsed as the ground truth for MemberDetailResult.
//
// Both directions are asserted for each pair: a schema/result field with no
// typedef property fails, and a typedef property no schema/result field
// accepts fails. Writes nothing outside process memory; reads only.

import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');

const apiMjsSrc = readFileSync(path.join(__dirname, '..', 'src', 'client', 'api.mjs'), 'utf8');
const registerMemberSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'register-member.ts'), 'utf8');
const updateMemberSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'update-member.ts'), 'utf8');
const resolveMemberSrc = readFileSync(path.join(repoRoot, 'src', 'utils', 'resolve-member.ts'), 'utf8');
const memberDetailSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'member-detail.ts'), 'utf8');
const sessionStatsSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'session-stats.ts'), 'utf8');
const memberCallCountsSrc = readFileSync(path.join(repoRoot, 'src', 'services', 'member-call-counts.ts'), 'utf8');
const queryErrorsSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'query-errors.ts'), 'utf8');
const sessionRecordSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'session-record.ts'), 'utf8');
const errorRegistrySrc = readFileSync(path.join(repoRoot, 'src', 'services', 'error-registry.ts'), 'utf8');
const memberErrorQuerySrc = readFileSync(path.join(repoRoot, 'src', 'services', 'member-error-query.ts'), 'utf8');
const kbExportSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'kb-export.ts'), 'utf8');
const typesSrc = readFileSync(path.join(repoRoot, 'src', 'types.ts'), 'utf8');
const kbBibleCommitSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'kb-bible-commit.ts'), 'utf8');
const kbQuerySrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'kb-query.ts'), 'utf8');
const kbImportSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'kb-import.ts'), 'utf8');
const kbCapabilitiesSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'kb-capabilities.ts'), 'utf8');
const kbCapabilitiesResponseSchema = JSON.parse(readFileSync(path.join(repoRoot, 'memory-contract', 'v1', 'schemas', 'kb_capabilities.response.json'), 'utf8'));
const bibleImportSrc = readFileSync(path.join(repoRoot, 'src', 'services', 'knowledge', 'bible-import.ts'), 'utf8');
const composePermissionsSrc = readFileSync(path.join(repoRoot, 'src', 'tools', 'compose-permissions.ts'), 'utf8');

/** Extract the text between a start marker (exclusive) and the next occurrence of an end marker. */
function extractBlock(source, startMarker, endMarker) {
    const startIdx = source.indexOf(startMarker);
    assert.notStrictEqual(startIdx, -1, `marker not found in source: ${startMarker}`);
    const contentStart = startIdx + startMarker.length;
    const endIdx = source.indexOf(endMarker, contentStart);
    assert.notStrictEqual(endIdx, -1, `end marker not found after ${startMarker}: ${endMarker}`);
    return source.slice(contentStart, endIdx);
}

/**
 * Property names of `@property {type} name - desc` / `@property {type} [name] - desc`
 * lines inside a JSDoc @typedef {Object} <name> block. The {type} portion is scanned
 * with a balanced-brace walk (not a `{[^}]*}` regex) because several properties here
 * use nested-brace object types, e.g. `{{cheap?: string, standard?: string}}` for
 * model_tiers, which a single-level regex mis-terminates at the first inner `}`.
 */
function extractTypedefProperties(source, typedefName) {
    const startMarker = `@typedef {Object} ${typedefName}`;
    const startIdx = source.indexOf(startMarker);
    assert.notStrictEqual(startIdx, -1, `typedef not found: ${typedefName}`);
    const blockEnd = source.indexOf('*/', startIdx);
    assert.notStrictEqual(blockEnd, -1, `closing */ not found for typedef: ${typedefName}`);
    const block = source.slice(startIdx, blockEnd);
    const props = new Set();
    let searchFrom = 0;
    for (;;) {
        const propIdx = block.indexOf('@property', searchFrom);
        if (propIdx === -1) break;
        let j = propIdx + '@property'.length;
        while (/\s/.test(block[j])) j++;
        assert.strictEqual(block[j], '{', `expected '{' after @property at offset ${propIdx} in ${typedefName}`);
        let depth = 0;
        do {
            if (block[j] === '{') depth++;
            else if (block[j] === '}') depth--;
            j++;
        } while (depth > 0);
        while (/\s/.test(block[j])) j++;
        if (block[j] === '[') j++;
        const nameMatch = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(block.slice(j));
        assert.ok(nameMatch, `could not parse property name for ${typedefName} near offset ${j}`);
        props.add(nameMatch[0]);
        searchFrom = j;
    }
    return props;
}

/**
 * Keys found on lines indented with exactly `indent` spaces, e.g. `  key: value,`
 * or the shorthand-property form `  key,` (used for `os` in member-detail.ts's
 * result literal). Deliberately ignores deeper-nested keys (sub-objects).
 */
function extractTopLevelKeys(block, indent) {
    const keys = new Set();
    const re = new RegExp(`^ {${indent}}([a-zA-Z_][a-zA-Z0-9_]*)\\s*[:,]`, 'gm');
    let m;
    while ((m = re.exec(block))) {
        keys.add(m[1]);
    }
    return keys;
}

/** Names spread into an object literal via `...name` on their own line. */
function extractSpreadNames(block) {
    const names = [];
    const re = /^\s*\.\.\.(\w+)/gm;
    let m;
    while ((m = re.exec(block))) {
        names.push(m[1]);
    }
    return names;
}

function registerMemberSchemaFields() {
    const block = extractBlock(registerMemberSrc, 'export const registerMemberSchema = z.object({', '\n});');
    return extractTopLevelKeys(block, 2);
}

function memberIdentifierFields() {
    const block = extractBlock(resolveMemberSrc, 'export const memberIdentifier = {', '\n};');
    return extractTopLevelKeys(block, 2);
}

function updateMemberSchemaFields() {
    const block = extractBlock(updateMemberSrc, 'export const updateMemberSchema = z.object({', '\n});');
    const fields = extractTopLevelKeys(block, 2);
    for (const spreadName of extractSpreadNames(block)) {
        if (spreadName === 'memberIdentifier') {
            for (const f of memberIdentifierFields()) fields.add(f);
        } else {
            assert.fail(`unhandled spread in updateMemberSchema: ...${spreadName} -- extend this test to resolve it`);
        }
    }
    return fields;
}

/** member_detail's json-format result object has no zod schema for its RESULT
 * shape (only the `format` input flag is validated) -- ground truth is the
 * imperative construction in member-detail.ts. */
function memberDetailResultFields() {
    const initialBlock = extractBlock(
        memberDetailSrc,
        'const result: Record<string, unknown> = {',
        '\n  };',
    );
    const fields = extractTopLevelKeys(initialBlock, 4);
    const assignRe = /result\.([a-zA-Z_][a-zA-Z0-9_]*)\s*=/g;
    let m;
    while ((m = assignRe.exec(memberDetailSrc))) {
        fields.add(m[1]);
    }
    return fields;
}

function assertFieldParity(label, schemaFields, typedefFields) {
    const missingFromTypedef = [...schemaFields].filter((f) => !typedefFields.has(f)).sort();
    const extraInTypedef = [...typedefFields].filter((f) => !schemaFields.has(f)).sort();

    assert.deepStrictEqual(
        missingFromTypedef,
        [],
        `${label}: fields present on the server but missing from the client typedef: ${missingFromTypedef.join(', ')}`,
    );
    assert.deepStrictEqual(
        extraInTypedef,
        [],
        `${label}: typedef properties the server construct does not accept: ${extraInTypedef.join(', ')}`,
    );
}

function kbExportSchemaFields() {
    const block = extractBlock(kbExportSrc, 'export const kbExportSchema = z.object({', '\n});');
    return extractTopLevelKeys(block, 2);
}

function kbBibleCommitSchemaFields() {
    const block = extractBlock(kbBibleCommitSrc, 'export const kbBibleCommitSchema = z.object({', '\n});');
    return extractTopLevelKeys(block, 2);
}

function kbQuerySchemaFields() {
    const block = extractBlock(kbQuerySrc, 'export const kbQuerySchema = z.object({', '\n});');
    return extractTopLevelKeys(block, 2);
}

describe('apra-fleet-client typedef vs server zod schema parity', () => {
    test('RegisterMemberOptions matches registerMemberSchema field-for-field', () => {
        const schemaFields = registerMemberSchemaFields();
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'RegisterMemberOptions');

        // Sanity: these parsers must find a non-trivial number of fields, or a
        // marker drifted and the diff below would be vacuously "empty vs empty".
        assert.ok(schemaFields.size > 10, `expected many registerMemberSchema fields, parsed ${schemaFields.size}`);
        assert.ok(typedefFields.size > 10, `expected many RegisterMemberOptions properties, parsed ${typedefFields.size}`);

        // shell must be part of both sets: removing it from either side must fail this test.
        assert.ok(schemaFields.has('shell'), 'sanity: registerMemberSchema should declare shell');
        assert.ok(typedefFields.has('shell'), 'sanity: RegisterMemberOptions should declare shell');

        assertFieldParity('RegisterMemberOptions vs registerMemberSchema', schemaFields, typedefFields);
    });

    test('UpdateMemberOptions matches updateMemberSchema field-for-field', () => {
        const schemaFields = updateMemberSchemaFields();
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'UpdateMemberOptions');

        assert.ok(schemaFields.size > 10, `expected many updateMemberSchema fields, parsed ${schemaFields.size}`);
        assert.ok(typedefFields.size > 10, `expected many UpdateMemberOptions properties, parsed ${typedefFields.size}`);

        assert.ok(schemaFields.has('shell'), 'sanity: updateMemberSchema should declare shell');
        assert.ok(typedefFields.has('shell'), 'sanity: UpdateMemberOptions should declare shell');

        assertFieldParity('UpdateMemberOptions vs updateMemberSchema', schemaFields, typedefFields);
    });

    test('ComposePermissionsOptions matches composePermissionsSchema field-for-field', () => {
        const block = extractBlock(composePermissionsSrc, 'export const composePermissionsSchema = z.object({', '\n});');
        const schemaFields = extractTopLevelKeys(block, 2);
        for (const name of extractSpreadNames(block)) {
            if (name === 'memberIdentifier') for (const f of memberIdentifierFields()) schemaFields.add(f);
        }
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'ComposePermissionsOptions');
        assert.ok(schemaFields.has('reset') && schemaFields.has('stacks'), 'sanity: composePermissionsSchema should declare reset and stacks');
        assertFieldParity('ComposePermissionsOptions vs composePermissionsSchema', schemaFields, typedefFields);
    });

    test('KbExportOptions matches kbExportSchema field-for-field', () => {
        const schemaFields = kbExportSchemaFields();
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'KbExportOptions');
        assert.ok(schemaFields.has('baseBranch'), 'sanity: kbExportSchema should declare baseBranch');
        assert.ok(typedefFields.has('baseBranch'), 'sanity: KbExportOptions should declare baseBranch');
        assertFieldParity('KbExportOptions vs kbExportSchema', schemaFields, typedefFields);
    });

    test('KbBibleCommitOptions matches kbBibleCommitSchema field-for-field', () => {
        const schemaFields = kbBibleCommitSchemaFields();
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'KbBibleCommitOptions');
        assert.strictEqual(schemaFields.size, 6, `expected 6 kbBibleCommitSchema fields, parsed ${schemaFields.size}`);
        assert.ok(schemaFields.has('demoted_ids'), 'sanity: kbBibleCommitSchema should declare demoted_ids');
        assert.ok(schemaFields.has('withdrawals'), 'sanity: kbBibleCommitSchema should declare withdrawals');
        assert.ok(schemaFields.has('restore_ids'), 'sanity: kbBibleCommitSchema should declare restore_ids');
        assertFieldParity('KbBibleCommitOptions vs kbBibleCommitSchema', schemaFields, typedefFields);
    });

    test('KbQueryOptions matches kbQuerySchema field-for-field (files/symbols filter included)', () => {
        const schemaFields = kbQuerySchemaFields();
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'KbQueryOptions');
        assert.ok(schemaFields.size >= 12, `expected at least 12 kbQuerySchema fields, parsed ${schemaFields.size}`);
        for (const f of ['files', 'symbols', 'limit', 'own_scope']) {
            assert.ok(schemaFields.has(f), `sanity: kbQuerySchema should declare ${f}`);
            assert.ok(typedefFields.has(f), `KbQueryOptions should declare ${f}`);
        }
        assertFieldParity('KbQueryOptions vs kbQuerySchema', schemaFields, typedefFields);
    });

    test('KbBibleCommitResult matches the KbBibleCommitResult interface kb_bible_commit returns', () => {
        const block = extractBlock(kbBibleCommitSrc, 'export interface KbBibleCommitResult {', '\n}');
        const serverFields = new Set([...block.matchAll(/^ {2}([a-zA-Z_]\w*)\??:/gm)].map((m) => m[1]));
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'KbBibleCommitResult');
        assert.ok(serverFields.has('withdrawn') && serverFields.has('restored'), 'sanity: KbBibleCommitResult should declare withdrawn, restored');
        assertFieldParity('KbBibleCommitResult vs kb-bible-commit.ts', serverFields, typedefFields);
    });

    test('KbImportResult matches the KbImportReport interface kb_import returns', () => {
        const block = extractBlock(kbImportSrc, 'export interface KbImportReport {', '\n}');
        const serverFields = new Set([...block.matchAll(/^ {2}([a-zA-Z_]\w*)\??:/gm)].map((m) => m[1]));
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'KbImportResult');
        assert.ok(serverFields.has('withdrawals'), 'sanity: KbImportReport should declare withdrawals');
        assertFieldParity('KbImportResult vs kb-import.ts', serverFields, typedefFields);
    });

    test('KbImportWithdrawals matches the BibleWithdrawalReport interface (the kb_import withdrawals block)', () => {
        const block = extractBlock(bibleImportSrc, 'export interface BibleWithdrawalReport {', '\n}');
        const serverFields = new Set([...block.matchAll(/^ {2}([a-zA-Z_]\w*)\??:/gm)].map((m) => m[1]));
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'KbImportWithdrawals');
        assert.ok(serverFields.has('deferred') && serverFields.has('unsupported'), 'sanity: BibleWithdrawalReport should declare deferred, unsupported');
        assertFieldParity('KbImportWithdrawals vs bible-import.ts', serverFields, typedefFields);
    });

    test('MemberDetailResult matches the json-format result object member-detail.ts builds', () => {
        const resultFields = memberDetailResultFields();
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'MemberDetailResult');

        assert.ok(resultFields.size > 5, `expected several member-detail.ts result fields, parsed ${resultFields.size}`);
        assert.ok(typedefFields.size > 5, `expected several MemberDetailResult properties, parsed ${typedefFields.size}`);

        assert.ok(resultFields.has('shell'), 'sanity: member-detail.ts result should assign shell');
        assert.ok(typedefFields.has('shell'), 'sanity: MemberDetailResult should declare shell');

        assertFieldParity('MemberDetailResult vs member-detail.ts result object', resultFields, typedefFields);
    });

    test('KbBibleEntry matches the CanonicalEntry interface the bible writers emit (format v3)', () => {
        const block = extractBlock(kbExportSrc, 'export interface CanonicalEntry {', '\n}');
        const serverFields = new Set([...block.matchAll(/^ {2}([a-zA-Z_]\w*)\??:/gm)].map((m) => m[1]));
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'KbBibleEntry');
        assert.ok(serverFields.has('source_file_hashes'), 'sanity: CanonicalEntry should declare source_file_hashes (v3)');
        assertFieldParity('KbBibleEntry vs CanonicalEntry', serverFields, typedefFields);
    });

    test('FleetMcpStatus matches the FleetMcpStatus interface in src/types.ts', () => {
        const block = extractBlock(typesSrc, 'export interface FleetMcpStatus {', '\n}');
        // Interface members may be optional (`name?: T`), which extractTopLevelKeys does not match.
        const serverFields = new Set([...block.matchAll(/^ {2}([a-zA-Z_]\w*)\??:/gm)].map((m) => m[1]));
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'FleetMcpStatus');
        assert.ok(serverFields.has('state') && serverFields.has('checkedAt'), 'sanity: FleetMcpStatus should declare state, checkedAt');
        assert.ok(serverFields.has('fleetInstalledAt'), 'sanity: server FleetMcpStatus should declare fleetInstalledAt');
        assertFieldParity('FleetMcpStatus vs src/types.ts', serverFields, typedefFields);
    });

    test('SessionStatsOptions matches sessionStatsSchema field-for-field', () => {
        const block = extractBlock(sessionStatsSrc, 'export const sessionStatsSchema = z.object({', '\n});');
        const schemaFields = extractTopLevelKeys(block, 2);
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'SessionStatsOptions');
        assert.ok(schemaFields.has('member_id'), 'sanity: sessionStatsSchema should declare member_id');
        assertFieldParity('SessionStatsOptions vs sessionStatsSchema', schemaFields, typedefFields);
    });

    test('SessionStatsResult matches the MemberCallStats interface session_stats returns', () => {
        const block = extractBlock(memberCallCountsSrc, 'export interface MemberCallStats {', '\n}');
        const resultFields = extractTopLevelKeys(block, 2);
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'SessionStatsResult');
        assert.ok(resultFields.has('since') && resultFields.has('kb') && resultFields.has('code'), 'sanity: MemberCallStats should declare since, kb, code');
        assertFieldParity('SessionStatsResult vs MemberCallStats', resultFields, typedefFields);
    });

    test('SessionRecordOptions and SessionRecordResult match the server', () => {
        const own = extractTopLevelKeys(extractBlock(sessionRecordSrc, 'export const sessionRecordSchema = z.object({', '\n});'), 2);
        const member = extractTopLevelKeys(extractBlock(resolveMemberSrc, 'export const memberIdentifier = {', '\n}'), 2);
        assert.ok(own.has('session_id') && member.has('member_id'), 'sanity: the schema should declare session_id and the member fields');
        assertFieldParity('SessionRecordOptions vs sessionRecordSchema', new Set([...own, ...member]), extractTypedefProperties(apiMjsSrc, 'SessionRecordOptions'));
        const result = new Set([...extractBlock(sessionRecordSrc, 'export interface SessionRecordResult {', '\n}').matchAll(/^ {2}([a-zA-Z_]\w*)\??:/gm)].map((m) => m[1]));
        assertFieldParity('SessionRecordResult vs src/tools/session-record.ts', result, extractTypedefProperties(apiMjsSrc, 'SessionRecordResult'));
    });

    test('QueryErrorsOptions matches queryErrorsSchema field-for-field', () => {
        const block = extractBlock(queryErrorsSrc, 'export const queryErrorsSchema = z.object({', '\n});');
        const schemaFields = extractTopLevelKeys(block, 2);
        assert.ok(schemaFields.has('member') && schemaFields.has('since_seconds'), 'sanity: queryErrorsSchema should declare member, since_seconds');
        assertFieldParity('QueryErrorsOptions vs queryErrorsSchema', schemaFields, extractTypedefProperties(apiMjsSrc, 'QueryErrorsOptions'));
    });

    test('QueryErrorsResult, ErrorEntry and ToolErrorsReport match the server shapes', () => {
        const props = (src, start) => new Set([...extractBlock(src, start, '\n}').matchAll(/^ {2}([a-zA-Z_]\w*)\??:/gm)].map((m) => m[1]));
        const result = props(queryErrorsSrc, 'export interface QueryErrorsResult {');
        assert.ok(result.has('entries'), 'sanity: QueryErrorsResult should declare entries');
        assertFieldParity('QueryErrorsResult vs src/tools/query-errors.ts', result, extractTypedefProperties(apiMjsSrc, 'QueryErrorsResult'));
        const entry = props(errorRegistrySrc, 'export interface ErrorEntry {');
        assert.ok(entry.has('code') && entry.has('reason'), 'sanity: ErrorEntry should declare code, reason');
        assertFieldParity('ErrorEntry vs src/services/error-registry.ts', entry, extractTypedefProperties(apiMjsSrc, 'ErrorEntry'));
        // ToolErrorsReport is a union type alias: its fields are every key of either arm.
        const union = extractBlock(memberErrorQuerySrc, 'export type ToolErrorsReport =', ';\n');
        const report = new Set([...union.matchAll(/([a-zA-Z_]\w*)\??:/g)].map((m) => m[1]));
        assert.ok(report.has('available') && report.has('detail'), 'sanity: ToolErrorsReport should declare available, detail');
        assertFieldParity('ToolErrorsReport vs src/services/member-error-query.ts', report, extractTypedefProperties(apiMjsSrc, 'ToolErrorsReport'));
    });

    test('KbCapabilitiesOptions matches kbCapabilitiesSchema (repo_folder besides the removed scope keys)', () => {
        const block = extractBlock(kbCapabilitiesSrc, 'export const kbCapabilitiesSchema = z.object({', '\n});');
        const schemaFields = extractTopLevelKeys(block, 2);
        assert.deepStrictEqual([...schemaFields], ['repo_folder'], 'kb_capabilities request schema must declare only repo_folder');
        assert.deepStrictEqual([...extractTypedefProperties(apiMjsSrc, 'KbCapabilitiesOptions')], ['repo_folder']);
    });

    test('KbCapabilitiesResult matches the kb_capabilities contract response schema parsed body', () => {
        const parsed = kbCapabilitiesResponseSchema.$defs['v1-kb_capabilities-response'].properties.parsed;
        const schemaFields = new Set(Object.keys(parsed.properties));
        assert.ok(schemaFields.has('contract') && schemaFields.has('routes') && schemaFields.has('branch_aware'),
            'sanity: contract schema should declare contract, routes, branch_aware');
        const typedefFields = extractTypedefProperties(apiMjsSrc, 'KbCapabilitiesResult');
        assertFieldParity('KbCapabilitiesResult vs kb_capabilities response schema', schemaFields, typedefFields);
    });
});
