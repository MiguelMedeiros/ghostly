// The official store's bytes for the /apps pages, read once when the site is built (npm run sync:references, so
// predev and prebuild too): the signed index `ghostly-store.json`, its `ghostly-store.sig`, and each listing's bundle
// from each of its URLs (at most 4, as core's index reader allows) on a host the app reads from, so a URL that holds
// another version than the listed one leaves the next to show it (every listing's first URLs before any listing's
// mirrors, bundleOrder, so all of them share one byte budget; another version's bytes are not kept, and take none of
// it). Then each publisher's own `ghostly-revoke.json`, beside each of those URLs and beside each `sources` URL its
// bundles' manifests name, as the app reads them before Install (packages/browser/src/engine/apps.ts, readRevocations):
// a version its publisher revoked is left out before the store copies the revocation into its index. Nothing is
// checked here: lib/storeRead.ts verifies all of it with the app's own readers (lib/store-core) when a page renders,
// and shows only what passes. The index is read unchecked only to know which URLs to read, within the app's bounds.
// Readers never call GitHub: the site serves what it read, icons included.
//
// Writes lib/store-snapshot.json (not committed): `revocations` holds each revocation file read, by its own URL (an
// older snapshot has none, which revokes nothing). The bundles read are those of the listings the index neither removed
// nor revokes, up to the LIMITS.apps a page lists. A bundle whose bytes another URL already holds
// is kept once: `sameAs` names that URL, and the bytes count against the budget once. A read that fails for a reason
// that may pass is tried twice more (RETRY_DELAYS_MS). A failed read does not fail the build unless GHOSTLY_STORE_REQUIRED
// is set (the site's Dockerfile sets it, so a production image never ships an empty /apps): the snapshot then says why,
// and the pages say the store could not be read. Required, the build also stops on a store it read whose pages would
// list nothing: an index that does not verify against its `.sig` (lib/storeRead.ts checks it, with the key the app
// holds), or listings none of whose bundles were read or verify.
//
//   GHOSTLY_STORE_FIXTURE=1 npm run sync:references     # the committed test store (e2e/fixtures/store), no network
//   GHOSTLY_STORE_REQUIRED=1 npm run sync:references    # fail when the official store cannot be read (0 or empty: don't)
//
// CI sets GHOSTLY_STORE_FIXTURE, so its builds never ask GitHub. The fixture's README says how it was made.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const site = fileURLToPath(new URL("../", import.meta.url));
const out = resolve(site, "lib", "store-snapshot.json");

let hooked = false;
/**
 * lib/storeRead.ts, as Node runs it: its TypeScript imports its neighbours without `.ts`, as the bundler reads them
 * (scripts/app-description.test.mjs does the same). Loaded only to read the official store, never the test store.
 */
async function storeRead() {
  if (!hooked) {
    hooked = true;
    registerHooks({
      resolve: (specifier, context, next) => {
        const found = specifier.startsWith(".") && !specifier.endsWith(".ts") && context.parentURL?.endsWith(".ts") ? next(`${specifier}.ts`, context) : next(specifier, context);
        return found.url.endsWith(".ts") ? { ...found, format: "module-typescript" } : found;
      },
    });
  }
  return import(pathToFileURL(resolve(site, "lib", "storeRead.ts")).href);
}

/** As lib/storeRead.ts holds them (packages/core/test/websiteStore.test.ts keeps the two the same). */
export const STORE_URL = "https://raw.githubusercontent.com/MiguelMedeiros/ghostly-store/HEAD/ghostly-store.json";
export const STORE_HOSTS = ["raw.githubusercontent.com", "cdn.jsdelivr.net"];
export const LIMITS = {
  indexBytes: 4 * 1024 * 1024, sigBytes: 1024, bundleBytes: 16 * 1024 * 1024, apps: 200, urls: 4, totalBytes: 64 * 1024 * 1024,
  /**
   * One `ghostly-revoke.json`, as the app bounds it (appFetch.ts), and every one the listings of one publisher read: a
   * bound of each, so one publisher's files never leave another's unread (a file not kept revokes nothing). All of them
   * together stay under `revocationsTotalBytes`, an even share each (the snapshot is one JSON string the build imports).
   */
  revocationsBytes: 16 * 1024 * 1024, revocationsPublisherBytes: 64 * 1024 * 1024, revocationsTotalBytes: 64 * 1024 * 1024,
  /** The `sources` one manifest may name (core's appBundle.ts). */
  sources: 8,
};
const TIMEOUT_MS = 15_000;
/**
 * The waits before a read's second and third tries. A blip (no answer, a timeout, a 5xx, 408 or 429) is tried again; a
 * 404, another refusal or an answer over the bound is final. Offline, the build waits these before it says so.
 */
