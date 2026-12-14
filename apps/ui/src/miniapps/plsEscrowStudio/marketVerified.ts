import { reducePlsMarketListings, verifyPlsMarketListing, type PlsMarketListingFrame } from "./codec";

const reducedByEntries = new WeakMap<readonly unknown[], readonly PlsMarketListingFrame[]>();

/**
 * The Studio's market entries reduced to their active, signed listings: done once per entries array, which the Market
 * tab and the hidden Protected Payment view share (one BIP-340 verify per entry; 200 listings cost about half a second
 * each time). A new array (a chat scan, an Import, a Publish) is reduced again. The result is shared: don't change it.
 */
export function reducedPlsMarketListings(entries: readonly unknown[]): readonly PlsMarketListingFrame[] {
  let reduced = reducedByEntries.get(entries);
  if (!reduced) {
    reduced = reducePlsMarketListings(entries, { requireSenderPeer: true });
    reducedByEntries.set(entries, reduced);
  }
  return reduced;
}

/**
 * The Market tab's Verified badge: `verifyPlsMarketListing(listing, { allowUnboundSender: true })`, run once per signed
 * listing instead of once per listing at every render (one BIP-340 verify each; 200 listings cost about a quarter second
 * per keystroke anywhere in the Studio).
 *
 * The cache key is the listing's whole content, signature included, so a listing whose fields or sig change is
 * verified again; a new array (or a new reduce) holding the same listings is not. Only a passing result is kept: a
 * failure is checked again next time, as before (a listing dated a little ahead of this clock passes later).
 */
const MAX_CACHED = 2048;
const verifiedKeys = new Map<string, true>();

function contentKey(listing: PlsMarketListingFrame): string {
  return JSON.stringify(listing);
}

export function isPlsMarketListingVerified(listing: PlsMarketListingFrame): boolean {
  const key = contentKey(listing);
  if (verifiedKeys.has(key)) {
    // Refresh its place so the listings on screen stay cached when the map is full.
    verifiedKeys.delete(key);
    verifiedKeys.set(key, true);
    return true;
  }
  if (!verifyPlsMarketListing(listing, { allowUnboundSender: true })) return false;
  verifiedKeys.set(key, true);
  if (verifiedKeys.size > MAX_CACHED) {
    const oldest = verifiedKeys.keys().next().value;
    if (oldest !== undefined) verifiedKeys.delete(oldest);
  }
  return true;
}

/** Test hook: forgets every cached result. */
export function forgetPlsMarketVerified(): void {
  verifiedKeys.clear();
}
