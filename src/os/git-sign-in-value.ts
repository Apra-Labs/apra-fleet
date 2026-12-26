/**
 * What may go into a git sign-in file on a member. Every write goes through
 * checkedSignIn() (gitCredentialHelperWrite of each OS); provision_vcs_auth and
 * the upkeep of cloud sign-ins ask signInValueProblem() first, before anything
 * is sent, so that they can name the field and the secret.
 *
 * The file on a Windows member is a batch file: what follows a line break in a
 * value would be a command of its own there. No text here holds a value.
 */
import { escapeBatchMetachars } from '../utils/shell-escape.js';

/** cmd.exe cuts a line of a batch file at 8191 characters; "echo password=" is part of it. */
const MAX_BATCH_VALUE = 8000;

/** Without the line breaks at the end, which a pasted token often has. */
export function cutLineEnd(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === '\n' || value[end - 1] === '\r')) end--;
  return value.slice(0, end);
}

/**
 * Why the value cannot be used, as the end of a sentence ("has a line break in
 * it"), or null. `batch`: the file is a batch file (a Windows member).
 */
export function signInValueProblem(value: string, batch: boolean): string | null {
  if (/[\r\n]/.test(value)) return 'has a line break in it';
  if (/[\x00-\x1f\x7f]/.test(value)) return 'has a control character in it (for example a tab)';
  if (!batch) return null;
  // Windows turns some of them into plain ones while the file is written or
  // read (a full-width & becomes &), after the escaping: a command could follow.
  if (/[^\x20-\x7e]/.test(value)) return 'has a character in it that is no plain ASCII character, which a sign-in on a Windows member cannot have';
  if (escapeBatchMetachars(value).length > MAX_BATCH_VALUE) return 'is too long for a sign-in on a Windows member';
  return null;
}

/** The three values as they are written; throws for one that cannot be. */
export function checkedSignIn(values: { host: string; username: string; token: string }, batch: boolean): { host: string; username: string; token: string } {
  const cut = { host: cutLineEnd(values.host), username: cutLineEnd(values.username), token: cutLineEnd(values.token) };
  for (const [field, value] of Object.entries(cut)) {
    const problem = signInValueProblem(value, batch);
    if (problem) throw new Error(`the ${field} ${problem}; the git sign-in was not written`);
  }
  return cut;
}
