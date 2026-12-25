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

const SCHEME_USERINFO = /([a-z][a-z0-9+.-]+:[/\\]+)\S*@/gi;

/** `text` with every scheme://userinfo@ reduced to scheme:// (pure). */
export function redactUserInfo(text: string): string {
  return text.replace(SCHEME_USERINFO, '$1');
}
