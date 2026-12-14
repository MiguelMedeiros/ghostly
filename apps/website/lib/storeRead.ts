import { sha256 } from "@noble/hashes/sha2.js";
import { readAppStore } from "./store-core/appStore";
import { toBase64Url } from "./store-core/bytes";
import { APP_ICON_PATH, APP_PERMISSIONS, appViewOf, isAppUrl, readAppBundle, type AppBundle, type AppPermission, type AppViewMode } from "./store-core/appBundle";
import { readCanonicalJson } from "./store-core/canonicalJson";
import {
  APP_STATEMENT_LIMITS, appFingerprint, appRef, appRefPublisher, appRevocationId, appRevocationsFileEntries, readAppRevocationShape, readAppRevocations,
  type SignedAppRevocation,
} from "./store-core/appStatements";
import { APPS_RELEASE, versionAtLeast } from "./appsGate";

/*
 * The official store, as the /apps pages show it (WISP 1200 · Stores). The index, its signature and the bundles its
 * listings point at were read when the site was built (scripts/sync-store.mjs); this checks them with the app's own
 * readers (lib/store-core, copied from packages/core) and keeps only what the app would install: no other module of
 * the site reads the store's bytes. Pure, so packages/core/test/websiteStore.test.ts runs it on core's test data.
 */

/** The official store, as the app holds it: packages/browser/src/engine/appDefaults.ts (a core test keeps them equal). */
export const STORE_URL = "https://raw.githubusercontent.com/MiguelMedeiros/ghostly-store/HEAD/ghostly-store.json";
export const STORE_KEY = "y379ia3t1urwudj8o4w1qwmuwp1mcxyf956b5r7pqup7stce6diy";
/** Where the app reads stores and apps from (packages/browser/src/engine/appFetch.ts): nowhere else. */
export const STORE_HOSTS = ["raw.githubusercontent.com", "cdn.jsdelivr.net"] as const;
/**
 * What the build reads, at most: the app's own bounds (appFetch.ts), the URLs one listing may have (core's appStore.ts),
 * and a cap on how many apps one page lists.
 */
export const STORE_LIMITS = { indexBytes: 4 * 1024 * 1024, sigBytes: 1024, bundleBytes: 16 * 1024 * 1024, revocationsBytes: 16 * 1024 * 1024, apps: 200, urls: 4 } as const;

/** A URL the app would read an app from: https on one of the two hosts, no port, no user. */
export function isStoreFetchUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.port === "" && !url.username && !url.password && (STORE_HOSTS as readonly string[]).includes(url.hostname.toLowerCase());
}

/**
 * Whether Apps, Add reads this URL, pasted, as it is (packages/browser/src/engine/appFetch.ts `appPasteUrl`, apps.ts
 * `refusePrivateLink`): no query or fragment, which it refuses as a private repository's link, and a last segment naming
 * a `.ghostlyapp` or `.json` file, where it would read `app.ghostlyapp` inside a folder of that name. It checks the
 * parsed `href`, percent-encoded, against the URL bound (`isAppUrl`), which a listing short as written can pass over.
 */
