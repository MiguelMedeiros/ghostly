import { MAX_PUSH_RELAY_LENGTH, relayHostname } from "@ghostly/core";
import { shownAddress } from "./shownAddress";

/**
 * The push relay a browser hands wake-ups to when it may not post to a push service itself (WISP 401 § Wake-up
 * push). None by default: Ghostly runs none, and one is only ever the person's choice.
 */

/**
 * Only `https://`, or `http://` to this machine (a relay for tests or development). No credentials in it, nor a host no
 * DNS name has (`relayHostname`, as a Pkarr relay's): a comma, `!$&'()*+;=`. Nor credentials in what is said of it
 * (`shownAddress`): `updateSettings` hands this back as it is. Nor longer than the device record's copy of the settings
 * holds (`MAX_PUSH_RELAY_LENGTH`): adding a device would fail. The address `kept` now (saved over that length before) is
 * not new, and keeps working until it is changed.
 */
export function pushRelayProblem(url: string, kept?: string): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return "Enter a relay address (https://…)"; }
  if (url.length > MAX_PUSH_RELAY_LENGTH && url !== kept) return `Use a shorter relay address: ${shownAddress(url)}`;
  if (parsed.username || parsed.password) return "Leave the user and password out of the address";
  if (parsed.protocol === "https:") return relayHostname(parsed.hostname) ? null : `Not a relay address: ${shownAddress(url)}`;
  if (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) return null;
  return `Use an https:// relay address: ${shownAddress(url)}`;
}
