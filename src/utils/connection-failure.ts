/**
 * One line on why a member could not be reached, from strategy.testConnection().
 * A member whose SSH password could not be taken from its live secret is not
 * offline: no connection was tried, so the line names the secret's failure instead.
 */
export function connectionFailureText(memberName: string, conn: { error?: string; passwordUnavailable?: boolean }): string {
  return conn.passwordUnavailable
    ? `No connection to member "${memberName}" was tried, because its password is not available: ${conn.error}`
    : `Member "${memberName}" is offline: ${conn.error}`;
}
