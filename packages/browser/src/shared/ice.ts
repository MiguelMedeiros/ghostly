import { RELAY_LOGIN_REFUSED } from "./relayLogin";
import { shownAddress } from "./shownAddress";
import type { IceServerSetting } from "./types";

/**
 * What is wrong with a TURN/STUN server, or null. Browsers refuse to create any WebRTC connection when
 * one server in the list is malformed, so a bad entry here would silently cut off calls and files.
 */
export function iceServerProblem(server: IceServerSetting): string | null {
  // A setting from outside the form (the CLI, `ghostly engine`, an import) may have no urls at all: before, a TypeError.
  if (typeof server?.urls !== "string") return "Each ICE server needs urls: one address, or several comma-separated (turn:host:port)";
  if ([server.username, server.credential].some((value) => value !== undefined && typeof value !== "string")) return "A TURN server's username and credential are texts";
  const urls = server.urls.split(/[\s,]+/).filter(Boolean);
  if (!urls.length) return "Enter the TURN server address";
  for (const [i, url] of urls.entries()) {
    if (!/^(stun|turns?):[^\s/?#]+(\?transport=(udp|tcp))?$/i.test(url)) {
      // A space or comma in a user or password splits the address before its `@`: then this piece may hold them, so
      // only its scheme is said (`shownAddress` says `<scheme>…` for a `?`/`#` before an `@`).
      const split = urls.slice(i + 1).some((next) => next.includes("@"));
      return `“${shownAddress(split ? `${url}#@` : url)}” is not a TURN or STUN address (turn:host:port)`;
    }
    // `turn:user:password@host`: browsers refuse it ("long deprecated user@host syntax"), and with it every connection,
    // as a malformed address. They go in its username and credential; said without them, since bots log the refusal.
    if (url.includes("@")) return RELAY_LOGIN_REFUSED;
    if (/^turns?:/i.test(url) && (!server.username?.trim() || !server.credential?.trim())) return "A TURN server needs its username and credential";
  }
  return null;
}

/**
 * Why "Hide my IP from contacts" (`relayOnly`) cannot be on with these ICE servers, or null: it needs a TURN server
 * with its username and credential, which every connection to a contact then goes through. Without one there is no
 * way to reach a contact that hides this device's address, and the mode never falls back to a direct path.
 */
export function relayOnlyProblem(servers: readonly IceServerSetting[] | undefined): string | null {
  const turn = (servers ?? []).some((server) => !iceServerProblem(server) && server.urls.split(/[\s,]+/).some((url) => /^turns?:/i.test(url)));
  return turn ? null : "Add a TURN server first";
}

/**
 * A server as WebRTC writes it (`urls` a list, as every TURN guide does) in this setting's own form: the addresses
 * comma-separated. Anything else is left as it is, for `iceServerProblem` to say what is wrong.
 */
export function iceServerSetting(server: IceServerSetting): IceServerSetting {
  const urls: unknown = server?.urls;
  if (!Array.isArray(urls) || !urls.every((url) => typeof url === "string")) return server;
  return { ...server, urls: urls.join(", ") };
}
