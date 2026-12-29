/**
 * What install did about the KB usage rules, kept until a person has seen it.
 * `apra-fleet update` runs install with its output ignored, and an install can
 * stop before its summary; the next install then has nothing left to say. The
 * next service verb (status/start/stop/update) on a console prints it once, via
 * showPendingServiceNotice. Not in service-notice.json: service registration
 * replaces and clears that file, partly later in the same install.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../../paths.js';
import { KB_USAGE_RULES_OFF_PATH, kbConfigPresent, kbUsageRulesWanted } from './kb-config.js';

export const KB_RULES_NOTICE_PATH = path.join(FLEET_DIR, 'kb-rules-notice.json');

const turnedOff = (): boolean => fs.existsSync(KB_USAGE_RULES_OFF_PATH);

/** Each kind of note, with the check that it is still true when it is shown. */
const STILL_TRUE = {
  kept: kbUsageRulesWanted,
  off: turnedOff,
  'not-kept': () => !kbConfigPresent(),
  'off-unknown': () => !turnedOff(),
};
export type KbRulesNoteKind = keyof typeof STILL_TRUE;
export type KbRulesNote = (kind: KbRulesNoteKind, text: string) => void;

function readNotes(): Partial<Record<KbRulesNoteKind, string>> {
  try {
    const notes = JSON.parse(fs.readFileSync(KB_RULES_NOTICE_PATH, 'utf8'))?.notes;
    return notes && typeof notes === 'object' ? notes : {};
  } catch {
    return {};
  }
}

/** Keep a note until it is shown. Returns false when it could not be written. */
export function saveKbRulesNote(kind: KbRulesNoteKind, text: string): boolean {
  try {
    fs.mkdirSync(path.dirname(KB_RULES_NOTICE_PATH), { recursive: true });
    fs.writeFileSync(KB_RULES_NOTICE_PATH, JSON.stringify({ notes: { ...readNotes(), [kind]: text } }, null, 2));
    return true;
  } catch {
    return false;
  }
}

/** Forget every pending note: shown on a console, or apra-fleet is uninstalled. */
export function clearKbRulesNotes(): void {
  try { fs.rmSync(KB_RULES_NOTICE_PATH, { force: true }); } catch { /* shown again next time */ }
}

/** The pending notes that are still true, joined, or null. Clears them all. */
export function takeKbRulesNotes(): string | null {
  const notes = readNotes();
  clearKbRulesNotes();
  const texts = (Object.keys(STILL_TRUE) as KbRulesNoteKind[])
    .filter((kind) => typeof notes[kind] === 'string' && STILL_TRUE[kind]())
    .map((kind) => notes[kind]);
  return texts.length > 0 ? texts.join('\n\n') : null;
}