export function pastedAsIs(value: string): boolean {
  if (!isStoreFetchUrl(value)) return false;
  const url = new URL(value);
  return isAppUrl(url.href) && !/[?#]/.test(url.href) && /\.(ghostlyapp|json)$/.test(url.pathname.split("/").pop() ?? "");
}

/** A file beside another, as the app names it (packages/browser/src/engine/appFetch.ts): `ghostly-revoke.json` beside a bundle. */
export function besideUrl(url: string, name: string): string {
  const target = new URL(url);
  target.search = "";
  target.hash = "";
  return new URL(name, target).href;
}

/**
 * The bytes the build read: the index, its `.sig`, each bundle by the URL it came from, and each publisher's
 * `ghostly-revoke.json` by its own URL (none in a snapshot written before the build read them).
 */
export interface StoreBytes {
  index: Uint8Array;
  sig: Uint8Array;
  bundles: Record<string, Uint8Array>;
  revocations?: Record<string, Uint8Array>;
  /** The `ghostly-revoke.json` URLs the build did not read or keep: a listing that reads one is not listed. */
  revocationsUnread?: readonly string[];
}

export interface StoreApp {
  /** `<name>.<first 16 characters of the publisher key>`: the store's folder name, the same wherever the bundle moves. */
  slug: string;
  ref: string;
  name: string;
  title: string;
  tagline: string;
  description?: string;
  category?: string;
  developer?: string;
  publisher: string;
  /** The publisher key's first 16 characters in four groups, as the app's install screen shows it. */
  fingerprint: string;
  version: string;
  sequence: number;
  digest: string;
  /** Every permission the manifest asks for, in `APP_PERMISSIONS`' order with the internet last, as the page lists them. */
  permissions: AppPermission[];
  /** The Ghostly release it needs, as "1.2" or "1.4.1": its `runtime.host`, never before Apps (`APPS_RELEASE`). */
  release: string;
  /** As the manifest names them: a later client's name too, which the app accepts (WISP 1200 · Manifest). */
  clients: string[];
  view: AppViewMode;
  license: string;
  homepage?: string;
  repo?: string;
  support?: string;
  releaseNotes?: string;
  /** The URL the bundle verified from. */
  url: string;
  /**
   * The first URL holding the listed version that Apps, Add reads as pasted (`pastedAsIs`), as the page offers it under
   * "add it by its link"; none when every such URL has a query, a fragment or names no file.
   */
  link?: string;
  /** icon.png, a square PNG the bundle reader checked, when the bundle has one. */
  icon?: Uint8Array;
}

export type StoreView =
  | {
      ok: true;
      /** The key the index is signed by. */
      key: string;
      name: string;
      description?: string;
      sequence: number;
      /** Unix seconds. Past it the app still installs and says when the store was last updated. */
      expires: number;
      expired: boolean;
      apps: StoreApp[];
      /** Listings left out, and why: a bundle that did not verify, a removed or revoked version, revocations past what one read checks. */
      skipped: { ref: string; reason: string }[];
    }
  | { ok: false; reason: string };

export const slugOf = (ref: string) => `${ref.slice(53)}.${appRefPublisher(ref).slice(0, 16)}`;

/** Every permission the reader knows, as an app's page lists them: the internet last, the line about who can learn about the person. */
const PAGE_ORDER: readonly AppPermission[] = [...APP_PERMISSIONS.filter((p) => p !== "internet"), "internet"];

/** `runtime.host` (">=1.4", ">=1.4.1") as the release a page names, or Apps' own (1.2) when it is earlier. */
export function releaseOf(host: string): string {
  const release = host.replace(/^>=/, "");
  const full = release.split(".").length === 2 ? `${release}.0` : release;
  return versionAtLeast(full, APPS_RELEASE) ? release : APPS_RELEASE.replace(/\.0$/, "");
}

function revokedBy(revocations: SignedAppRevocation[], ref: string, digest: string, sequence: number): boolean {
  return revocations.some(({ statement }) =>
    statement.app === ref && ("digests" in statement ? statement.digests.includes(digest) : sequence <= statement.upTo),
  );
}

/**
 * Whether the index itself leaves a listing out, as the app does: a version it removed, or one its own `revoked`
 * revokes. Such a listing takes no place among the `STORE_LIMITS.apps` a page lists; scripts/sync-store.mjs asks the
 * same of the index it reads unchecked, so the build reads the bundles of the live listings up to that cap.
 */
export function leftOutByIndex(
  index: { removed: readonly { ref: string; digest: string }[]; revoked: SignedAppRevocation[] },
  listing: { ref: string; digest: string; sequence: number },
): "removed" | "revoked" | undefined {
  if (index.removed.some((r) => r.ref === listing.ref && r.digest === listing.digest)) return "removed";
  if (revokedBy(index.revoked, listing.ref, listing.digest, listing.sequence)) return "revoked";
  return undefined;
}

/**
 * The signature checks the publishers' `ghostly-revoke.json` files may take in one read of the store, each a
 * millisecond or so of the server's one thread: one publisher's (a full file the app accepts) and all of them. Past
 * either, a file not checked yet is not checked, and the listing that needs it is left out.
 */
export const REVOCATION_CHECKS = { publisher: APP_STATEMENT_LIMITS.revocations, all: 2 * APP_STATEMENT_LIMITS.revocations } as const;

/** What one read of the store keeps of the revocation files it checked, and the checks it has spent. */
interface RevocationReads {
  /** Each file's answer, by its URL and by the SHA-256 of its bytes. */
  files: Map<string, SignedAppRevocation[]>;
  /** Every revocation verified, by `appRevocationId`: one repeated, in a file or across files, is checked once. */
  checked: Set<string>;
  /** Signature checks spent, by publisher key. */
  spent: Map<string, number>;
  all: number;
}

/**
 * The signatures a file would have checked: its distinct revocations not verified yet, up to the first that is not one.
 * Read entry by entry as `readAppRevocations` reads it, so a file it refuses late (past 4096 entries, a broken tail)
 * counts the entries it verifies before that; one refused takes at least one.
 */
function checksOf(bytes: Uint8Array, checked: ReadonlySet<string>): number {
  const ids = new Set<string>();
  const entries = appRevocationsFileEntries(bytes);
  let next = entries.next();
  for (; !next.done; next = entries.next()) {
    const read = readCanonicalJson(next.value);
    const one = read.ok ? readAppRevocationShape(read.value) : read;
    if (!one.ok) return Math.max(1, ids.size);
    const id = appRevocationId(one.revocation);
    if (!checked.has(id)) ids.add(id);
  }
  return next.value ? Math.max(1, ids.size) : ids.size;
}

/**
 * Whether the publisher's own `ghostly-revoke.json` revokes this version, read where the app reads it before Install:
 * beside each URL of the listing and each `sources` URL of the verified manifest, on the app's hosts. Each file is read
 * with core's `readAppRevocations`, as the app reads it: one entry that does not verify refuses the whole file, and a
 * file that is not there or refused revokes nothing. One the build did not read or keep (`unread`), or over the app's
 * bound, may revoke it: "unchecked". `reads` keeps each file's answer for the read, by its URL and by the SHA-256 of
 * its bytes as the app keeps them: the same file at many URLs (a signature check per entry, up to 4096) is checked
 * once, not once per URL that serves it. `checked` holds each revocation that verified, so
 * the same entries in another order (other bytes) are not checked again either. A file over what is left of
 * `REVOCATION_CHECKS` is not checked: "unchecked", and that bound is spent, so the publisher's next files wait no more.
 */
function publisherRevoked(
  listing: { ref: string; digest: string; sequence: number; urls: string[] },
  sources: readonly string[] | undefined,
  revocations: Record<string, Uint8Array>,
  unread: ReadonlySet<string>,
  reads: RevocationReads,
): "revoked" | "unchecked" | undefined {
  const { files, checked, spent } = reads;
  const publisher = appRefPublisher(listing.ref);
  const urls = [...listing.urls.slice(0, STORE_LIMITS.urls), ...(sources ?? [])].filter(isStoreFetchUrl);
  const besides = new Set(urls.map((u) => besideUrl(u, "ghostly-revoke.json")));
  // A file the build could not read, or not keep, may revoke this version: it is not listed as if none did.
  for (const url of besides) {
    if (unread.has(url) || (revocations[url]?.length ?? 0) > STORE_LIMITS.revocationsBytes) return "unchecked";
  }
  for (const url of besides) {
    let held = files.get(url);
    if (held === undefined) {
      const bytes = revocations[url];
      held = [];
      if (bytes !== undefined) {
        const id = toBase64Url(sha256(bytes));
        const known = files.get(id);
        if (known !== undefined) held = known;
        else {
          const mine = spent.get(publisher) ?? 0;
          const left = Math.min(REVOCATION_CHECKS.publisher - mine, REVOCATION_CHECKS.all - reads.all);
          const cost = left > 0 ? checksOf(bytes, checked) : Infinity;
          if (cost > left) {
            spent.set(publisher, REVOCATION_CHECKS.publisher);
            if (REVOCATION_CHECKS.all - reads.all <= REVOCATION_CHECKS.publisher - mine) reads.all = REVOCATION_CHECKS.all;
            return "unchecked";
          }
          spent.set(publisher, mine + cost);
          reads.all += cost;
          const read = readAppRevocations(bytes, checked);
          if (read.ok) held = read.revocations;
          files.set(id, held);
        }
      }
      files.set(url, held);
    }
    if (revokedBy(held, listing.ref, listing.digest, listing.sequence)) return "revoked";
  }
  return undefined;
}

/**
 * The bundle of the very version a listing names (reference, digest, sequence), from the first of its URLs that holds
 * it, tried in the order the app tries them (`listingUrls` in packages/browser/src/engine/apps.ts): a jsDelivr copy
 * first, as it names a commit, where a raw `HEAD` the page would offer to add by its link moves on to versions the store
 * has not reviewed. A URL that was not read, does not verify, or holds another version (the store's repository moved on
 * while the site was built) gives way to the next. Unlike an install from a card, a newer
 * version than the listing's is not shown: the store lists the version it reviewed, and an app from the store updates
 * only to that. `link` is the first URL in that order that holds the version and Apps, Add reads as pasted.
 */
function listedBundle(
  listing: { ref: string; digest: string; sequence: number; urls: string[] },
  bundles: Record<string, Uint8Array>,
): { ok: true; url: string; link?: string; bundle: AppBundle } | { ok: false; reason: string } {
  let reason = "not-fetched";
  let found: { ok: true; url: string; link?: string; bundle: AppBundle } | undefined;
  const urls = listing.urls.slice(0, STORE_LIMITS.urls);
  const pinned = (u: string) => isStoreFetchUrl(u) && new URL(u).hostname.toLowerCase() === "cdn.jsdelivr.net";
  for (const url of [...urls.filter(pinned), ...urls.filter((u) => !pinned(u))]) {
    if (found && !pastedAsIs(url)) continue;
    const bytes = isStoreFetchUrl(url) ? bundles[url] : undefined;
    if (bytes === undefined) continue;
    if (bytes.length > STORE_LIMITS.bundleBytes) {
      reason = "too-large";
      continue;
    }
    const read = readAppBundle(bytes);
    if (!read.ok) {
      reason = read.reason;
      continue;
    }
    const { manifest, digest } = read.bundle;
    if (digest !== listing.digest) reason = "digest";
    else if (appRef(manifest.publisher, manifest.name) !== listing.ref) reason = "ref";
    else if (manifest.sequence !== listing.sequence) reason = "sequence";
    else {
      found ??= { ok: true, url, bundle: read.bundle };
      if (pastedAsIs(url)) return { ...found, link: url };
    }
  }
  return found ?? { ok: false, reason };
}

/**
 * Checks the index (size, canonical JSON, fields, the signature by `key`, revocations, `expires` at `now` seconds), then
 * each listing's bundle (`listedBundle`). A removed or revoked version is left out, as the app leaves it out: revoked by
 * the index's own `revoked`, or by its publisher's `ghostly-revoke.json` (`publisherRevoked`).
 */
export function readStore(bytes: StoreBytes, now: number, key: string): StoreView {
  if (bytes.index.length > STORE_LIMITS.indexBytes) return { ok: false, reason: "too-large" };
  if (bytes.sig.length > STORE_LIMITS.sigBytes) return { ok: false, reason: "bad-signature-statement" };
  const read = readAppStore(bytes.index, bytes.sig, now, key);
  if (!read.ok) return { ok: false, reason: read.reason };
  const { index, expired } = read.store;
  const apps: StoreApp[] = [];
  const skipped: { ref: string; reason: string }[] = [];
  const revocationReads: RevocationReads = { files: new Map(), checked: new Set(), spent: new Map(), all: 0 };
  const unread = new Set(bytes.revocationsUnread ?? []);
  for (const listing of index.apps) {
    const skip = (reason: string) => skipped.push({ ref: listing.ref, reason });
    if (apps.length >= STORE_LIMITS.apps) {
      skip("over-limit");
      continue;
    }
    const leftOut = leftOutByIndex(index, listing);
    if (leftOut) {
      skip(leftOut);
      continue;
    }
    const found = listedBundle(listing, bytes.bundles);
    if (!found.ok) {
      skip(found.reason);
      continue;
    }
    const { url, link, bundle } = found;
    const { manifest, digest, files } = bundle;
    const revoked = publisherRevoked(listing, manifest.sources, bytes.revocations ?? {}, unread, revocationReads);
    if (revoked) {
      skip(revoked === "revoked" ? "revoked" : "revocations-unchecked");
      continue;
    }
    const icon = files.get(APP_ICON_PATH);
    apps.push({
      slug: slugOf(listing.ref),
      ref: listing.ref,
      name: manifest.name,
      // The store's words lead, as in the app's store list; the bundle's are the publisher's own.
      title: listing.title,
      tagline: listing.tagline,
      ...(manifest.description !== undefined && { description: manifest.description }),
      ...(listing.category !== undefined && { category: listing.category }),
      ...(listing.developer !== undefined && { developer: listing.developer }),
      publisher: manifest.publisher,
      fingerprint: appFingerprint(manifest.publisher),
      version: manifest.version,
      sequence: manifest.sequence,
      digest,
      permissions: PAGE_ORDER.filter((p) => manifest.permissions.includes(p)),
      release: releaseOf(manifest.runtime.host),
      clients: [...manifest.runtime.clients],
      view: appViewOf(manifest),
      license: manifest.license,
      ...(manifest.homepage !== undefined && { homepage: manifest.homepage }),
      ...(listing.repo !== undefined && { repo: listing.repo }),
      ...((listing.support ?? manifest.support) !== undefined && { support: listing.support ?? manifest.support }),
      ...(manifest.releaseNotes !== undefined && { releaseNotes: manifest.releaseNotes }),
      url,
      ...(link !== undefined && { link }),
      ...(icon && { icon: icon.slice() }),
    });
  }
  return {
    ok: true,
    key: index.key,
    name: index.name,
    ...(index.description !== undefined && { description: index.description }),
    sequence: index.sequence,
    expires: index.expires,
    expired,
    apps,
    skipped,
  };
}
