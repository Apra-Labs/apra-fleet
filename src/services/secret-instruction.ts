/**
 * The one fixed instruction every tool returns when a secret it needs is not
 * stored. Fleet never opens a window or waits for a secret: the caller stores
 * it at the fleet machine and calls again.
 */
export function secretInstruction(name: string): string {
  return `Secret ${name} is not stored. Store it at the fleet machine with: apra-fleet secret --set ${name} -- then call again with {{secret.${name}}}.`;
}

/** A valid secret name built from parts (letters, digits, underscore, hyphen; at most 64). */
export function suggestedSecretName(...parts: string[]): string {
  return parts.join('_').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}
