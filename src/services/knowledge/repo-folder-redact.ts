// Credentials typed into repo_folder (a pasted clone URL with a user name and
// password) must never reach a log line or an error text.
//
// redactUserInfo removes `userinfo@` after a scheme and its slashes, keeping
// scheme and host so the text still shows what was passed:
//   https://bob:secret@example.test/w.git -> https://example.test/w.git
// It also matches the single-slash form and the Windows backslash form
// path.resolve makes of such a value ('https:/bob:secret@example.test/w.git',
// 'C:\r\https:\bob:secret@example.test\w.git'). User info runs up to the LAST
// at-sign before whitespace, so a password holding a slash, question mark, hash
// or quote is removed too; over-removal is fine, showing a password is not. The
// scheme has two or more characters so a drive letter ('C:') is not one. Text
// without user info, and ordinary folder paths, are returned unchanged.

/**
 * Longest repo_folder accepted (Linux's own limit for a path). The patterns
 * below take time quadratic in the length of the text, so a longer value is
 * refused (requestedRepoFolder) and never matched, logged or quoted.
 */
export const MAX_REPO_FOLDER_LENGTH = 4096;

const SCHEME_USERINFO = /([a-z][a-z0-9+.-]+:[/\\]+)\S*@/gi;

/**
 * A value that starts with `user:password@` or `//user:password@`: a pasted
 * clone address without its scheme. A slash right after the colon makes it a
 * scheme or a drive ('https://...', 'C:\\work\\a@b'), which this does not match.
 */
const BARE_USERINFO = /^([/\\]{2,})?[^/\\:@\s]+:(?![/\\])\S*@/;

/** True when `repoFolder` starts with a user name and password but no scheme. */
export function startsWithUserInfo(repoFolder: string): boolean {
  return BARE_USERINFO.test(repoFolder);
}

/** A repo_folder value as passed by the caller, safe to log or quote (pure). */
export function redactRepoFolder(repoFolder: string): string {
  if (repoFolder.length > MAX_REPO_FOLDER_LENGTH) return `(${repoFolder.length} characters, not shown)`;
  return redactUserInfo(repoFolder.replace(BARE_USERINFO, '$1'));
}

/** `text` with every scheme://userinfo@ reduced to scheme:// (pure). */
export function redactUserInfo(text: string): string {
  return text.replace(SCHEME_USERINFO, '$1');
}
