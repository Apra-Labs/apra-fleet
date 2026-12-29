/**
 * The fleet-kb Claude Code plugin (plugins/claude-code/fleet-kb) carries its
 * own tests, written to run under node:test (where the plugin is also
 * published on its own) and under vitest. Importing them here runs them in
 * fleet's suite: the SessionStart hook, the skill text, and the sync
 * fingerprint that fails when this copy drifts from the published one.
 */
import '../plugins/claude-code/fleet-kb/tests/session-start.test.mjs';
import '../plugins/claude-code/fleet-kb/tests/sync-fingerprint.test.mjs';
