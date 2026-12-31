// For the tests of masking pieces of a secret. A made-up value.
export const MADE_UP_TOKEN = 'zQ7-kP2x_Vb9Lm4Rt8Wn3Yc6Hd1Js5Gf0';
export const REDACTED = '[REDACTED]';
/** The longest piece of `secret` in `text`, ignoring wraps, colours and error-line starts. */
export function longestPiece(text: string, secret: string): number {
  const plain = text.replace(/_x001B_/g, '\x1b').replace(/_x000D__x000A_(?:<\/S>\s*<S S="\w+">)?/g, '\n').replace(/\x1b\[[0-9;]*m/g, '');
  const views = [plain, plain.replace(/\n[ \t]*(?:\+|\d*[ \t]*\|)[ \t]/g, '')].map(t => t.replace(/\s/g, ''));
  let best = 0;
  for (let i = 0; i < secret.length; i++) {
    while (i + best < secret.length && views.some(v => v.includes(secret.slice(i, i + best + 1)))) best++;
  }
  return best;
}
