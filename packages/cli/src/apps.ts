import { createHash, createPrivateKey, generateKeyPairSync } from "node:crypto";
import { closeSync, existsSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { wordlist as englishWords } from "@scure/bip39/wordlists/english.js";
import {
  APP_BUNDLE_LIMITS, APP_PREFIXES, appFingerprint, appRef, appRevocationFor, appStoreDecision, assembleAppBundle, canonicalJson, canonicalJsonBytes,
  APP_STATEMENT_LIMITS, APP_STORE_LIMITS, checkAppManifest, checkAppRevokeStatement, checkAppStoreIndex, fromBase64Url, isAppHash, isAppLine, isAppUrl, readAppBundle,
  readAppRevocations, readAppStore, repeatedJsonKey, seedSigner, setAppSignatureFastPath, signAppObject, signAppRevocation, signAppStore, toBase64Url, toZ32, type AppBundle,
  type AppManifest, type AppRevokeStatement, type AppVersion, type AppStoreIndex, type AppStoreReading, type SignedAppRevocation, type Signer,
} from "@ghostly/core";
import { APP_FETCH_HOSTS, APP_FETCH_LIMITS, isAppFetchUrl } from "@ghostly/browser/engine/appFetch";
import { templateManifest, templatePage, templateReadme } from "./appTemplate";
import { CliError, localFileError, shownValue } from "./errors";
import { findSecret, guardText } from "./secretGuard";
import { shellPath } from "./shellWord";
import { nativeEd25519 } from "./nativeEd25519";
import { ghostlyHome, userPath } from "./profiles";

/*
 * The publisher tools of WISP 1200 (Apps · Publishing): `app init` writes a folder to start from, `app publish` bundles
 * and signs a folder, `app verify` checks a bundle as a client would, `store sign` signs a store index. They run here, on files: no profile, no daemon, no
 * network but the one read `app verify` makes of a URL.
 *
 * Keys. A publisher key and a store key are Ed25519 keys of their own, never a profile's (WISP 1200 · Publisher
 * identity). Each lives in a file the command names with `--key`: a PKCS #8 PEM block (what `openssl genpkey -algorithm
 * ed25519` writes, so secret scanners know it for a private key), after one line that says which kind it is. The file
 * is made owner-only (0600) when a command makes it, and refused when anyone else may read it. A key is never printed:
 * only its public key and fingerprint are.
 */

export const APP_SOURCE = "ghostly-app.json";
export const APP_BUNDLE_FILE = "app.ghostlyapp";
export const APP_REVOKE_FILE = "ghostly-revoke.json";
export const STORE_INDEX_FILE = "ghostly-store.json";
export const STORE_SIG_FILE = "ghostly-store.sig";

// Every signature the publisher tools check (bundles, revocation lists, store indexes) goes through Node's Ed25519 first.
setAppSignatureFastPath(nativeEd25519);

/** How long `app verify` waits for a URL, its redirects included, and how many redirects it follows (each checked as the first). */
const FETCH_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;

// ---------- keys ----------

export type KeyKind = "publisher" | "store";

const KEY_HEADER: Record<KeyKind, string> = {
  publisher: "Ghostly publisher key (WISP 1200). Secret: never share or commit it. Back it up: an app signed with it is updated only with it.",
  store: "Ghostly store key (WISP 1200). Secret: keep it offline, never share or commit it. Back it up: a store is its key.",
};
const PEM = /-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END PRIVATE KEY-----/;

/** `pem`: a key made by this run, written to its file by `saveKey` only once every check passed. */
export interface LoadedKey { signer: Signer; key: string; created: boolean; pem?: string }

/**
 * Refuses a key file that is not a plain file of this user's, and gives its mode. Whether anyone else may read or write
 * it (`openToOthers`) is asked once `readKey` knows what it holds: a public key is no secret, so its mode is no reason
 * to refuse it.
 */
function checkKeyFile(path: string): number {
  const info = statSync(path);
  if (!info.isFile()) throw new CliError("bad_request", `${path} is not a file: --key names a key file`);
  if (process.platform === "win32") return info.mode;
  if (process.getuid && info.uid !== process.getuid()) throw new CliError("refused", `${path} is not this user's: a key file must be yours alone`);
  return info.mode;
}

/** True when anyone else may read or write a key file (never on Windows, whose modes do not say it). */
const openToOthers = (mode: number): boolean => process.platform !== "win32" && (mode & 0o077) !== 0;

/**
 * Files a --key is often given by mistake, told apart so the refusal names them: a public key (an OpenSSH line such as
 * an id_ed25519.pub holds, or a PEM or SSH2 public key block), and an OpenSSH private key (what ssh-keygen writes).
 */
const PUBLIC_KEY = /^(?:(?:ssh|ecdsa-sha2|sk-ssh|sk-ecdsa-sha2)-[\w@.-]+ AAAA|-----BEGIN (?:RSA )?PUBLIC KEY-----|---- BEGIN SSH2 PUBLIC KEY ----)/m;
const OPENSSH_KEY = /^-----BEGIN OPENSSH PRIVATE KEY-----/m;
/** Any private key block, read or not (an encrypted PKCS #8, a PKCS #1 RSA or an EC key too): a file with one is no public key. */
const ANY_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

/** Reads a key file: the PEM block, an Ed25519 key, and the kind its first line names (when it names one). */
function readKey(path: string, kind: KeyKind): LoadedKey {
  const mode = checkKeyFile(path);
  const text = readFileSync(path, "utf8");
  const block = PEM.exec(text);
  const openSsh = OPENSSH_KEY.test(text);
  // Before, an id_ed25519.pub was refused as a key others may read, and after the chmod as holding no private key:
  // `bad_request` whatever its mode, the wrong file given, as any other file that holds no private key. A file with a
  // private key block of any kind next to the public one is no public key: readable by others, it is still refused.
  if (!ANY_PRIVATE_KEY.test(text) && PUBLIC_KEY.test(text)) {
    throw new CliError("bad_request", `${path} is a public key, not a private one: --key names a ${kind} key file (an Ed25519 key in a PEM "PRIVATE KEY" block). Name a new path and ghostly makes one`);
  }
  if (openToOthers(mode)) {
    throw new CliError("refused", `${path} may be read by others (mode ${(mode & 0o777).toString(8)}): run chmod 600 ${path}, and think whether the key was seen`);
  }
  const other: KeyKind = kind === "publisher" ? "store" : "publisher";
  if (text.startsWith(`Ghostly ${other} key`)) {
    throw new CliError("refused", `${path} is a ${other} key: ${kind === "publisher" ? "a store key never signs an app or its revocations" : "a publisher key never signs a store index"} (WISP 1200 · Stores)`);
  }
  let seed: Uint8Array | undefined;
  if (block) {
    try {
      const key = createPrivateKey(block[0]);
      const d = key.asymmetricKeyType === "ed25519" ? key.export({ format: "jwk" }).d : undefined;
      if (d) seed = fromBase64Url(d);
    } catch { /* said below, without the file's text */ }
  }
  if (!block && openSsh) {
    throw new CliError("bad_request", `${path} is an OpenSSH private key (as ssh-keygen writes), which ghostly does not read: a ${kind} key is a key of its own. Name a new path with --key and ghostly makes one, or give an Ed25519 key in a PEM "PRIVATE KEY" block (openssl genpkey -algorithm ed25519)`);
  }
  if (!seed || seed.length !== 32) throw new CliError("bad_request", `${path} holds no Ed25519 private key (a PEM "PRIVATE KEY" block, as openssl genpkey -algorithm ed25519 writes)`);
  const signer = seedSigner(seed);
  return { signer, key: toZ32(signer.publicKey), created: false };
}

/**
 * Makes a key in memory: its file is written by `saveKey`, right before the bundle or index it signs. A run refused
 * after this step leaves no key file, which the next run would read as an existing key and never say to back up.
 */
function makeKey(kind: KeyKind): LoadedKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  const signer = seedSigner(fromBase64Url(privateKey.export({ format: "jwk" }).d!));
  return { signer, key: toZ32(signer.publicKey), created: true, pem: `${KEY_HEADER[kind]}\n${privateKey.export({ type: "pkcs8", format: "pem" }) as string}` };
}

/**
 * A --key that is a symbolic link to nothing (a key on a drive that is not mounted) or a ring of links: `existsSync`
 * follows the link and says no, so the run makes a key, which is never written over the link. Before, Node's raw
 * "EEXIST: file already exists" when it was written, as `engine`. `not_found` (exit 3), as `localFileError` names a
 * path that leads nowhere (ENOENT, ELOOP); checked before the key is read or made, so it also comes before the "No key
 * file" of a run that follows a bundle or an index.
 */
function refuseKeyLink(path: string): void {
  let target: string;
  try {
    if (!lstatSync(path).isSymbolicLink()) return;
    target = resolve(dirname(path), readlinkSync(path));
  } catch { return; } // nothing there: the key is made at the path
  let code: unknown;
  try { statSync(path); return; } catch (error) { code = (error as { code?: unknown }).code; }
  if (code === "ELOOP") throw new CliError("not_found", `${path} is a symbolic link whose links go round in a loop (to ${target}): no key was made. Fix the link, or name another --key`);
  if (code === "ENOENT" || code === "ENOTDIR") {
    throw new CliError("not_found", `${path} is a symbolic link to ${target}, which is not there (a drive that is not mounted?): no key was made. Make the link's target reachable, or name another --key`);
  }
}

