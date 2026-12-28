/**
 * Tells one listener that this process stored or made a secret (credential
 * store, member registry, live token, KB token), so a value that is soon
 * replaced is still known to the redaction of sprint texts. Without a listener
 * (no fleet cloud) nothing happens. The value itself is never handed over.
 */
let listener: (() => void) | null = null;
export function setSecretStoredListener(fn: (() => void) | null): void { listener = fn; }
export function secretStored(): void { try { listener?.(); } catch { /* never fails the store */ } }