export const RETRY_DELAYS_MS = [1_000, 2_000];

export const FIXTURE_DIR = resolve(site, "e2e", "fixtures", "store");

const isFetchUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.port === "" && !url.username && !url.password && STORE_HOSTS.includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
};

/**
 * A read, tried again after each of `delays` while it fails for a reason that may pass (see RETRY_DELAYS_MS). Each try
 * has its own timeout. The last try's error is the read's.
 */
async function read(url, limit, fetcher = fetch, delays = RETRY_DELAYS_MS) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await readOnce(url, limit, fetcher);
    } catch (error) {
      if (error?.final || attempt >= delays.length) throw error;
      await new Promise((done) => setTimeout(done, delays[attempt]));
    }
  }
}

const final = (error) => Object.assign(error, { final: true });

/** One read, as the app makes it: no redirect, no cookie, no referrer, at most `limit` bytes. */
async function readOnce(url, limit, fetcher) {
  if (!isFetchUrl(url)) throw final(new Error(`not a store host: ${url}`));
  const res = await fetcher(url, { redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) throw final(Object.assign(new Error(`${url}: HTTP 404`), { missing: true }));
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    const error = new Error(`${url}: HTTP ${res.status}`);
    throw res.status >= 500 || res.status === 408 || res.status === 429 ? error : final(error);
  }
  const tooLarge = () => final(new Error(`${url}: larger than ${limit} bytes`));
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > limit) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return new Uint8Array();
  // A body with no length (or one fetch unpacks) is read only up to the limit, not whole and then refused.
  const chunks = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

/** How many reads the build makes at once. */
const READS_AT_ONCE = 8;

/**
 * Reads `urls`, at most READS_AT_ONCE at a time, and hands each to `take(url, bytes, error)` in the list's order, so the
 * byte budgets `take` keeps and the problems it writes come out as one read at a time gives them. A read starts only
 * when the one READS_AT_ONCE places before it was taken: no more than READS_AT_ONCE answers are held at once.
 */
async function readInOrder(urls, get, take) {
  const settle = (url) => get(url).then((bytes) => ({ bytes }), (error) => ({ error }));
  const pending = [];
  let next = 0;
  for (let taken = 0; taken < urls.length; taken++) {
    while (next < urls.length && pending.length < READS_AT_ONCE) pending.push(settle(urls[next++]));
    const { bytes, error } = await pending.shift();
    await take(urls[taken], bytes, error);
  }
}

const b64 = (bytes) => Buffer.from(bytes).toString("base64");

/** A file beside another, as the app names it (packages/browser/src/engine/appFetch.ts, besideUrl). */
export function besideUrl(url, name) {
  const target = new URL(url);
  target.search = "";
  target.hash = "";
  return new URL(name, target).href;
}

const MAGIC = "GHOSTLYAPP1";

/**
 * The `sources` a bundle's manifest names, read unchecked (only to know which revocation files to read: lib/storeRead.ts
 * takes them from the bundle it verified): "GHOSTLYAPP1", a 32-bit big-endian length, then the manifest's JSON.
 */