/** Writes a key this run made: owner-only from the start, never over a file that is there. */
function saveKey(path: string, key: LoadedKey): void {
  if (!key.pem) return;
  refuseKeyLink(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "wx", 0o600);
  try { writeSync(fd, key.pem); } finally { closeSync(fd); }
}

/**
 * Saves the key, then writes what it signs: the key first, so nothing it signed is ever on disk without it. A write
 * that fails (a folder it may not write) takes back the key this run made, which nothing signed by it needs: kept,
 * the next run read it as an existing key and never said to back it up.
 */
function saveKeyThen(path: string, key: LoadedKey, write: () => void): void {
  saveKey(path, key);
  try { write(); } catch (error) {
    if (key.pem) rmSync(path, { force: true });
    throw error;
  }
}

/** What the person is told on stderr when a key was made: where, which, and to back it up. Never the key. */
function madeKeyNote(path: string, kind: KeyKind, key: string): string {
  return kind === "publisher"
    ? `new publisher key written to ${path}; back it up (${appFingerprint(key)}: an app is updated only with the key that signed it, and phase 1 has no recovery)`
    : `new store key written to ${path}; back it up and keep it offline (${appFingerprint(key)}: a store is its key)`;
}

// ---------- reading bundles ----------

const refused = (what: string, reading: { reason: string; detail?: string }, extra: Record<string, unknown> = {}) =>
  new CliError("refused", `${what} (${reading.reason}${reading.detail ? `: ${reading.detail}` : ""})`, { reason: reading.reason, ...(reading.detail ? { detail: reading.detail } : {}), ...extra });

/**
 * Refuses JSON that writes a key twice in one object, as `readAppListing` does: JSON.parse keeps the last value, where a
 * person reading the file sees the first, so what is signed is not what was read. `text` is JSON that JSON.parse took.
 */
function refuseRepeatedKey(path: string, text: string): void {
  const twice = repeatedJsonKey(text);
  if (twice !== null) throw refused(`${path} writes a key twice`, { reason: "not-json", detail: `${JSON.stringify(twice)} is written twice` });
}

/** A bundle file's bytes: its size is checked before it is read, so a huge file is refused unread. */
function readBundleFile(path: string): Uint8Array {
  if (statSync(path).isDirectory()) throw new CliError("bad_request", `${path} is a folder: name a .ghostlyapp file`);
  return readLocalFile(path, APP_BUNDLE_LIMITS.bundleBytes, (bytes) => refused(`${path} is not a valid bundle`, { reason: "too-large", detail: `${bytes} bytes` }));
}

/** A file of an app's folder (its `ghostly-app.json`, its `ghostly-revoke.json`, a file to bundle): no larger than a bundle. */
const readFolderFile = (path: string) =>
  readLocalFile(path, APP_BUNDLE_LIMITS.bundleBytes, (bytes) => refused(`${path} is larger than a bundle may be`, { reason: "too-large", detail: `${bytes} bytes` }));

/** A store's file (the index to sign, the signed index or signature already in --out): no larger than an index may be. */
function readStoreFile(path: string): Uint8Array {
  if (statSync(path).isDirectory()) throw new CliError("bad_request", `${path} is a folder: name a file`);
  return readLocalFile(path, APP_STORE_LIMITS.indexBytes, (bytes) => refused(`${path} is larger than a store index may be`, { reason: "too-large", detail: `${bytes} bytes` }));
}

/**
 * A file's bytes, at most `limit` of them. A regular file only: a device or a FIFO (or a link to one) says size 0 and
 * may never end, so it is refused unopened. The size is checked on the open file before it is read, and the read stops
 * past `limit` whatever the file became in between.
 */
function readLocalFile(path: string, limit: number, tooLarge: (bytes: number | string) => CliError): Uint8Array {
  if (!statSync(path).isFile()) throw new CliError("bad_request", `${path} is not a file`);
  // Non-blocking: a FIFO put there since the check does not hold the open.
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new CliError("bad_request", `${path} is not a file`);
    if (info.size > limit) throw tooLarge(info.size);
    let bytes = Buffer.alloc(info.size + 1);
    let total = 0;
    for (let n; (n = readSync(fd, bytes, total, bytes.length - total, null)) > 0;) {
      total += n;
      if (total > limit) throw tooLarge(`more than ${limit}`);
      if (total === bytes.length) bytes = Buffer.concat([bytes, Buffer.alloc(Math.min(bytes.length, limit + 1 - bytes.length))]);
    }
    return new Uint8Array(bytes.subarray(0, total));
  } finally { closeSync(fd); }
}

/**
 * A URL as an answer says it: its query and fragment, where a private repository's token rides, as `?…`, and a user
 * or password (a redirect's) as `…@`.
 */
function saidUrl(url: string): string {
  try {
    const at = new URL(url);
    const query = at.search !== "" || at.hash !== "";
    const user = at.username !== "" || at.password !== "";
    at.search = "";
    at.hash = "";
    at.username = "";
    at.password = "";
    const said = user ? at.href.replace("//", "//…@") : at.href;
    return query ? `${said}?…` : said;
  } catch { return url; }
}

/**
 * The first link a client fetches with a query or fragment: a private repository's raw link carries its read token
 * there, and a bundle or a store index is public, so signed in, the token is published with it (as `app serve --url`
 * refuses on a card).
 */
