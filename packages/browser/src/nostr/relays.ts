/**
 * Nostr relay address validation, defaults, and event ordering helpers kept free of `nostr-tools`
 * so settings validation and event parsing do not pull the Nostr relay client or `nostr-tools/pure`
 * into the web app's first load.
 */
import { shownAddress } from "../shared/shownAddress";

export interface NostrEvent { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string }

/** Newest first; ties broken by event id so two reads of the same events agree. */
export const byNewest = (a: NostrEvent, b: NostrEvent) => b.created_at - a.created_at || a.id.localeCompare(b.id);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The default relays, shown in the settings so the person sees who is asked. */
export const DEFAULT_NOSTR_RELAYS: readonly string[] = ["wss://relay.damus.io", "wss://nos.lol"];
export const MAX_NOSTR_RELAYS = 8;

/**
 * A relay address the person typed: `wss://` only (`ws://` on loopback, for local tests), no
 * credentials, no fragment. Returns the canonical form, or throws a message the person can act on.
 */
export function normalizeNostrRelay(input: string): string {
  const value = input.trim();
  if (!value || value.length > 256) throw new Error("Enter a relay address (wss://…)");
  let url: URL;
  // Said without its credentials (`shownAddress`): a cut at 40 characters kept a user and the start of a password.
  try { url = new URL(value); } catch { throw new Error(`Not a relay address: ${shownAddress(value)}`); }
  if (url.username || url.password || url.hash || url.search) throw new Error("A relay address has no credentials, query or fragment");
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && LOOPBACK.has(url.hostname))) throw new Error("Use secure wss:// relays (ws:// is allowed only on loopback for local testing)");
  return url.href.replace(/\/$/, "");
}

/** The person's relay list, validated and deduplicated; at least one, at most `MAX_NOSTR_RELAYS`. */
export function normalizeNostrRelays(relays: readonly string[]): string[] {
  const out = [...new Set(relays.map(normalizeNostrRelay))];
  if (out.length === 0) throw new Error("Enter at least one relay address (wss://…)");
  if (out.length > MAX_NOSTR_RELAYS) throw new Error(`At most ${MAX_NOSTR_RELAYS} relays`);
  return out;
}