export function manifestSources(bytes) {
  try {
    if (bytes.length < MAGIC.length + 4 || Buffer.from(bytes.subarray(0, MAGIC.length)).toString("latin1") !== MAGIC) return [];
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(MAGIC.length);
    const start = MAGIC.length + 4;
    if (start + length > bytes.length) return [];
    const sources = JSON.parse(Buffer.from(bytes.subarray(start, start + length)).toString("utf8"))?.sources;
    return Array.isArray(sources) ? sources.slice(0, LIMITS.sources).filter((u) => typeof u === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The digest of a bundle's version, as core's appDigest names it (SHA-256 of the manifest's bytes, base64url), read
 * unchecked; null when the bundle has no manifest to hash.
 */
export function manifestDigest(bytes) {
  if (bytes.length < MAGIC.length + 4 || Buffer.from(bytes.subarray(0, MAGIC.length)).toString("latin1") !== MAGIC) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(MAGIC.length);
  const start = MAGIC.length + 4;
  if (start + length > bytes.length) return null;
  return createHash("sha256").update(bytes.subarray(start, start + length)).digest("base64url");
}

/** Where the app reads a listing's revocations: beside each of its URLs and each source its bundles name, on the app's hosts. */
export function revocationUrls(listing, bundles) {
  const urls = listing.urls.filter((u) => typeof u === "string" && isFetchUrl(u));
  const sources = urls.flatMap((u) => (bundles.has(u) ? manifestSources(bundles.get(u)) : []));
  return [...new Set([...urls, ...sources].filter(isFetchUrl).map((u) => besideUrl(u, "ghostly-revoke.json")))];
}

/**
 * The bundle URLs in the order their bytes take the budget: each listing's URLs in the order lib/storeRead.ts tries them
 * (its jsDelivr copies before its raw `HEAD`: a copy names a commit, where `HEAD` moves on after review), and every
 * listing's first before any listing's second. So one listing's mirrors, however large they turn, never leave a listing
 * after it with none of its URLs read: what is over the budget is a later mirror.
 */
function bundleOrder(listings) {
  const pinned = (u) => new URL(u).hostname.toLowerCase() === "cdn.jsdelivr.net";
  const tried = listings.map((listing) => {
    const urls = listing.urls.filter((u) => typeof u === "string" && isFetchUrl(u));
    return [...urls.filter(pinned), ...urls.filter((u) => !pinned(u))];
  });
  const order = new Set();
  for (let rank = 0; rank < LIMITS.urls; rank++) for (const urls of tried) if (rank < urls.length) order.add(urls[rank]);
  return [...order];
}

/**
 * The listings of an index, read unchecked, whose bundles the build reads: as the page lists them, a version the index
 * removed or revokes takes no place among the LIMITS.apps it shows (lib/storeRead.ts asks the same, `leftOutByIndex`).
 * A listing the question cannot be asked of counts: the index will not verify.
 */
async function liveListings(parsed) {
  const { leftOutByIndex } = await storeRead();
  const apps = Array.isArray(parsed?.apps) ? parsed.apps : [];
  const left = { removed: Array.isArray(parsed?.removed) ? parsed.removed : [], revoked: Array.isArray(parsed?.revoked) ? parsed.revoked : [] };
  const live = (listing) => {
    try {
      return !leftOutByIndex(left, listing);
    } catch {
      return true;
    }
  };
  return apps.filter(live).slice(0, LIMITS.apps);
}

/**
 * Reads the official store and everything its pages show, with `fetcher` (the network's `fetch` unless a test gives its
 * own), each read tried again after each of `retryDelays` (RETRY_DELAYS_MS). A revocation file that is not there is no
 * problem: most publishers have none. One read otherwise and not kept is named in `revocationsUnread`.
 */
export async function fromStore(fetcher = fetch, { retryDelays = RETRY_DELAYS_MS } = {}) {
  const get = (url, limit) => read(url, limit, fetcher, retryDelays);
  const index = await get(STORE_URL, LIMITS.indexBytes);
  const sig = await get(STORE_URL.replace(/\.json$/, ".sig"), LIMITS.sigBytes);
  // Only to know which URLs to read: lib/storeRead.ts checks the index for real before it trusts any of it.
  const parsed = JSON.parse(Buffer.from(index).toString("utf8"));
  const apps = Array.isArray(parsed?.apps) ? parsed.apps : [];
  const listings = await liveListings(parsed);
  const bundles = {};
  const revocations = {};
  const problems = [];
  // The index reader refuses a listing with more URLs than core allows, and with it the whole index: read no bundle.
  if (apps.some((l) => !Array.isArray(l?.urls) || l.urls.length > LIMITS.urls)) {
    problems.push(`a listing has no URLs or more than ${LIMITS.urls}: the index will not verify`);
    return { source: "store", index: b64(index), sig: b64(sig), bundles, revocations, problems };
  }
  const sameAs = {};
  const readBundles = new Map();
  // The URL that holds each kept bundle's bytes first, by their hash: a mirror of them is kept as that URL, for nothing.
  const kept = new Map();
  // The digests the listings that name each URL list: bytes of no such version lib/storeRead.ts refuses (`digest`), so
  // the build does not keep them, and they take nothing from the budget a later listing's URL may need.
  const listed = new Map();
  for (const listing of listings) {
    if (typeof listing.digest !== "string") continue;
    for (const url of listing.urls) listed.set(url, (listed.get(url) ?? new Set()).add(listing.digest));
  }
  let total = index.length + sig.length;
  await readInOrder(bundleOrder(listings), (url) => get(url, LIMITS.bundleBytes), (url, bytes, error) => {
    try {
      if (error) throw error;
      const hash = createHash("sha256").update(bytes).digest("hex");
      const first = kept.get(hash);
      if (first !== undefined) {
        sameAs[url] = first;
        readBundles.set(url, readBundles.get(first));
        return;
      }
      const digests = listed.get(url);
      if (digests && !digests.has(manifestDigest(bytes))) throw new Error(`${url}: not the version its listing names`);
      if (total + bytes.length > LIMITS.totalBytes) throw new Error(`${url}: over the ${LIMITS.totalBytes} bytes all bundles may take`);
      total += bytes.length;
      bundles[url] = b64(bytes);
      readBundles.set(url, bytes);
      kept.set(hash, url);
    } catch (error) {
      problems.push(String(error?.message ?? error));
    }
  });
  // By publisher (the reference's key, as core's appRefPublisher reads it): the URLs its listings read, and their bytes.
  const publishers = new Map();
  const failed = new Set();
  const keyOf = (listing) => (typeof listing.ref === "string" ? listing.ref.slice(0, 52) : "");
  for (const listing of listings) publishers.set(keyOf(listing), { urls: new Set(), bytes: 0 });
  const share = Math.min(LIMITS.revocationsPublisherBytes, Math.floor(LIMITS.revocationsTotalBytes / Math.max(1, publishers.size)));
  // Each publisher's files in its listings' order; a file read once, then judged for every publisher that reads it.
  const uses = [];
  for (const listing of listings) {
    const publisher = publishers.get(keyOf(listing));
    for (const url of revocationUrls(listing, readBundles)) {
      if (publisher.urls.has(url)) continue;
      publisher.urls.add(url);
      uses.push({ publisher, url });
    }
  }
  const lastUse = new Map(uses.map(({ url }, i) => [url, i]));
  const answers = new Map();
  let judged = 0;
  const missing = new Set();
  const judge = ({ publisher, url }, { bytes, error }) => {
    if (error) {
      if (error?.missing) missing.add(url);
      else if (!failed.has(url)) problems.push(String(error?.message ?? error));
      failed.add(url);
      return;
    }
    // Over this publisher's bound, the file is not kept for it; another publisher whose listings read it still may.
    if (publisher.bytes + bytes.length > share) {
      problems.push(`${url}: over the ${share} bytes one publisher's revocation files may take`);
      return;
    }
    publisher.bytes += bytes.length;
    revocations[url] = b64(bytes);
  };
  // A file's first use comes in the order its read does, so every use before the next unread file can be judged now.
  await readInOrder([...new Set(uses.map(({ url }) => url))], (url) => get(url, LIMITS.revocationsBytes), async (url, bytes, error) => {
    answers.set(url, { bytes, error });
    for (; judged < uses.length && answers.has(uses[judged].url); judged++) {
      const use = uses[judged];
      // A file no publisher kept is not held for a later one (that would hold every file read): it is read again.
      const answer = answers.get(use.url) ?? (await get(use.url, LIMITS.revocationsBytes).then((bytes) => ({ bytes }), (error) => ({ error })));
      judge(use, answer);
      if (lastUse.get(use.url) === judged) answers.delete(use.url);
      else answers.set(use.url, answer.bytes && revocations[use.url] === undefined ? null : answer);
    }
  });
  // A file that is not there revokes nothing; one that did not answer, or that no publisher's share kept, may: the pages
  // leave out the listings that read it (lib/storeRead.ts), as they cannot say it revokes nothing.
  const revocationsUnread = [...new Set(uses.map(({ url }) => url))].filter((url) => revocations[url] === undefined && !missing.has(url));
  return { source: "store", index: b64(index), sig: b64(sig), bundles, sameAs, revocations, revocationsUnread, problems };
}

function fromFixture(dir) {
  const meta = JSON.parse(readFileSync(resolve(dir, "fixture.json"), "utf8"));
  const bundles = Object.fromEntries(Object.entries(meta.bundles).map(([url, file]) => [url, b64(readFileSync(resolve(dir, file)))]));
  const revocations = Object.fromEntries(Object.entries(meta.revocations ?? {}).map(([url, file]) => [url, b64(readFileSync(resolve(dir, file)))]));
  return {
    source: "fixture",
    key: meta.key,
    now: meta.now,
    index: b64(readFileSync(resolve(dir, "ghostly-store.json"))),
    sig: b64(readFileSync(resolve(dir, "ghostly-store.sig"))),
    bundles,
    revocations,
    problems: [],
  };
}

/** GHOSTLY_STORE_REQUIRED, set to anything but empty or `0` (the image sets 1; `--build-arg GHOSTLY_STORE_REQUIRED=0` lifts it). */
export const storeRequired = (env) => Boolean(env.GHOSTLY_STORE_REQUIRED) && env.GHOSTLY_STORE_REQUIRED !== "0";

/**
 * Why the /apps pages would list nothing from the store the build read, or undefined: a store that requires it stops
 * there. The index and its `.sig` checked as lib/storeRead.ts checks them when a page renders (its `readStore`, the key
 * the app holds), so an index the CDN serves newer or older than its signature stops the build, as does a read whose
 * listings got none of their bundles.
 */
async function emptied(snapshot, count, { key, now }) {
  const { STORE_KEY, readStore } = await storeRead();
  const bytes = (b64) => new Uint8Array(Buffer.from(b64, "base64"));
  const bundles = Object.fromEntries(Object.entries(snapshot.bundles).map(([url, b]) => [url, bytes(b)]));
  for (const [url, first] of Object.entries(snapshot.sameAs ?? {})) if (bundles[first]) bundles[url] = bundles[first];
  const revocations = Object.fromEntries(Object.entries(snapshot.revocations).map(([url, b]) => [url, bytes(b)]));
  const view = readStore({ index: bytes(snapshot.index), sig: bytes(snapshot.sig), bundles, revocations }, now, key ?? STORE_KEY);
  if (!view.ok) return `the index does not verify (${view.reason})`;
  const listed = (await liveListings(JSON.parse(Buffer.from(snapshot.index, "base64").toString("utf8")))).length;
  if (listed > 0 && count === 0) return `none of the bundles of its ${listed} listings read`;
  if (view.apps.length === 0 && listed > 0) {
    return `none of its ${listed} listings verifies (${[...new Set(view.skipped.map((s) => s.reason))].join(", ")})`;
  }
  return undefined;
}

/**
 * Reads the store (or the fixture GHOSTLY_STORE_FIXTURE names), writes the snapshot to `out` and says what it read.
 * Returns the exit code: 1 when GHOSTLY_STORE_REQUIRED is set and the store could not be read, or was read and the
 * pages would list none of it (`emptied`), so the build stops. `key` and `now` stand in for the key the app holds and
 * the clock, for a test that serves a store signed by its own key.
 */
export async function sync({ env = process.env, out: file = out, fetcher = fetch, retryDelays = RETRY_DELAYS_MS, log = console, key, now = Math.floor(Date.now() / 1000) } = {}) {
  const fixture = env.GHOSTLY_STORE_FIXTURE;
  let snapshot;
  try {
    snapshot = fixture ? fromFixture(fixture === "1" ? FIXTURE_DIR : resolve(fixture)) : await fromStore(fetcher, { retryDelays });
  } catch (error) {
    snapshot = { source: "none", error: String(error?.message ?? error), bundles: {}, revocations: {}, problems: [] };
  }
  writeFileSync(file, JSON.stringify({ readAt: new Date().toISOString(), ...snapshot }) + "\n");
  const count = Object.keys(snapshot.bundles).length + Object.keys(snapshot.sameAs ?? {}).length;
  if (snapshot.source === "none" && storeRequired(env)) {
    log.error(`The store: not read (${snapshot.error}), and GHOSTLY_STORE_REQUIRED is set: the build stops, so no site ships with an empty /apps.`);
    return 1;
  }
  if (snapshot.source === "none") log.warn(`The store: not read (${snapshot.error}). The /apps pages will say so.`);
  else {
    const revoke = Object.keys(snapshot.revocations).length;
    log.log(`The store: index, ${count} bundle${count === 1 ? "" : "s"} and ${revoke} revocation file${revoke === 1 ? "" : "s"} read from the ${snapshot.source}.`);
  }
  for (const problem of snapshot.problems) log.warn(`The store: ${problem}`);
  if (snapshot.source === "store" && storeRequired(env)) {
    const why = await emptied(snapshot, count, { key, now });
    if (why) {
      log.error(`The store: read, but ${why}, and GHOSTLY_STORE_REQUIRED is set: the build stops, so no site ships with an empty /apps.`);
      return 1;
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await sync();