const tokenLink = (urls: readonly string[]) => urls.find((url) => /[?#]/.test(url));

/**
 * A bundle at an https URL, as a client fetches one: `https:` only, no user or password, jsDelivr only at a full
 * commit (WISP 1200 · Manifest, "Every URL"); every redirect is held to the same rule, and the download stops past
 * 16 MiB. A redirect stays on the URL's own host and port or goes to a host a client reads from (isAppFetchUrl): never
 * a host or port of the server's choosing on this machine's network.
 */
async function fetchBundle(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<Uint8Array> {
  // One wait for the URL, its redirects and its body together: a host that redirects just before a wait runs out
  // never earns another.
  const signal = AbortSignal.timeout(timeoutMs);
  let at = url;
  for (let hop = 0; ; hop++) {
    if (!isAppUrl(at)) {
      throw new CliError(hop ? "refused" : "usage", hop
        ? `${saidUrl(url)} redirects to ${saidUrl(at)}, which a client does not read (https only, no user or password, jsDelivr only at a full commit)`
        : `Not a URL a client reads: https only, at most ${APP_BUNDLE_LIMITS.url} characters, no user or password, and jsDelivr only as https://cdn.jsdelivr.net/gh/<owner>/<repo>@<40-hex commit>/<path>`);
    }
    if (hop && new URL(at).host !== new URL(url).host && !isAppFetchUrl(at)) {
      throw new CliError("refused", `${saidUrl(url)} redirects to ${saidUrl(at)}, on another host: a redirect stays on ${new URL(url).host} or goes to ${APP_FETCH_HOSTS.join(" or ")}`);
    }
    let response: Response;
    try {
      response = await fetch(at, { redirect: "manual", signal });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") throw new CliError("timeout", `${saidUrl(at)} did not answer in ${timeoutMs / 1000} s`);
      throw new CliError("unavailable", `Could not read ${saidUrl(at)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      await response.body?.cancel();
      if (hop >= MAX_REDIRECTS) throw new CliError("refused", `${saidUrl(url)} redirects more than ${MAX_REDIRECTS} times`);
      at = new URL(response.headers.get("location")!, at).href;
      continue;
    }
    if (response.status === 404 || response.status === 410) { await response.body?.cancel(); throw new CliError("not_found", `${saidUrl(at)} answered ${response.status}`); }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new CliError("unavailable", `${saidUrl(at)} answered ${response.status}`); }
    const limit = APP_BUNDLE_LIMITS.bundleBytes;
    const tooLarge = (bytes: number | string) => refused(`${saidUrl(url)} is not a valid bundle`, { reason: "too-large", detail: `${bytes} bytes` });
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > limit) { await response.body.cancel(); throw tooLarge(length); }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > limit) { await reader.cancel(); throw tooLarge(`more than ${limit}`); }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (error instanceof Error && error.name === "TimeoutError") throw new CliError("timeout", `${saidUrl(at)} did not finish in ${timeoutMs / 1000} s`);
      throw new CliError("unavailable", `Could not read ${saidUrl(at)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
    return out;
  }
}

/** What a checked bundle is, as `app verify` and `app publish` print it. */
function described(bundle: AppBundle, bytes: Uint8Array) {
  const m = bundle.manifest;
  return {
    ref: appRef(m.publisher, m.name), publisher: m.publisher, fingerprint: appFingerprint(m.publisher), name: m.name,
    title: m.title, version: m.version, sequence: m.sequence, digest: bundle.digest, bytes: bytes.length,
    sha256: toBase64Url(createHash("sha256").update(bytes).digest()),
  };
}

/** `app verify <bundle|url>`: every check a client makes before it stores a bundle (WISP 1200 · Reading a bundle). */
export async function verifyApp(source: string): Promise<Record<string, unknown>> {
  const { bundle, bytes } = await checkedBundle(source);
  return { valid: true, ...described(bundle, bytes), manifest: bundle.manifest };
}

/**
 * The revocations of a `ghostly-revoke.json`, a URL or a file. None there (a 404 or 410, no file) revokes nothing. One
 * that does not answer, cannot be read or is not a valid list may hold a revocation of this version: the check stops
 * there and says so, rather than pass a version it could not check. A revocation `checked` holds is not verified again:
 * one repeated in a file, or in the files beside the URL and its sources, is checked once.
 */
async function revocationsIn(file: string, isUrl: boolean, checked?: Set<string>, timeoutMs?: number): Promise<SignedAppRevocation[]> {
  const said = isUrl ? saidUrl(file) : file;
  let bytes: Uint8Array;
  try {
    if (isUrl) bytes = await fetchBundle(file, timeoutMs);
    else if (!existsSync(file)) return [];
    else bytes = readFolderFile(file);
  } catch (error) {
    if (error instanceof CliError && error.code === "not_found") return [];
    const why = error instanceof Error ? error.message : String(error);
    throw new CliError(error instanceof CliError ? error.code : "unavailable", `Could not read ${said}, so whether its publisher revoked this version is unknown: ${why}`);
  }
  const read = readAppRevocations(bytes, checked);
  if (!read.ok) throw refused(`${said} is not a valid ghostly-revoke.json, so whether its publisher revoked this version is unknown`, read, { file });
  return read.revocations;
}

/** The `ghostly-revoke.json` beside a bundle URL, its query and fragment left out; none for what is not a URL. */
function besideUrl(url: string): string[] {
  try {
    const at = new URL(url);
    at.search = "";
    at.hash = "";
    return [new URL(APP_REVOKE_FILE, at).href];
  } catch { return []; }
}

/**
 * A bundle from a file or an https URL, with every check of `app verify`; `url` when it came from one. A version its
 * publisher revoked is refused, as a client stops it, with no "Run anyway": in the `ghostly-revoke.json` beside it and,
 * for a URL, beside each of the manifest's `sources` too (WISP 1200 · Revocation: a client reads them there, where a
 * publisher revokes a version a store's pinned URL still holds). A file is checked offline: beside it only.
 */
export async function checkedBundle(source: string): Promise<{ bundle: AppBundle; bytes: Uint8Array; url?: string; revocations: string[] }> {
  const isUrl = isUrlSource(source);
  const said = isUrl ? saidUrl(source) : source;
  const bytes = isUrl ? await fetchBundle(source) : readBundleFile(userPath(source));
  const read = readAppBundle(bytes);
  if (!read.ok) throw refused(`${said} is not a valid bundle`, read);
  const m = read.bundle.manifest;
  // The `sources` are the publisher's words: beside them only on the hosts a client reads from (isAppFetchUrl), never a
  // host or port of the publisher's choosing on this machine's network.
  const files = isUrl
    ? [...new Set([source, ...(m.sources ?? []).filter(isAppFetchUrl)].flatMap(besideUrl))]
    : [join(dirname(userPath(source)), APP_REVOKE_FILE)];
  const revoked = await revokedIn({ ref: appRef(m.publisher, m.name), sequence: m.sequence, digest: read.bundle.digest }, files);
  if (revoked) throw refused(`${said} is a version its publisher revoked in ${revoked.file}: a client stops it`, revokedDetails(revoked), { file: revoked.file });
  return { bundle: read.bundle, bytes, ...(isUrl && { url: source }), revocations: files };
}

const isUrlSource = (source: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(source);

/** A version's revocation, as `refused` details: `revoked`, with the publisher's reason when it gave one. */
export const revokedDetails = ({ reason }: { reason?: string }) => ({ reason: "revoked", ...(reason !== undefined && { detail: reason }) });

/**
 * The first of `files` (the `ghostly-revoke.json` files a client reads for a version, URLs or paths) that revokes the
 * version, and the publisher's reason; null when none does. One that does not answer, cannot be read or is not a valid
 * list throws, as `revocationsIn` does. Read together: one host that does not answer holds the
 * check for one wait (`timeoutMs`, 60 s by default), not one per file after it. Each revocation's signature is checked
 * once across them all (at most 9 files of 4096).
 */
export async function revokedIn(version: AppVersion, files: readonly string[], timeoutMs?: number): Promise<{ file: string; reason?: string } | null> {
  const checked = new Set<string>();
  const lists = await Promise.all(files.map((file) => revocationsIn(file, isUrlSource(file), checked, timeoutMs)));
  for (const [i, file] of files.entries()) {
    const revocation = appRevocationFor(version, lists[i]!);
    if (revocation) return { file, ...(revocation.statement.reason !== undefined && { reason: revocation.statement.reason }) };
  }
  return null;
}

// ---------- starting an app ----------

/** A folder's name as an app's: lower case, anything else a hyphen (`My App` is `my-app`). */
const nameFrom = (folder: string) => folder.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
/** An app's name as a title: `my-app` is `My app`. */
const titleFrom = (name: string) => (name[0]!.toUpperCase() + name.slice(1)).replace(/-/g, " ");

/**
 * `app init <dir> [--name <name>] [--title <title>] [--force]`: a small working app in `<dir>` (made when missing),
 * which `app publish <dir>` signs as it is: `ghostly-app.json`, an `index.html` that says hello to the contact, and a
 * README with the way to a store (./appTemplate.ts). The name is `--name`, else the folder's; the title `--title`, else
 * the name's. Nothing is written when one of the three files is there, unless `--force`, which replaces those three only.
 */
export async function initApp(dirArg: string, what: { name?: string; title?: string; force?: boolean } = {}): Promise<Record<string, unknown>> {
  const usage = "ghostly app init <dir> [--name <name>] [--title <title>] [--force]";
  const dir = userPath(dirArg);
  const name = what.name ?? nameFrom(basename(dir));
  const title = what.title ?? (name ? titleFrom(name) : "");
  const page = templatePage({ name, title });
  // Checked as publish will check it, under a key of zeros and the page's own entry: what is written always publishes.
  const pageBytes = new TextEncoder().encode(page);
  const checked = checkAppManifest({
    ...templateManifest({ name, title }), ghostlyApp: 1, publisher: toZ32(new Uint8Array(32)), sequence: 1,
    files: [{ path: "index.html", size: pageBytes.length, sha256: toBase64Url(createHash("sha256").update(pageBytes).digest()) }],
  }, { strict: true });
  if (!checked.ok) {
    if (checked.detail === "name is not valid") {
      throw new CliError("usage", what.name === undefined
        ? `The folder's name gives no app name (${JSON.stringify(basename(dir))}): give --name, a lowercase letter then up to 31 lowercase letters, digits or hyphens: ${usage}`
        : `--name is a lowercase letter then up to 31 lowercase letters, digits or hyphens, not ${shownValue(what.name)}`);
    }
    if (checked.detail === "title is not valid") throw new CliError("usage", `--title is one line of 1 to ${APP_BUNDLE_LIMITS.title} characters, not ${shownValue(title)}`);
    throw refused("The template makes no valid manifest", checked);
  }

  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new CliError("bad_request", `${dir} is a file: name a folder for the app`);
  const files: [string, string][] = [
    [APP_SOURCE, `${JSON.stringify(templateManifest({ name, title }), null, 2)}\n`],
    ["index.html", page],
    ["README.md", templateReadme({ name, title })],
  ];
  const held = files.map(([path]) => path).filter((path) => existsSync(join(dir, path)));
  if (held.length && !what.force) {
    throw refused(`${dir} already holds ${held.join(", ")}: nothing was written (--force replaces ${held.length > 1 ? "them" : "it"})`, { reason: "exists" }, { files: held });
  }
  mkdirSync(dir, { recursive: true });
  for (const [path, text] of files) writeWhole(join(dir, path), new TextEncoder().encode(text));
  // A line to paste: a folder with a space or a `$` stays one word, the folder given (`./` before a leading `-`, a
  // leading `=` or a `~` quoted: see `shellPath`); one the answer cannot print as it is (a quote, a backslash) is left
  // to the person, named in `dir`.
  const typed = shellPath(dirArg);
  return {
    dir, name, title, files: files.map(([path]) => path), ...(held.length ? { replaced: held } : {}),
    next: typed === null ? "ghostly app publish <the folder> --key <a key file outside it>" : `ghostly app publish ${typed} --key <a key file outside ${typed}>`,
  };
}

// ---------- publishing ----------

/** Every file of the folder, as the bundle names it; dot files and folders are left out and listed. */
function collectFiles(dir: string, leaveOut: Set<string>): { files: { path: string; full: string; size: number }[]; skipped: string[] } {
  const files: { path: string; full: string; size: number }[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  // A file left out may sit in a folder named through a symlink and the app's folder by its real path, or the other way
  // round (as the key check, {@link isInside}): both are compared as written and with the folders' links followed. A
  // left-out name that is itself a link keeps its name (the file it points at is no output). The walk follows no link,
  // so a file's real path is the folder's with the same tail.
  const realDir = realPath(dir);
  const left = new Set([...leaveOut].flatMap((path) => [path, join(realPath(dirname(path)), basename(path))]));
  // And by identity: on a volume that ignores letter case or Unicode form, `MyApp/v.ghostlyapp` is the folder's file.
  const leftPlaces = new Set([...leaveOut].flatMap((path) => { try { const info = lstatSync(path); return [`${info.dev}:${info.ino}`]; } catch { return []; } }));
  const walk = (folder: string) => {
    if (isGhostlyData(folder)) {
      const path = relative(dir, folder).split(sep).join("/") || ".";
      throw refused(`${path} in ${dir} is a Ghostly home, profile or store, which holds the profile's seed, and a bundle is public: move it out of the app's folder, or publish a folder without it`, { reason: "private-key", detail: path });
    }
    // Read as bytes: a name that is not UTF-8 comes back from a string read with U+FFFD in it, a path no file has.
    const names = readdirSync(folder, { encoding: "buffer" }).map((raw) => ({ raw, name: raw.toString("utf8") }));
    for (const { raw, name } of names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = join(folder, name);
      const path = relative(dir, full).split(sep).join("/");
      if (left.has(full) || left.has(join(realDir, relative(dir, full)))) continue;
      if (name.startsWith(".")) { skipped.push(path); continue; }
      if (!Buffer.from(name, "utf8").equals(raw)) throw refused(`${dir} holds a name that is not UTF-8, which no bundle path may be: rename it`, { reason: "bad-path", detail: path });
      const info = lstatSync(full);
      if (leftPlaces.has(`${info.dev}:${info.ino}`)) continue;
      if (info.isSymbolicLink()) throw new CliError("bad_request", `${path} is a link: a bundle holds the folder's own files (copy it in, or remove it)`);
      if (info.isDirectory()) { walk(full); continue; }
      if (!info.isFile()) throw new CliError("bad_request", `${path} is not a file`);
      files.push({ path, full, size: info.size });
      bytes += info.size;
      if (files.length > APP_BUNDLE_LIMITS.files) throw refused(`${dir} holds more files than a bundle may`, { reason: "too-many-files", detail: `more than ${APP_BUNDLE_LIMITS.files}` });
      if (bytes > APP_BUNDLE_LIMITS.bundleBytes) throw refused(`${dir} holds more than a bundle may`, { reason: "too-large", detail: `more than ${APP_BUNDLE_LIMITS.bundleBytes} bytes of files` });
    }
  };
  walk(dir);
  // The manifest lists every path in code-unit order, across folders: `lib-extra.js` before `lib/x.js`, which the walk
  // reaches first (`-` and `.` sort before `/`).
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, skipped };
}

/**
 * A private key in a file: a PEM private key block with its body (PKCS #8, OpenSSH, RSA, EC, encrypted, the traditional
 * encrypted one's "Proc-Type: 4,ENCRYPTED" headers included), an OpenPGP "PRIVATE KEY BLOCK" (its "Version: GnuPG
 * v2.4.5" headers included), or a Ghostly key file's first line. The block may sit in a JSON or JS string, its line
 * breaks written `\n`, or `\\n` in a string inside a string (a service account's `"private_key"`, a key pasted into
 * code, kept in an env var), its lines indented with tabs. A library that only names the block's header in its code
 * does not match. The body stops at the next "-----": a file of headers with no end is read once, not once per header
 * to the end of the file. The body is cut there with `indexOf` and read by one character class: a regex alternation
 * repeated over a body of millions of characters ran out of stack.
 */
function holdsKeyBlock(text: string): boolean {
  if (GHOSTLY_KEY.test(text)) return true;
  for (const header of text.matchAll(KEY_BEGIN)) {
    const start = header.index + header[0].length;
    const end = text.indexOf("-----", start);
    if (end < 0) return false;
    if (end - start < 40 || !KEY_BODY.test(text.slice(start, end))) continue;
    KEY_END.lastIndex = end;
    if (KEY_END.test(text)) return true;
  }
  return false;
}
/** A key file's first line, after a UTF-8 byte order mark (read a byte a character) or blank lines an editor left. */
const GHOSTLY_KEY = /^(?:\xef\xbb\xbf)?\s*Ghostly (publisher|store) key \(WISP 1200\)/;
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----(?:\r?\n|\\+(?:r\\+)?n)/g;
const KEY_BODY = /^[A-Za-z0-9+/=\r\n\t :,.\\-]*$/;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/y;
/** One string's end and the next one's start (`"...\n" +\n "..."`, a JSON array's `",\n "`): a key's lines kept apart. */
const STRING_JOIN = /["'`]\s*(?:[+,]\s*)?\\*["'`]/g;
/**
 * A run of base64, wrapped or not. A fixed part and an open tail: `{40,}` kept a backtrack frame a character and ran
 * out of stack on a run of about 5 MiB (an inlined wasm or picture).
 */
const BASE64_RUN = /[A-Za-z0-9+/\r\n]{40}[A-Za-z0-9+/\r\n]*/g;
/** `text` in base64 at each of the 3 places of a group it may start: the characters that depend on it alone. */
const inBase64 = (text: string) => [0, 1, 2].map((at) => Buffer.from(`${"\0".repeat(at)}${text}`, "latin1").toString("base64").slice(at ? 4 : 0, 4 * Math.floor((at + text.length) / 3)));
/** "-----BEGIN" in base64, and in base64 again (a base64 secret's value encoded once more). */
const BASE64_BEGIN = inBase64("-----BEGIN").flatMap((once) => [once, ...inBase64(once)]);

/** A file's text: UTF-16 by its byte order mark (PowerShell's `>`, Notepad's "Unicode"), else a byte a character. */
function fileText(bytes: Uint8Array): string {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString("utf16le");
  if (b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, b.length - (b.length % 2))).swap16().toString("utf16le");
  return b.toString("latin1");
}

/**
 * Whether a text holds a private key ({@link holdsKeyBlock}): as written, its strings joined (a key built from one
 * string a line, a JSON array of its lines), or base64-encoded (a CI or Kubernetes secret, a key file in one), read at
 * each of the 4 places a group of base64 may start, and the decoded text read again for a key encoded twice.
 */
function holdsPrivateKey(text: string, depth = 0): boolean {
  if (holdsKeyBlock(text.replace(STRING_JOIN, "\n"))) return true;
  if (depth > 1) return false;
  for (const [run] of text.matchAll(BASE64_RUN)) {
    const base64 = run.replace(/[\r\n]/g, "");
    if (!BASE64_BEGIN.some((begin) => base64.includes(begin))) continue;
    for (let at = 0; at < 4; at++) if (holdsPrivateKey(Buffer.from(base64.slice(at), "base64").toString("latin1"), depth + 1)) return true;
  }
  return false;
}

/**
 * Whether a text holds a secret that `send` asks about in a message (findSecret, ./secretGuard.ts): a BIP39 seed in
 * English, an `nsec1…`, an xprv or a WIF, a Cashu token that decodes, or 64 or 128 hex digits written as the value of a
 * key's name (`"privkey": "…"`, `SEED=…`); a hash under any other name (a lockfile's, an integrity field) is not one.
 * A node's login (a macaroon, a rune, bitcoind's cookie or RPC password) and a remote signer's link with its secret too.
 * findSecret reads a message, at about 0.1 µs a character (2 s for a 16 MiB bundle), and takes any run of seed words
 * whose checksum holds, which one run in 16 does: a linear pass here finds each candidate, and findSecret reads that
 * alone, {@link CANDIDATES_READ} of each kind at most. More than {@link SEED_RUN_MOST} seed words in a row are a word
 * list (a wallet's copy of BIP39's), not a seed.
 * Not looked for: a seed in another list or language, a secret only base64 holds (the PEM checks above decode it).
 */
function holdsWalletSecret(text: string): boolean {
  // `\n` written in a JSON or JS string ends a word as the line break it stands for: \nabandon, \nnsec1…. One backslash
  // is read (`\\+` read a long run of them again from each of its backslashes).
  const written = text.replace(ESCAPED_BREAK, " ");
  return [NSEC_CANDIDATE, XPRV_CANDIDATE, WIF_CANDIDATE, HEX_UNDER_KEY_NAME, HEX_UNDER_NODE_NAME, MACAROON_HEX_CANDIDATE, MACAROON_BASE64_CANDIDATE, SIGNER_LINK_CANDIDATE]
    .some((pattern) => anySecret(matches(written, pattern)))
    || anySecret(cashuTokens(written)) || anySecret(seedRuns(written)) || anySecret(runeSpans(written));
}
const ESCAPED_BREAK = /\\[nrt]/g;
/** findSecret's own shapes, without its open tails (a long run of base58 kept a backtrack frame a character). */
const NSEC_CANDIDATE = /\bnsec1[02-9ac-hj-np-z]{58}(?![02-9ac-hj-np-z])/gi;
const XPRV_CANDIDATE = /\b[xtyzuvYZUV]prv[1-9A-HJ-NP-Za-km-z]{100}/g;
const WIF_CANDIDATE = /\b[59KLc][1-9A-HJ-NP-Za-km-z]{50,51}\b/g;
const HEX_UNDER_KEY_NAME = /(?:priv(?:ate)?[_-]?key|secret(?:[_-]?key)?|nsec|seed|mnemonic)["'`]?[ \t]{0,16}[:=][ \t]{0,16}["'`]?(?:0x)?[0-9a-fA-F]{64}(?:[0-9a-fA-F]{64})?(?![\w-])/gi;
/** A node's login: bitcoind's cookie (`__cookie__:<hex>`) or `rpcpassword=<hex>`, a hex or base64 LND macaroon. */
const HEX_UNDER_NODE_NAME = /(?:__cookie__|\bcookie|rpc[_-]?pass(?:word)?)["'`]?[ \t]{0,16}[:=][ \t]{0,16}["'`]?[0-9a-fA-F]{64}(?:[0-9a-fA-F]{64})?(?![\w-])/gi;
const MACAROON_HEX_CANDIDATE = /\b0201[0-9a-fA-F]{96}[0-9a-fA-F]*/g;
const MACAROON_BASE64_CANDIDATE = /(?<![\w+/-])AgE[\w+/-]{60}[\w+/-]*={0,2}/g;
/**
 * A remote signer's link, to the first character a link's secret never holds: code that builds one
 * (`` `bunker://${pk}?secret=${secret}` ``) leaves its secret empty.
 */
const SIGNER_LINK_CANDIDATE = /\b(?:bunker|nostrconnect)(?::|%3A)(?:\/\/|%2F%2F)[^\s"'`<>\\${}()]{0,2048}/gi;
/** A run a Core Lightning rune may be, with its padding. */
const RUNE_CANDIDATE = /(?<![\w-])[\w-]{43}[\w-]*={0,2}/g;
/** How far from a rune the word "rune" still says what it is (findSecret's reach). */
const RUNE_CONTEXT = 48;
/**
 * Candidates of one kind handed to findSecret, at most: a few µs each, up to 0.4 ms for 40 seed words (Electrum's
 * HMAC on each 12), and a file of 16 MiB of WIF-shaped words that are none took 3 s. A file with more (a list of
 * addresses, of test vectors, of words) is data, not a key pasted by mistake. Nor more than {@link CANDIDATE_TEXT_READ}
 * characters of them, findSecret's 0.1 µs each.
 */
const CANDIDATES_READ = 256;
const CANDIDATE_TEXT_READ = 1024 * 1024;

function anySecret(candidates: Iterable<string>): boolean {
  let read = 0, characters = 0;
  for (const candidate of candidates) {
    if (++read > CANDIDATES_READ || (characters += candidate.length) > CANDIDATE_TEXT_READ) return false;
    const found = findSecret(candidate);
    if (found && (found.kind !== "cashu" || found.amount !== null)) return true;
  }
  return false;
}

function* matches(text: string, pattern: RegExp): Generator<string> {
  for (const [match] of text.matchAll(pattern)) yield match;
}

/**
 * Each run a rune may be ({@link RUNE_CANDIDATE}) but hex (a hash, never a rune), after the word "rune" when it is
 * within {@link RUNE_CONTEXT} characters: the words around it alone, not a hash beside them, say what it is. A run
 * with no such word is handed over only when it decodes as `createrune` prints one (its unique id, `=<digits>`, after
 * the 32-byte authcode): a built app's inline font or picture is hundreds of runs between its `+` and `/`, which would
 * use up {@link CANDIDATES_READ} before a rune after them.
 */
function* runeSpans(text: string): Generator<string> {
  for (const match of text.matchAll(RUNE_CANDIDATE)) {
    const run = match[0];
    if (run.length > CASHU_MOST || HEX_RUN.test(run)) continue;
    const around = text.slice(Math.max(0, match.index - RUNE_CONTEXT), match.index + run.length + RUNE_CONTEXT);
    if (RUNE_WORD.test(around)) yield `rune ${run}`;
    else if (RUNE_ID.test(Buffer.from(run.slice(0, 48), "base64url").subarray(32, 34).toString("latin1"))) yield run;
  }
}
const RUNE_ID = /^=\d/;
const HEX_RUN = /^[0-9a-fA-F]+=*$/;
const RUNE_WORD = /\brunes?\b/i;

const CASHU_START = /\bcashu[AB][A-Za-z0-9_+/-]{20}/g;
/** A Cashu token's characters (base64 and base64url), by character code. */
const CASHU_CHAR = Uint8Array.from({ length: 128 }, (_, c) => Number(/[A-Za-z0-9_+/-]/.test(String.fromCharCode(c))));
/** The longest Cashu token read, about 60 proofs as a cashuA: a longer run is a blob that starts with the word. */
const CASHU_MOST = 16 * 1024;

/** Each `cashuA…`/`cashuB…` run, whole, read once: the next one is looked for where it ends. */
function* cashuTokens(text: string): Generator<string> {
  CASHU_START.lastIndex = 0;
  for (let start: RegExpExecArray | null; (start = CASHU_START.exec(text));) {
    let end = CASHU_START.lastIndex;
    while (end < text.length && CASHU_CHAR[text.charCodeAt(end)] === 1) end++;
    if (text[end] === "=") end += text[end + 1] === "=" ? 2 : 1;
    CASHU_START.lastIndex = end;
    if (end - start.index <= CASHU_MOST) yield text.slice(start.index, end);
  }
}

/**
 * What goes between the words of a seed written down: spaces and line breaks, a JSON array's `", "`, strings joined
 * with `+`, a numbered list's `\n2. `. Code's marks (`.`, `(`, `=`, `{`, `-`, `:` but after a number) end a run:
 * code is full of the list's words (`box.type`, `return { top, bottom }`), any 12 of which pass the checksum one time in
 * 16. A seed in a markdown list or table is not looked for.
 */
const SEED_GAP = String.raw`[\s"'\`,+]{1,16}(?:\d{1,2}[.):]?[\s"'\`,+]{1,16})?`;
/** 12 words of BIP39's English lengths (3 to 8 letters) in a row: where a seed may start, read 12 words ahead. */
const SHORT_WORDS = new RegExp(String.raw`(?<![A-Za-z])(?:[A-Za-z]{3,8}${SEED_GAP}){11}[A-Za-z]{3,8}(?![A-Za-z])`, "g");
/** The next word after a gap: its letters, and whether more letters go on than a seed word has. */
const NEXT_WORD = new RegExp(String.raw`(?:${SEED_GAP})?([A-Za-z]{1,8})([A-Za-z]?)`, "y");
const SEED_RUN_MOST = 48;
let seedWords: Set<string> | undefined;

/**
 * The runs of 12 to {@link SEED_RUN_MOST} words of BIP39's English list, as written, each read once. A run in the
 * list's own order is a piece of a word list (a wallet's copy of BIP39's, SLIP39's or Monero's, which share many of its
 * words), not a seed: a seed's 12 words fall in that order one time in 479 million.
 */
function* seedRuns(text: string): Generator<string> {
  seedWords ??= new Set(englishWords);
  SHORT_WORDS.lastIndex = 0;
  for (let found: RegExpExecArray | null; (found = SHORT_WORDS.exec(text));) {
    const runs: string[] = [];
    let from = -1, to = 0, count = 0, at = found.index, last = "", sorted = true;
    const close = () => {
      // With a word on no list after it ("a", as findSecret's own notes say): the run is not the whole text, which
      // findSecret takes as a seed checksum or not (a message of nothing but 12 list words); here its checksum decides.
      if (count >= 12 && count <= SEED_RUN_MOST && !sorted) runs.push(`${text.slice(from, to)} a`);
      from = -1;
      count = 0;
      last = "";
      sorted = true;
    };
    // The stretch of words from here, to a longer word, more marks or the end: walked once, then looked past.
    for (;;) {
      NEXT_WORD.lastIndex = at;
      const word = NEXT_WORD.exec(text);
      if (!word) break;
      at = NEXT_WORD.lastIndex;
      if (word[2]) {
        while (isLetter(text.charCodeAt(at))) at++;
        break;
      }
      const spelled = word[1].toLowerCase();
      if (seedWords.has(spelled)) {
        if (from < 0) from = at - word[1].length;
        to = at;
        count++;
        if (spelled < last) sorted = false;
        last = spelled;
      } else close();
    }
    close();
    SHORT_WORDS.lastIndex = Math.max(at, found.index + 1);
    yield* runs;
  }
}
const isLetter = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/** {@link holdsPrivateKey} or {@link holdsWalletSecret}: a secret a public bundle must not carry. */
const holdsSecret = (text: string) => holdsPrivateKey(text) || holdsWalletSecret(text);

/** Whether `path` is `dir` or anything under it (a name like `..k.key` is under it: only a `..` segment leaves). */
const isUnder = (dir: string, path: string) => { const rel = relative(dir, path); return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
/** `path` with its symlinks followed, as far as it exists (the rest, not made yet, kept as written). */
function realPath(path: string): string {
  try { return realpathSync(path); } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}
/** {@link isUnder} as written or through a symlink: another name for the folder (or for the file) is the same place. */
const isInside = (dir: string, path: string) => isUnder(dir, path) || isUnder(realPath(dir), realPath(path)) || isUnderSamePlace(dir, path);
/** A file's or folder's identity on its volume, `undefined` when there is none. */
function placeOf(path: string): string | undefined {
  try { const info = statSync(path, { bigint: true }); return `${info.dev}:${info.ino}`; } catch { return undefined; }
}
/** How a case- and normalization-insensitive volume (macOS by default, Windows) compares two names. */
const folded = (name: string) => name.normalize("NFC").toLowerCase();
/**
 * {@link isUnder} by the folders themselves: on a volume that ignores letter case or Unicode form, `MyApp` or an NFD
 * `café` is the folder `myapp` or `café`, though no string comparison (nor `realpathSync`) says so. The nearest folder
 * of `path` that exists is climbed until one is `dir`'s nearest that exists; the names not made yet are then compared
 * as such a volume would.
 */
function isUnderSamePlace(dir: string, path: string): boolean {
  const nearest = (from: string) => {
    const tail: string[] = [];
    let at = realPath(from);
    while (placeOf(at) === undefined && dirname(at) !== at) { tail.unshift(basename(at)); at = dirname(at); }
    return { at, tail };
  };
  const folder = nearest(dir), file = nearest(path);
  const place = placeOf(folder.at);
  if (place === undefined) return false;
  const names = file.tail;
  for (let at = file.at; ; at = dirname(at)) {
    if (placeOf(at) === place) return folder.tail.length <= names.length && folder.tail.every((name, i) => folded(name) === folded(names[i]));
    if (dirname(at) === at) return false;
    names.unshift(basename(at));
  }
}

const isFolder = (path: string) => { try { return lstatSync(path).isDirectory(); } catch { return false; } };
/** The files of a profile's store (./runtime/storage.ts): two of them in one folder are a store, whatever it is called. */
const STORE_FILES = ["snapshot.bin", "journal.bin", "rows.db", "messages.sqlite", "profile-key.json"];
/**
 * A Ghostly home (its `current` file beside `profiles/`), a profile's folder (`profiles/<name>/` with its store in
 * `db/`), of any home, or a store's own folder under any name: the store is not encrypted at rest, and its snapshot
 * and journal hold the profile's seed.
 */
const isGhostlyData = (folder: string) =>
  (isFolder(join(folder, "profiles")) && existsSync(join(folder, "current"))) || (basename(dirname(folder)) === "profiles" && isFolder(join(folder, "db")))
  || STORE_FILES.filter((name) => existsSync(join(folder, name))).length >= 2;

/** Fields of `ghostly-app.json` the command writes itself. */
const WRITTEN = ["publisher", "files"] as const;

/** The source's fields, and its bytes, which are scanned with the folder's files: its text is published too. */
function readSource(path: string): { draft: Record<string, unknown>; bytes: Uint8Array } {
  if (!existsSync(path)) throw new CliError("not_found", `No ${APP_SOURCE} in ${dirname(path)}: it holds the manifest's fields (name, version, title, tagline, entry, permissions, runtime, license, ...) but publisher, sequence and files, which publish writes`);
  const bytes = readFolderFile(path);
  const text = Buffer.from(bytes).toString("utf8");
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { throw new CliError("bad_request", `${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`); }
  refuseRepeatedKey(path, text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CliError("bad_request", `${path} is not a JSON object`);
  const draft = value as Record<string, unknown>;
  const written = WRITTEN.filter((k) => k in draft);
  if (written.length) throw new CliError("bad_request", `${path} has ${written.join(" and ")}: publish writes ${written.length > 1 ? "them" : "it"} from the key and the folder's files`);
  if (draft.ghostlyApp !== undefined && draft.ghostlyApp !== 1) throw refused(`${path} is not a manifest this release makes`, { reason: "unsupported-format", detail: "ghostlyApp is not 1" });
  if (draft.sequence !== undefined && !(Number.isSafeInteger(draft.sequence) && (draft.sequence as number) >= 1)) {
    throw new CliError("bad_request", `${path}: sequence is a whole number from 1 (or leave it out: publish raises it by itself)`);
  }
  return { draft, bytes };
}

/**
 * Writes a file whole or not at all: a reader never sees half a bundle (and a dot file left by a crash is never bundled).
 * The temporary file is always a new one ("wx"): a file or link already at its name is removed, never written through.
 */
export function writeWhole(path: string, bytes: Uint8Array): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  rmSync(tmp, { force: true });
  writeFileSync(tmp, bytes, { mode: 0o644, flag: "wx" });
  renameSync(tmp, path);
}

/**
 * `app publish <dir> --key <file> [--out <file>] [--sequence n]`:`<dir>/ghostly-app.json` (the manifest without `publisher`,
 * `sequence` and `files`) and every other file in `<dir>` (but its bundles and revocations) become one signed bundle, by default `<dir>/app.ghostlyapp`.
 * The sequence is `--sequence` (higher than the bundle already at `--out`'s), else one more than that bundle's (or
 * the source's `sequence`, if higher, else 1). The
 * key file is made when it is missing and no earlier bundle is there to update.
 */
export async function publishApp(dirArg: string, keyArg: string, outArg?: string, sequenceArg?: number, homeArg?: string): Promise<Record<string, unknown>> {
  if (sequenceArg !== undefined && !(Number.isSafeInteger(sequenceArg) && sequenceArg >= 1)) throw new CliError("usage", `--sequence takes a whole number from 1, not ${sequenceArg}`);
  const dir = userPath(dirArg);
  if (!statSync(dir).isDirectory()) throw new CliError("bad_request", `${dir} is not a folder`);
  const keyPath = userPath(keyArg);
  // Every file of the folder is published, and the folder is often the repository the bundle is committed to.
  if (isInside(dir, keyPath)) {
    throw refused(`${keyPath} is inside ${dir}, which is published: keep the publisher key outside the app's folder (and its repository)`, { reason: "private-key" });
  }
  // A bot's home kept beside its code (`GHOSTLY_HOME=./data`), before it has a profile too; another home is found by its shape.
  const home = ghostlyHome(homeArg);
  if (isInside(dir, home)) {
    const path = relative(realPath(dir), realPath(home)).split(sep).join("/") || ".";
    throw refused(`${home} is inside ${dir}, which is published: this Ghostly home holds its profiles' seeds; move it out of the app's folder, or publish a folder without it`, { reason: "private-key", detail: path });
  }
  const out = userPath(outArg ?? join(dir, APP_BUNDLE_FILE));
  // A first publish makes the key there and then wrote the bundle over it: the only key the app's updates take, gone.
  const sameFile = () => new CliError("usage", `--out and --key both name ${keyPath}: the bundle would be written over the publisher key; name another --out`);
  if (out === keyPath || realPath(out) === realPath(keyPath)) throw sameFile();
  const sourcePath = join(dir, APP_SOURCE);
  const { draft, bytes: sourceBytes } = readSource(sourcePath);

  // The version this one follows: the bundle already at the output, which only its own key may follow.
  let previous: AppManifest | null = null;
  if (existsSync(out)) {
    const read = readAppBundle(readBundleFile(out));
    if (!read.ok) throw refused(`${out} is there and is not a valid bundle: move it away, or name another --out`, read);
    previous = read.bundle.manifest;
  }

  let key: LoadedKey;
  refuseKeyLink(keyPath);
  if (existsSync(keyPath)) key = readKey(keyPath, "publisher");
  else if (previous) {
    throw new CliError("not_found", `No key file ${keyPath}: ${out} is signed by ${appFingerprint(previous.publisher)}, and only that key publishes its next version`);
  } else key = makeKey("publisher");

  if (previous && previous.publisher !== key.key) {
    throw refused(`${out} is ${appRef(previous.publisher, previous.name)}, signed by another key (${appFingerprint(previous.publisher)}): a version of an app is signed by its own key`, { reason: "other-app" }, { publisher: previous.publisher });
  }
  // A source without a name is not another app: the manifest check below says the name is missing (or not valid).
  if (previous && typeof draft.name === "string" && previous.name !== draft.name) {
    throw refused(`${out} is the app ${shownValue(previous.name)}, not ${shownValue(draft.name)}: name another --out for another app`, { reason: "other-app" });
  }

  if (sequenceArg !== undefined && previous && sequenceArg <= previous.sequence) {
    throw refused(`--sequence ${sequenceArg} is not higher than the ${previous.sequence} of ${out}: every client refuses a lower one, and the same one with other content is equivocation`, { reason: sequenceArg < previous.sequence ? "rollback" : "equivocation" }, { previous: previous.sequence });
  }
  const sequence = sequenceArg ?? Math.max(previous ? previous.sequence + 1 : 1, (draft.sequence as number | undefined) ?? 1);
  // The bundle at the folder's default name is this command's own output too: published into another --out, the
  // version an earlier publish left there went into the new bundle as one of its files.
  // The folder's revocations and those beside the output (where `app revoke --bundle` writes them), one list when the same.
  const lists = [...new Set([join(dir, APP_REVOKE_FILE), join(dirname(out), APP_REVOKE_FILE)])];
  const { files, skipped } = collectFiles(dir, new Set([sourcePath, out, join(dir, APP_BUNDLE_FILE), ...lists]));
  const contents = files.map((f) => ({ path: f.path, bytes: readFolderFile(f.full) }));
  // A bundle is public: a private key found in the folder (an old key, a store key, any PEM), or a wallet's secret, stops
  // the publish; in ghostly-app.json too, whose description and release notes stores and the website show.
  const keyFile = [...contents, { path: APP_SOURCE, bytes: sourceBytes }].find((f) => holdsSecret(fileText(f.bytes)));
  if (keyFile) {
    const fix = keyFile.path === APP_SOURCE ? "take it out of the manifest's fields" : "move it out of the app's folder";
    throw refused(`${keyFile.path} in ${dir} holds a private key, and a bundle is public: ${fix}`, { reason: "private-key", detail: keyFile.path });
  }
  const manifest = {
    ...draft,
    ghostlyApp: 1,
    publisher: key.key,
    sequence,
    files: contents.map((f) => ({ path: f.path, size: f.bytes.length, sha256: toBase64Url(createHash("sha256").update(f.bytes).digest()) })),
  };
  const checked = checkAppManifest(JSON.parse(JSON.stringify(manifest)), { strict: true });
  if (!checked.ok) {
    // A field missing from the source, said where it goes ("kind in ghostly-app.json"), not as a missing --key; the
    // JSON detail stays the field's name.
    const said = checked.reason === "missing-key" ? { ...checked, detail: `${checked.detail} in ${APP_SOURCE}` } : checked;
    throw refused(`${sourcePath} and the folder's files make no valid manifest`, said, checked.detail ? { detail: checked.detail } : {});
  }
  const source = tokenLink(checked.manifest.sources ?? []);
  if (source) {
    throw refused(`${sourcePath} lists the source ${saidUrl(source)}, whose query or fragment is where a private repository's token rides, and a bundle is public: list the app's link in a public repository, with no query`, { reason: "private-link", detail: "sources" });
  }

  const { bytes: manifestBytes, signature } = await signAppObject(APP_PREFIXES.app, checked.manifest, key.signer);
  const bundle = assembleAppBundle(manifestBytes, canonicalJsonBytes(signature), contents.map((f) => f.bytes));
  // Read back as a client would (the icon's header, the bundle's size): what is written is never a bundle it refuses.
  const read = readAppBundle(bundle);
  if (!read.ok) throw refused("The bundle made is not valid", read);
  // Nor one those revocations already stop: every client that reads them would refuse it, for good.
  const ref = appRef(key.key, checked.manifest.name);
  const held = lists.flatMap((path) => {
    if (!existsSync(path)) return [];
    const revocations = readAppRevocations(readFolderFile(path));
    // As `app revoke` refuses it: what a broken list revokes is unknown, so no version is published over it.
    if (!revocations.ok) throw refused(`${path} is there and is not a valid ghostly-revoke.json: fix or move it first`, revocations);
    return revocations.revocations.map((r) => ({ path, r }));
  });
  const stopping = held.find(({ r }) => appRevocationFor({ ref, sequence, digest: read.bundle.digest }, [r]));
  if (stopping) {
    const clear = Math.max(sequence, ...held.map(({ r }) => r.statement.app === ref && "upTo" in r.statement ? r.statement.upTo : 0)) + 1;
    throw refused(`${stopping.path} already revokes version ${sequence} of ${ref}, and every client that reads it would stop it: give --sequence ${clear}`, { reason: "revoked" }, { sequence: clear });
  }
  saveKeyThen(keyPath, key, () => {
    mkdirSync(dirname(out), { recursive: true });
    // By the file itself, once both are there: a link to the key's folder not made yet, or another letter case.
    const made = statSync(keyPath), there = statSync(out, { throwIfNoEntry: false });
    if (there && there.dev === made.dev && there.ino === made.ino) throw sameFile();
    writeWhole(out, bundle);
  });
  // Clients look for updates and ghostly-revoke.json only at the sources on the hosts they read from (isAppFetchUrl).
  const sources = checked.manifest.sources ?? [];
  const notes = [
    ...(key.created ? [madeKeyNote(keyPath, "publisher", key.key)] : []),
    ...(sources.length && !sources.some(isAppFetchUrl) ? [`${APP_SOURCE} has no source a client reads from (${APP_FETCH_HOSTS.join(" or ")}): clients find no update or revocation of this app; add one there`] : []),
  ];

  return {
    ...described(read.bundle, bundle),
    previous: previous?.sequence ?? null,
    out,
    files: contents.map((f) => f.path),
    ...(skipped.length ? { skipped } : {}),
    keyCreated: key.created,
    ...(notes.length ? { warning: notes.join("; ") } : {}),
  };
}

// ---------- revocations ----------

/**
 * `app revoke <dir> --key <file> (--digest <digest>... | --up-to <sequence>) [--reason <text>] [--bundle <file>]`: a
 * `ghostly-revoke/1` statement (WISP 1200 · Publisher keys, Revocation) for the app whose bundle is `<dir>/app.ghostlyapp`
 * (or `--bundle`), signed by that app's publisher key and added to the `ghostly-revoke.json` beside that bundle, which
 * stays canonical.
 * The key is never made here: only the key that signed the app may revoke its versions.
 */
export async function revokeApp(dirArg: string, keyArg: string, what: { digests?: string[]; upTo?: number; reason?: string; bundle?: string; force?: boolean }): Promise<Record<string, unknown>> {
  const dir = userPath(dirArg);
  const bundlePath = userPath(what.bundle ?? join(dir, APP_BUNDLE_FILE));
  // Beside the bundle, where clients, app verify and app serve read it: a list left in <dir> beside a bundle published
  // from elsewhere stops nothing.
  const listPath = join(dirname(bundlePath), APP_REVOKE_FILE);
  const usage = "ghostly app revoke <dir> --key <file> (--digest <digest>... | --up-to <sequence>) [--reason <text>] [--bundle <file>] [--force]";
  // Sorted, so the same digests in another order are the same statement, signed and compared once.
  const digests = [...(what.digests ?? [])].sort();
  if ((digests.length > 0) === (what.upTo !== undefined)) throw new CliError("usage", `Give --digest (again for each) or --up-to, one of the two: ${usage}`);
  if (what.upTo !== undefined && !(Number.isSafeInteger(what.upTo) && what.upTo >= 1)) throw new CliError("usage", `--up-to takes a sequence, a whole number from 1, not ${what.upTo}`);
  // Checked here as the statement's checker checks them, so a bad value is a usage error naming its option.
  for (const [i, digest] of digests.entries()) {
    if (!isAppHash(digest)) throw new CliError("usage", `--digest ${JSON.stringify(digest)} is not a bundle digest (43 base64url characters, as app verify prints it)`);
    if (digests.indexOf(digest) !== i) throw new CliError("usage", `--digest ${digest} is given twice`);
  }
  if (digests.length > APP_STATEMENT_LIMITS.revokeDigests) throw new CliError("usage", `--digest is given at most ${APP_STATEMENT_LIMITS.revokeDigests} times in one revocation, not ${digests.length}`);
  // An empty reason is refused as an empty --title is: every client shows it, and it would say nothing.
  if (what.reason !== undefined && !isAppLine(what.reason, APP_STATEMENT_LIMITS.reason, 1)) {
    const length = [...what.reason].length;
    throw new CliError("usage", `--reason is one line of 1 to ${APP_STATEMENT_LIMITS.reason} characters, not ${length > APP_STATEMENT_LIMITS.reason ? `${length} characters` : JSON.stringify(what.reason)}`);
  }
  // The list is published beside the bundle and every client shows the reason (docs/CLI.md § Safety).
  guardText(what.reason, what.force === true, "reason", "revoke");

  if (!existsSync(bundlePath)) throw new CliError("not_found", `No bundle ${bundlePath}: a revocation names the app of the bundle in <dir> (or --bundle)`);
  const read = readAppBundle(readBundleFile(bundlePath));
  if (!read.ok) throw refused(`${bundlePath} is not a valid bundle`, read);
  const manifest = read.bundle.manifest;
  const ref = appRef(manifest.publisher, manifest.name);
  // Clients keep a revocation for good: past the newest version (a typo, 30 for 3), it stops versions not made yet.
  // --force lifts it, so it asks for a confirmation, as every refusal --force lifts does.
  if (what.upTo !== undefined && what.upTo > manifest.sequence && !what.force) {
    throw new CliError("confirm", `--up-to ${what.upTo} is past ${bundlePath}'s version, ${manifest.sequence}: it would also stop versions ${manifest.sequence + 1} to ${what.upTo} before they exist, for good. Give --up-to ${manifest.sequence}, or --force if versions up to ${what.upTo} were published from elsewhere`);
  }

  const keyPath = userPath(keyArg);
  if (!existsSync(keyPath)) throw new CliError("not_found", `No key file ${keyPath}: only the key that signed ${ref} (${appFingerprint(manifest.publisher)}) revokes its versions`);
  const key = readKey(keyPath, "publisher");
  if (key.key !== manifest.publisher) {
    throw refused(`${keyPath} is not the publisher key of ${ref} (${appFingerprint(manifest.publisher)}): a revocation by any other key is refused by every client`, { reason: "signature-key" });
  }

  const statement = (digests.length
    ? { ghostlyRevoke: 1, app: ref, digests }
    : { ghostlyRevoke: 1, app: ref, upTo: what.upTo }) as AppRevokeStatement;
  if (what.reason !== undefined) statement.reason = what.reason;
  const problem = checkAppRevokeStatement(statement);
  if (problem) throw refused("Not a revocation a client reads", { reason: "bad-revocation", detail: problem });

  // Each revocation's signature is checked once: the held list's are not checked again when the new list is read back.
  const checked = new Set<string>();
  let list: SignedAppRevocation[] = [];
  if (existsSync(listPath)) {
    const held = readAppRevocations(readFolderFile(listPath), checked);
    if (!held.ok) throw refused(`${listPath} is there and is not a valid ghostly-revoke.json: fix or move it first`, held);
    list = held.revocations;
  }
  const signed = await signAppRevocation(statement, key.signer);
  // A held list made before the digests were sorted may hold them in another order: compared sorted too.
  const sorted = (s: AppRevokeStatement) => canonicalJson("digests" in s ? { ...s, digests: [...s.digests].sort() } : s);
  const same = list.some((r) => sorted(r.statement) === sorted(signed.statement));
  if (!same) {
    if (list.length >= APP_STATEMENT_LIMITS.revocations) throw refused(`${listPath} holds ${list.length} revocations already`, { reason: "bad-revocation", detail: `at most ${APP_STATEMENT_LIMITS.revocations}` });
    list = [...list, signed];
    const bytes = canonicalJsonBytes(list);
    const check = readAppRevocations(bytes, checked);
    if (!check.ok) throw refused("The revocation list made is not valid", check);
    writeWhole(listPath, bytes);
  }
  const covers = digests.length
    ? { digests, current: digests.includes(read.bundle.digest) }
    : { upTo: what.upTo, current: manifest.sequence <= what.upTo! };
  return { app: ref, ...covers, ...(what.reason !== undefined ? { reason: what.reason } : {}), added: !same, revocations: list.length, file: listPath };
}

// ---------- store indexes ----------

/**
 * `store sign <index> --key <file> [--out <dir>]`: a store index written by hand (any JSON layout; `key` may be left
 * out and is then the signing key's) becomes `ghostly-store.json`, canonical, and `ghostly-store.sig`, in `--out` or
 * beside the index. It is read back as a client reads it (`expires` at most 90 days ahead), and refused when the index
 * already there has a higher `sequence`, or the same one with other content, or is signed by another key (another
 * store is another `--out`), or when a `ghostly-store.json` or `.sig` there does not read as a signed index. The key is
 * made only when neither is there, and never read or made inside the output folder, which is published.
 */
export async function signStore(indexArg: string, keyArg: string, outArg?: string, now = Math.floor(Date.now() / 1000)): Promise<Record<string, unknown>> {
  const indexPath = userPath(indexArg);
  const keyPath = userPath(keyArg);
  const outDir = userPath(outArg ?? dirname(indexPath));
  let text: string, value: unknown;
  try { text = Buffer.from(readStoreFile(indexPath)).toString("utf8"); value = JSON.parse(text); } catch (error) {
    if (error instanceof SyntaxError) throw new CliError("bad_request", `${indexPath} is not JSON: ${error.message}`);
    throw localFileError(error, indexPath) ?? error;
  }
  refuseRepeatedKey(indexPath, text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CliError("bad_request", `${indexPath} is not a JSON object`);
  const index = value as Record<string, unknown>;
  // The folder is published (a repository served raw): a store key there signs any index for every client of the store.
  if (isInside(outDir, keyPath)) {
    throw refused(`${keyPath} is inside ${outDir}, which is published: keep the store key outside the store's folder (and its repository)`, { reason: "private-key" });
  }

  // The index this one follows, when the folder holds a signed one: a store is its key, so only that key signs over it.
  const indexOut = join(outDir, STORE_INDEX_FILE), sigOut = join(outDir, STORE_SIG_FILE);
  // Each revocation's signature is checked once, though the held index, the new one and its read-back all carry it.
  const checked = new Set<string>();
  let held: AppStoreReading | null = null;
  // A pair there that does not read as a signed index (one of the two missing, or damaged) is not written over, as
  // `app publish` does not write over a bundle it cannot read: its sequence and key are not known, so neither is a rollback.
  let unread: CliError | null = null;
  const heldIndex = existsSync(indexOut) ? readStoreFile(indexOut) : null;
  const heldSig = existsSync(sigOut) ? readStoreFile(sigOut) : null;
  if (heldIndex || heldSig) {
    const read = !heldIndex ? { ok: false as const, reason: "missing-file", detail: `no ${STORE_INDEX_FILE}` }
      : !heldSig ? { ok: false as const, reason: "bad-signature-statement", detail: `no ${STORE_SIG_FILE}` }
      : readAppStore(heldIndex, heldSig, now, undefined, checked);
    if (read.ok) held = read.store;
    else unread = refused(`${heldIndex ? indexOut : sigOut} is there and is not a signed store index: move ${STORE_INDEX_FILE} and ${STORE_SIG_FILE} away, or name another --out`, read);
  }

  let key: LoadedKey;
  refuseKeyLink(keyPath);
  if (existsSync(keyPath)) key = readKey(keyPath, "store");
  else if (index.key !== undefined) throw new CliError("not_found", `No key file ${keyPath}: the index names the store key ${typeof index.key === "string" ? appFingerprint(index.key) : JSON.stringify(index.key)}`);
  else if (unread) throw unread;
  else if (held) throw new CliError("not_found", `No key file ${keyPath}: ${indexOut} is signed by ${appFingerprint(held.index.key)}, and only that key signs its next index`);
  else key = makeKey("store");
  if (index.key !== undefined && index.key !== key.key) {
    throw refused(`${indexPath} names another store key than ${keyPath}'s (${appFingerprint(key.key)})`, { reason: "store-key" });
  }
  if (held && held.index.key !== key.key) {
    throw refused(`${indexOut} is signed by another store key (${appFingerprint(held.index.key)}) than ${keyPath}'s (${appFingerprint(key.key)}): a store is its key; sign with that key, or give another --out for another store`, { reason: "store-key" }, { held: held.index.key });
  }
  index.key = key.key;

  const valid = checkAppStoreIndex(index, { strict: true }, checked);
  if (!valid.ok) throw refused(`${indexPath} is not a valid store index`, valid);
  for (const listing of (index as unknown as AppStoreIndex).apps) {
    const url = tokenLink(listing.urls);
    if (url) throw refused(`${indexPath} lists ${saidUrl(url)} for ${listing.ref}, whose query or fragment is where a private repository's token rides, and a store index is public: list the app's link in a public repository, with no query`, { reason: "private-link", detail: "apps: urls" });
  }
  const { indexBytes, sigBytes } = await signAppStore(index as unknown as AppStoreIndex, key.signer, checked);
  const read = readAppStore(indexBytes, sigBytes, now, key.key, checked);
  if (!read.ok) throw refused(`${indexPath} would be refused by a client`, read);
  // The format takes 16 MiB, but a client reads at most `storeIndexBytes` of an index (4 MiB in phase 1): past it, every
  // one refuses the whole store as too large.
  if (indexBytes.length > APP_FETCH_LIMITS.storeIndexBytes) {
    throw refused(`${indexPath} would be refused by a client`, { reason: "too-large", detail: `${indexBytes.length} bytes signed, a client reads at most ${APP_FETCH_LIMITS.storeIndexBytes} (4 MiB)` });
  }
  const store = read.store;
  // Unless the signature there is this one's bytes (Ed25519 is deterministic): a run stopped between the signature's
  // rename and the index's, signed again. Not the index's bytes: a held index edited in place is this one's bytes too,
  // and its own signature is the only trace of the sequence it held.
  if (unread && !(heldSig && Buffer.from(heldSig).equals(sigBytes))) throw unread;

  let previous: number | null = null;
  if (held) {
    previous = held.index.sequence;
    const decision = appStoreDecision(
      { key: key.key, sequence: held.index.sequence, digest: held.digest },
      { key: key.key, sequence: store.index.sequence, digest: store.digest },
    );
    if (decision === "rollback" || decision === "equivocation") {
      throw refused(`${indexOut} already holds sequence ${held.index.sequence} of this store: ${decision === "rollback" ? "a lower one is refused by every client" : "the same one with other content is refused as equivocation"}; raise sequence`, { reason: decision }, { held: held.index.sequence });
    }
  }

  // The signature first, so a run stopped before the index leaves what a run again tells apart (above); once it is
  // written the key stays: the signature names it, and a run again signs with it.
  saveKeyThen(keyPath, key, () => {
    mkdirSync(outDir, { recursive: true });
    writeWhole(sigOut, sigBytes);
  });
  writeWhole(indexOut, indexBytes);
  const notes = [
    ...(key.created ? [madeKeyNote(keyPath, "store", key.key)] : []),
    ...(store.expired ? [`expires (${new Date(store.index.expires * 1000).toISOString()}) is past: clients still install from it and say the store was not updated since then`] : []),
    // A client installs a listing only from the URLs on the hosts it reads from (isAppFetchUrl).
    ...store.index.apps.filter((app) => !app.urls.some(isAppFetchUrl)).map((app) => `${app.ref} has no URL a client reads from (${APP_FETCH_HOSTS.join(" or ")}): clients list it and cannot install it; add one there`),
  ];
  return {
    key: key.key, fingerprint: appFingerprint(key.key), name: store.index.name, kind: store.index.kind,
    sequence: store.index.sequence, previous, expires: store.index.expires, expired: store.expired,
    apps: store.index.apps.length, removed: store.index.removed.length, revoked: store.index.revoked.length,
    digest: store.digest, index: indexOut, sig: sigOut, keyCreated: key.created,
    ...(notes.length ? { warning: notes.join("; ") } : {}),
  };
}
