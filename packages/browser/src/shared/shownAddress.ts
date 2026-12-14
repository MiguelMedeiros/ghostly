/**
 * A refused address (a TURN or STUN server, a relay) as a refusal quotes it: without its `user:password@`, `?query` or
 * `#fragment` (a credential or token put in the address), so the CLI and a log keep none of it. The rest is said as
 * given, so the person sees which one was refused, up to 32 characters and with a control, format or line-separator
 * character as `�`. `turn:`/`turns:`/`stun:` is kept even without `//`, and only `ws`, `wss`, `http` and `https` before
 * `://`: in `alice://pw@host` the `alice:` is a user.
 *
 * A `?` or `#` before the last `@` leaves no safe cut: that `@` may end a password holding a raw `?` or `#`
 * (`turn:user:pa?ss@host`) or sit in the query (`turn:host?user=me@example.org&credential=…`). Then only the scheme is
 * said, and `…` for the rest. A key pasted in the wrong place (a word starting `nsec1`, or of 64 hex characters) is no
 * address either: only its scheme is said, or `(hidden)` with none. Plain scans, so a long address costs no more than
 * reading it a few times.
 */
export function shownAddress(url: string): string {
  const scheme = /^(?:(?:stuns?|turns?):(?:\/\/)?|(?:wss?|https?):\/\/)/i.exec(url)?.[0] ?? "";
  const rest = url.slice(scheme.length);
  const cut = rest.search(/[?#]/);
  if (cut !== -1 && cut < rest.lastIndexOf("@")) return `${scheme}…`;
  const host = rest.replace(/^[\s\S]*@/, "").replace(/[?#][\s\S]*$/, "");
  if (/(?:^|[^0-9a-z])(?:nsec1|[0-9a-f]{64}(?![0-9a-z]))/i.test(host)) return scheme ? `${scheme}…` : "(hidden)";
  const said = host.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�");
  const shown = /^[\s\S]{0,32}/u.exec(said)?.[0] ?? "";
  return scheme + shown + (shown.length < said.length ? "…" : "");
}
