/** What a relay field says of an address whose only problem is a user or a password in it (the push relay's words). */
export const RELAY_LOGIN_REFUSED = "Leave the user and password out of the address";

/**
 * `RELAY_LOGIN_REFUSED` for an address that `problem` takes once its user and password are out, else null (none in it,
 * not parsed, or wrong in another way too: `problem` then says that, from the address as typed). "Not a relay address"
 * with the address said without them (`shownAddress`) named one the field takes, so the person looked for a typo that
 * is not there. The words name no address: it holds the password.
 */
export function relayLoginProblem(url: string, problem: (url: string) => string | null): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (!parsed.username && !parsed.password) return null;
  parsed.username = "";
  parsed.password = "";
  return problem(parsed.href) === null ? RELAY_LOGIN_REFUSED : null;
}
