import { appFingerprint } from "@ghostly/core";
import { DEFAULT_STORE_KEY } from "@ghostly/browser/engine/appDefaults";

/**
 * A store as a line of text names it: its own name, isolated in its own direction, and, for every store but the
 * official one (known by its key), its fingerprint after it. A store's name is its own words, and another store may
 * take the official store's name: only its key tells them apart (as the install screen's "In <store>" lines do).
 */
export function storeName(key: string, name: string): string {
  const named = `\u2068${name}\u2069`;
  return key === DEFAULT_STORE_KEY ? named : `${named} \u2066${appFingerprint(key)}\u2069`;
}
