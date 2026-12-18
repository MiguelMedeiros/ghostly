/**
 * What the service worker does with a request. Pure, so it is tested without a worker (apps/ui/src/test/pwa/).
 *
 * An allowlist: the worker answers from its cache only what the build made (the app shell and the hashed
 * files under `/assets/`), and the share target's POST. Everything else goes to the network as if there were
 * no worker, and nothing it fetches is ever stored: messages, relay and DHT traffic, wallet and API calls,
 * other origins, the update check, the sign-in callback. An invite's keys ride in the address's fragment,
 * which never reaches a worker at all; the shell is the same file for every address.
 */

import { sanitizeFileName } from "../../../../packages/core/src/files";

/** Where the operating system posts what is shared into the installed app (manifest `share_target`). */
export const SHARE_TARGET_PATH = "/share-target";

/** Where the app picks a shared item up once the worker has it. */
export const SHARED_ROUTE = "/#/shared";

/** The prefix of every cache this worker owns; the build id follows it. */
export const CACHE_PREFIX = "ghostly-shell-";

export type Route =
  /** The app's page, from the cache (the version this worker was built with). */
  | "shell"
  /** A file of the build, precached at install. */
  | "precache"
  /** A hashed file of the build that was not precached (wallet wasm, …): cached the first time it is fetched. */
  | "asset"
  /** Something shared into the app from another one. */
  | "share"
  /** Not the worker's business: the network, uncached. */
  | "pass";

export interface RequestLike {
  method: string;
  url: string;
  mode?: string;
  /** Whether it asks for part of a file (a media element does): answered by the server, which answers 206. */
  range?: boolean;
}

/**
 * Paths of this origin that always go to the network, whatever else would match. `/version.json` is how a
 * tab learns about a deploy, so a cached answer would hide every update; the sign-in callback carries a
 * provider's answer; the worker's own script is the browser's to fetch; the mini-app runner's sandbox is in its
 * server's header (WISP 1200), which a cached copy could lose.
 */
const NEVER = new Set(["/version.json", "/oidc-callback.html", "/sw.js", "/app-frame.html", "/app-frame-net.html", "/app-frame-unguarded.html",
  // What a contact's app origin is served (src/svc/): never the app's own, so never in its cache.
  "/ghostly-services-sw.js", "/_ghostly-svc/bridge.html", "/_ghostly-svc/bridge.js"]);

/** Pages that are the app: its root and its file. Any other path is a static file, or nothing. */
const APP_PAGES = new Set(["/", "/index.html"]);

export function classify(request: RequestLike, origin: string, precached: ReadonlySet<string>): Route {
  let url: URL;
  try { url = new URL(request.url); } catch { return "pass"; }
  if (url.origin !== origin) return "pass";
  const path = url.pathname;

  if (request.method === "POST") return path === SHARE_TARGET_PATH ? "share" : "pass";
  if (request.method !== "GET") return "pass";
  if (NEVER.has(path) || request.range) return "pass";

  // A page load of the app (the router lives in the fragment, so every screen is `/`). A query on it is not the
  // app's (the app puts nothing there), so it goes to the server as it is.
  if (request.mode === "navigate") return APP_PAGES.has(path) && !url.search ? "shell" : "pass";

  // Precached files are stored under their bare path; a query string makes it another request.
  if (url.search) return "pass";
  if (precached.has(path)) return "precache";
  // A source map is for the devtools, not the app: never kept, and its 404 after a deploy says nothing to the page.
  if (path.startsWith("/assets/") && !path.includes("..") && !path.endsWith(".map")) return "asset";
  return "pass";
}

/**
 * Packages only the Desktop app runs: the language detector translation reads messages with (lib/translateDetector.ts),
 * 2 MiB. The web build bundles it with the screens it shares, but translation is Desktop only (`translateOffered`), so
 * the web never loads it.
 */
const DESKTOP_ONLY_PACKAGES = ["@qvac/langdetect-text", "tinyld"];

/** The build's chunks that are Desktop's alone, by the modules they are made of: every one of them is from those packages. */
export function desktopOnlyFiles(bundle: Iterable<{ type: string; fileName: string; moduleIds?: readonly string[] }>): string[] {
  const desktops = (id: string) => DESKTOP_ONLY_PACKAGES.some((name) => id.replace(/\\/g, "/").includes(`/node_modules/${name}/`));
  return [...bundle].filter((file) => file.type === "chunk" && !!file.moduleIds?.length && file.moduleIds.every(desktops)).map((file) => file.fileName);
}

/**
 * What only an online flow loads, by module id: a Pubky approval (it waits on a relay for a remote signer) and the
 * homeserver reads, a Keet proof (signed for, or checked from, a contact on a live channel), a device handoff's PAKE
 * (both devices online), the USDT and Ark wallets' adapters and SDK (nothing without their RPC or Ark server; their
 * wasm is not precached either), and a group call's LiveKit client with its E2EE worker (a call joins with a pass the
 * node hands out, WISP 602). 3 MiB of the build: cached the first time one is used, not at install.
 */
const ONLINE_ONLY_MODULES = [
  "/node_modules/@synonymdev/pubky/", "/proofs/pubky.ts", "/node_modules/keet-identity-key/", "/node_modules/@serenity-kit/opaque/", "/node_modules/@arkade-os/sdk/",
  "/paymentAdapters/usdt.ts", "/paymentAdapters/arkade.ts", "/hooks/groupCallLivekit.ts",
];

/**
 * The PLS Escrow Studio's strings in one language, a chunk of its own (`loadStudioLocale`). English is in the Studio's
 * chunk. The build names these `plsEscrowStudio_<language>-<hash>.js` (`chunkFileName`): left to their module's name
 * they were `fr-<hash>.js`, the name of the app's own French, and one language's files looked like another's.
 */
export const STUDIO_LANGUAGE_MODULE = /\/apps\/ui\/src\/miniapps\/plsEscrowStudio\/i18n\/([a-z]{2})\.json$/;

/**
 * The escrow card's strings in one language (the bar and the create dialog, `loadEscrowCardLocale`), named
 * `escrowCard_<language>-<hash>.js` the same way. English is in the card's chunk.
 */
export const ESCROW_CARD_LANGUAGE_MODULE = /\/apps\/ui\/src\/components\/escrowCard\/i18n\/([a-z]{2})\.json$/;

/**
 * The emoji's names and keywords in one language (CLDR's, `loadEmojiNames` in apps/ui/src/lib/emoji.ts), named
 * `emojiNames_<language>-<hash>.js` the same way. English is emoji-mart's data set, which the emoji panel loads.
 */
export const EMOJI_NAMES_LANGUAGE_MODULE = /\/apps\/ui\/src\/lib\/emojiNames\/([a-z]{2})\.json$/;

/**
 * A language's dictionaries, each a chunk of its own: the app's (`loadLocale`; English is in the entry), the Studio's,
 * the escrow card's and the emoji's names. Their chunks are the app's to precache, so their languages are the
 * language's files: the install takes the person's own, and they open offline in it.
 */
const LANGUAGE_MODULES = [/\/apps\/ui\/src\/locales\/([a-z]{2})\/index\.ts$/, STUDIO_LANGUAGE_MODULE, ESCROW_CARD_LANGUAGE_MODULE, EMOJI_NAMES_LANGUAGE_MODULE];

/** The file name of the languages that are not the app's own, by their module. */
const NAMED_LANGUAGES: readonly [RegExp, string][] = [[STUDIO_LANGUAGE_MODULE, "plsEscrowStudio"], [ESCROW_CARD_LANGUAGE_MODULE, "escrowCard"], [EMOJI_NAMES_LANGUAGE_MODULE, "emojiNames"]];

/**
 * A chunk's file name in the web build: `assets/[name]-[hash].js`, Vite's own, but a Studio, escrow card or emoji names language's
 * (see `STUDIO_LANGUAGE_MODULE`).
 */
export function chunkFileName(chunk: { facadeModuleId?: string | null }): string {
  const id = chunk.facadeModuleId?.replace(/\\/g, "/") ?? "";
  for (const [module, name] of NAMED_LANGUAGES) {
    const language = module.exec(id)?.[1];
    if (language) return `assets/${name}_${language}-[hash].js`;
  }
  return "assets/[name]-[hash].js";
}

/** The language every build carries in its entry, so it has no files of its own to precache. */
export const ENTRY_LANGUAGE = "en";

export interface BundleFile {
  type: string;
  fileName: string;
  isEntry?: boolean;
  facadeModuleId?: string | null;
  imports?: readonly string[];
  dynamicImports?: readonly string[];
  /** The files a chunk names by URL (a worker it starts, `new URL(…, import.meta.url)`), as Vite records them. */
  viteMetadata?: { importedAssets?: ReadonlySet<string> } | null;
  /** An asset's content: the app's page (`index.html`) names the scripts it loads. */
  source?: string | Uint8Array;
}

/**
 * The scripts the app's page loads, by file name: its module scripts and modulepreloads. Vite drops an entry chunk that is
 * nothing but imports (the `main` group took its code) and names those in the page instead, so the page, not an entry
 * chunk, is where the app starts.
 */
function pageScripts(bundle: readonly BundleFile[]): string[] {
  const page = bundle.find((file) => file.type === "asset" && file.fileName === "index.html")?.source;
  const html = typeof page === "string" ? page : page ? new TextDecoder().decode(page) : "";
  return [...html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*rel="modulepreload"[^>]*\shref)="\/?(assets\/[^"]+\.js)"/g)].map(([, name]) => name!);
}

/**
 * The build's chunks the install leaves to their first use: those only reached through a dynamic import of an
 * online-only module (`onlineOnly`) or of a language (`languages`, by language: the install takes the person's own,
 * `installList`). Walked from the entries and the scripts the app's page loads, along every import but those: a chunk
 * any other path reaches is kept. A file an online-only chunk names by URL (its worker) is online-only too, unless a
 * kept chunk names it as well.
 */
export function optionalFiles(bundle: Iterable<BundleFile>): { onlineOnly: string[]; languages: Record<string, string[]> } {
  const files = [...bundle];
  const chunks = new Map(files.filter((file) => file.type === "chunk").map((file) => [file.fileName, file]));
  const facade = (file: BundleFile) => file.facadeModuleId?.replace(/\\/g, "/") ?? "";
  const languageOf = (file: BundleFile) => LANGUAGE_MODULES.map((module) => module.exec(facade(file))?.[1]).find(Boolean);
  const door = (file: BundleFile) => languageOf(file) !== undefined || ONLINE_ONLY_MODULES.some((id) => facade(file).includes(id));
  const walk = (from: readonly string[], seen: Set<string>, stopAtDoors: boolean) => {
    const queue = [...from];
    while (queue.length) {
      const file = chunks.get(queue.pop()!);
      if (!file || seen.has(file.fileName)) continue;
      seen.add(file.fileName);
      queue.push(...(file.imports ?? []));
      queue.push(...(file.dynamicImports ?? []).filter((name) => !stopAtDoors || !chunks.has(name) || !door(chunks.get(name)!)));
    }
    return seen;
  };
  const kept = walk([...[...chunks.values()].filter((file) => file.isEntry).map((file) => file.fileName), ...pageScripts(files)], new Set(), true);
  const languages: Record<string, string[]> = {};
  for (const file of chunks.values()) {
    const language = languageOf(file);
    if (language === undefined || kept.has(file.fileName)) continue;
    // A language may have several (the app's and the Studio's): its files are all of theirs.
    const own = [...walk([file.fileName], new Set(), false)].filter((name) => !kept.has(name));
    languages[language] = [...new Set([...(languages[language] ?? []), ...own])].sort();
  }
  const ofLanguages = new Set(Object.values(languages).flat());
  const onlineChunks = [...chunks.keys()].filter((name) => !kept.has(name) && !ofLanguages.has(name));
  const assetsOf = (names: Iterable<string>) => [...names].flatMap((name) => [...(chunks.get(name)?.viteMetadata?.importedAssets ?? [])]);
  const keptAssets = new Set(assetsOf([...kept, ...ofLanguages]));
  const onlineAssets = assetsOf(onlineChunks).filter((name) => !keptAssets.has(name));
  const onlineOnly = [...new Set([...onlineChunks, ...onlineAssets])].sort();
  return { onlineOnly, languages };
}

/** A hashed file's name without its digest (`/assets/fr-Ab12Cd34.js` → `/assets/fr`): the same file of another build. */
const stem = (path: string) => path.replace(/-[^/]*$/, "");

/**
 * What the install fetches: the precache, and the files of the languages this browser reads in. That is the first of
 * its languages the app speaks (`browserLanguage`, a new profile's language), and any language the previous build's
 * cache held (`held`, its paths): a page reading in it fetched it, so it opens in it offline after a deploy too. A cache
 * holding every language is a build's that precached them all: the person's is one of them, maybe not the browser's, so
 * every language is taken (about 1.8 MB, for those updating from such a build).
 */
export function installList(precache: readonly string[], languages: Readonly<Record<string, readonly string[]>>, browser: readonly string[], held: readonly string[] = []): string[] {
  const wanted = new Set<string>();
  for (const tag of browser) {
    const base = tag?.toLowerCase().split("-")[0] ?? "";
    if (base !== ENTRY_LANGUAGE && !Object.prototype.hasOwnProperty.call(languages, base)) continue;
    wanted.add(base);
    break;
  }
  const heldStems = new Set(held.map(stem));
  const read = Object.keys(languages).filter((language) => languages[language]!.some((file) => heldStems.has(stem(file))));
  for (const language of read) wanted.add(language);
  return [...new Set([...precache, ...[...wanted].flatMap((language) => languages[language] ?? [])])];
}

/**
 * The files of the language a page says it reads in (`keep-language`): none for English (in the entry), a language
 * the build does not have, or anything that is not a language's name.
 */
export function languageFiles(languages: Readonly<Record<string, readonly string[]>>, language: unknown): readonly string[] {
  return typeof language === "string" && Object.prototype.hasOwnProperty.call(languages, language) ? languages[language]! : [];
}

/**
 * What the build precaches: the app's page, its hashed files except the WebAssembly (wallets load theirs when
 * one is used, and they are most of the build's weight), the Desktop-only chunks and the optional ones (`leaveOut`), and the static
 * files beside it. Never the update check, the sign-in callback or the worker itself.
 */
export function precacheList(files: readonly string[], leaveOut: readonly string[] = []): string[] {
  const left = new Set(leaveOut.map((file) => "/" + file.replace(/^\/+/, "")));
  const paths = files
    .map((file) => "/" + file.replace(/^\/+/, ""))
    .filter((path) => !NEVER.has(path) && !left.has(path))
    .filter((path) => !/\.(wasm|map)$/.test(path))
    .filter((path) => path !== "/index.html");
  return ["/", ...new Set(paths)].sort((a, b) => (a === "/" ? -1 : b === "/" ? 1 : a.localeCompare(b)));
}

/**
 * What the worker is built with, from the public folder's files and the bundle: the precache, each language's files
 * (but English's, in the entry), which the install takes for the person's language only (`installList`), and the
 * build's other hashed files (`lazy`: the WebAssembly, the online-only chunks), kept on their first use (`asset`).
 * `bundle` is read before Vite's own `generateBundle`, its entry chunks still there for the walk (`optionalFiles`);
 * `written`, when given, is what the build writes after it: a name it dropped (an entry chunk that was only imports,
 * named in index.html instead) is in no list, as one 404 fails the install.
 */
export function serviceWorkerFiles(publicFiles: readonly string[], bundle: readonly (BundleFile & { moduleIds?: readonly string[] })[], written?: readonly string[]): { precache: string[]; languages: Record<string, string[]>; lazy: string[] } {
  const { onlineOnly, languages } = optionalFiles(bundle);
  const kept = written && new Set(written.map((file) => "/" + file.replace(/^\/+/, "")));
  const writes = (path: string) => !kept || !path.startsWith("/assets/") || kept.has(path);
  const leaveOut = [...desktopOnlyFiles(bundle), ...onlineOnly, ...Object.values(languages).flat()];
  const precache = precacheList([...publicFiles, ...bundle.map((file) => file.fileName)], leaveOut).filter(writes);
  const byLanguage = Object.fromEntries(Object.entries(languages).map(([language, files]) => [language, files.map((file) => "/" + file.replace(/^\/+/, "")).filter(writes)]));
  const installed = new Set([...precache, ...Object.values(byLanguage).flat()]);
  const lazy = [...new Set(bundle.map((file) => "/" + file.fileName.replace(/^\/+/, "")))]
    .filter((path) => path.startsWith("/assets/") && !path.endsWith(".map") && !installed.has(path) && writes(path))
    .sort();
  return { precache, languages: byLanguage, lazy };
}

/**
 * The files the install takes from the caches of earlier builds (`held`, path → cache) instead of the network: a hashed
 * file has a digest of its content in its name, so the copy an older cache holds is the file. The browser's HTTP cache
 * may have let it go: the worker answered from its own cache since, so nothing read it, and clearing the browser's
 * cached files empties it but not the worker's. Those it needs (`wanted`), and those it keeps on first use (`lazy`) that
 * an earlier build kept: the next use of a wallet does not download its WebAssembly again. Never the files whose
 * names stay from one deploy to the next (`precacheMode`).
 */
export function carriedOver(wanted: readonly string[], lazy: readonly string[], held: ReadonlyMap<string, string>): string[] {
  return [...new Set([...wanted, ...lazy])].filter((path) => precacheMode(path) === "default" && held.has(path));
}

/**
 * How the install asks for a precached file. A file under `/assets/` has a digest of its content in its name and the
 * server calls it immutable, so the copy the browser already holds is the file: the page has just loaded most of
 * them, and a deploy changes few. Asked past the HTTP cache, every one of them is downloaded again, at the first
 * visit and at each deploy. The page and the files beside it keep their names from one deploy to the next, so those
 * are asked past it (`reload`): the shell is this deploy's and not an older copy.
 */
export function precacheMode(path: string): "default" | "reload" {
  return path.startsWith("/assets/") ? "default" : "reload";
}

/**
 * What the worker does with the server's answer for a hashed file it did not precache. `store`: the whole file, this
 * origin's, kept for next time. `gone`: the server no longer has it (a 404 under `/assets/`, whose names carry a digest
 * of their content, means a deploy replaced this build), so the open pages are told to look for the new version now.
 * `pass`: anything else (a range, a server error, a cross-origin opaque answer), left alone.
 */
export function assetAnswer(response: { status: number; type: string }): "store" | "gone" | "pass" {
  if (response.type !== "basic") return "pass";
  if (response.status === 200) return "store";
  return response.status === 404 ? "gone" : "pass";
}

/** A shared item as the manifest's `share_target` params name it. */
export interface SharedItem {
  title: string;
  text: string;
  url: string;
  files: File[];
  /** Files left out as too large, by name (`""`: not known, a body over `MAX_SHARE_BYTES` is never read). */
  leftOut?: string[];
  /** The names of the files past `MAX_SHARED_FILES`, left out: the picker says so. */
  pastLimit?: string[];
}

/** A share too large to read: nothing of it comes, and the picker says a file was too large. */
export const TOO_LARGE_SHARE: SharedItem = { title: "", text: "", url: "", files: [], leftOut: [""] };

/** Most files one share brings; larger shares keep their first ones, and name the rest. */
export const MAX_SHARED_FILES = 32;

/**
 * The most one share may bring, all of it together. Any website can post to the share target (a form can), and the
 * worker holds what arrives in memory, so a larger body is not read on: it is dropped whole.
 */
export const MAX_SHARE_BYTES = 64 * 1024 * 1024;

/**
 * A share target POST's body, read up to `max` bytes: null past that (the rest is never read), or when the body
 * says up front that it is larger.
 */
export async function readShareBody(request: { body: ReadableStream<Uint8Array> | null; headers: { get(name: string): string | null } }, max = MAX_SHARE_BYTES): Promise<Blob | null> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return new Blob([]);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) return null;
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new Blob(chunks as BlobPart[]);
}

/** Most names of the files past `MAX_SHARED_FILES` a share keeps; the rest are counted (`+N`). */
export const MAX_PAST_LIMIT_NAMES = 8;

/**
 * A posted file's name as the picker and the composer show it: the one a chat would give it (`sanitizeFileName`,
 * at most 200 characters, no invisible or direction marks). A website picks it, of any length; no file system keeps a
 * name past a few hundred bytes, so only its start is read.
 */
function shareFileName(name: string): string {
  return sanitizeFileName(name.slice(0, 1024));
}

/**
 * What a share target POST carries, bounded: files that are files with clean names, `max` bytes of them in all. Files
 * past the count cap are only named (`pastLimit`): the first `MAX_PAST_LIMIT_NAMES`, then how many more (`+N`). Texts
 * come whole: the body they came in is already bounded (`readShareBody`), and a text too long for one message goes as
 * a text file from the composer.
 */
export function readShare(form: FormData, max = MAX_SHARE_BYTES): SharedItem {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  let room = max;
  const files: File[] = [];
  const pastLimit: string[] = [];
  let pastNamed = 0;
  for (const value of form.getAll("files")) {
    if (typeof value === "string" || !(value.size >= 0)) continue;
    if (files.length >= MAX_SHARED_FILES) {
      pastNamed += 1;
      if (pastNamed <= MAX_PAST_LIMIT_NAMES) pastLimit.push(shareFileName(value.name));
      continue;
    }
    if (value.size > room) break;
    room -= value.size;
    const name = shareFileName(value.name);
    // The same bytes under the clean name: a File is a view of its Blob, nothing is copied.
    files.push(name === value.name ? value : new File([value], name, { type: value.type, lastModified: value.lastModified }));
  }
  if (pastNamed > MAX_PAST_LIMIT_NAMES) pastLimit.push(`+${pastNamed - MAX_PAST_LIMIT_NAMES}`);
  return { title: text("title"), text: text("text"), url: text("url"), files, ...(pastLimit.length > 0 && { pastLimit }) };
}

/** Where a profile's push-only worker is registered: its own scope, so each profile has its own subscription. */
export const PUSH_SCOPE_PREFIX = "/push/";

/** The scope of a profile's push worker (`""` is the default profile). */
export function pushScope(profile: string): string {
  return `${PUSH_SCOPE_PREFIX}${encodeURIComponent(profile || "default")}/`;
}

/** The profile a worker's scope is for, or null for the app's own worker (scope `/`). */
export function pushScopeProfile(scope: string): string | null {
  let path: string;
  try { path = new URL(scope).pathname; } catch { return null; }
  const match = path.match(/^\/push\/([^/]+)\/$/);
  if (!match) return null;
  const profile = decodeURIComponent(match[1]!);
  return profile === "default" ? "" : profile;
}

/**
 * How often one token may make a wake-up buzz. Senders keep to one wake-up per contact per 5 minutes, but a contact
 * who does not could otherwise fill the screen with "Incoming call" notices that stay until dismissed. Past the gap
 * the next one shows; inside it the notice already on screen is kept, with no new sound.
 */
export const WAKE_NOTICE_GAP_MS = { call: 30_000, message: 5 * 60_000, online: 30 * 60_000 } as const;

/** Whether a wake-up of this kind (true: a call; "online": an online notice) may show now, given when this token last showed one of its kind. */
export function wakeNoticeDue(lastShown: number | undefined, call: boolean | "online", now: number): boolean {
  if (lastShown === undefined || lastShown > now) return true;
  return now - lastShown >= WAKE_NOTICE_GAP_MS[call === "online" ? "online" : call ? "call" : "message"];
}

/** A notice the push worker shows. `quiet`: no sound, no vibration, nothing that stays up (a device that is not the active one). */
export interface PushNotice {
  title: string;
  body: string;
  tag: string;
  call: boolean;
  quiet?: true;
  data: { path: string; profile: string };
}

/** The device state as the worker read it (`deviceState.ts`); null for a profile on one device. */
export interface NoticeDevice {
  state: string;
  /** The active device's name, when it is another one. */
  active?: string;
  /** The tokens this device gave its other devices, each with that device's name. */
  tokens: Record<string, string>;
  /** The chats' tokens the active device still hands out; a token not among them shows no notice of its own. Absent: any. */
  allowed?: string[];
}

/** Words the worker uses when no page of this profile ever wrote its own (a device that was never active). */
export const DEVICE_NOTICE_DEFAULTS = {
  standby: "New message. Active on {device}.",
  standbyCall: "Call for you. Active on {device}.",
  standbyUnnamed: "New message. Open Ghostly on your active device.",
  standbyCallUnnamed: "Call for you. Open Ghostly on your active device.",
  takeover: "{device} wants to take over. Open Ghostly.",
  moveHere: "{device} wants to move this profile here. Open Ghostly.",
} as const;

const fill = (template: string, device: string) => template.split("{device}").join(device);

/**
 * What a push shows in a profile on several devices (WISP 06 § Push and the phone), on top of `wakeNotice`:
 *
 * - **A wake-up from another of the person's devices** (`device`): shown only for a token this device gave one of its
 *   own devices, naming it: "<device> wants to take over" where this one is active, "<device> wants to move this profile
 *   here" where it is not. The `d` flag alone proves nothing: anyone holding the subscription could set it.
 * - **A device that is not the active one never rings**: a message or a call shows "New message. Active on <device>." or
 *   "Call for you. Active on <device>.", quietly, and a tap opens the standby screen. Once the active device said which
 *   chats' tokens it hands out (`allowed`), only those show: a chat deleted or muted there stays quiet here. Before it
 *   said, any well-formed wake-up shows (a chat made on the active device has a token this one never knew), except one
 *   this device knows for a muted chat. A removed device shows no notice of its own. In every such case the worker shows `quietWakeNotice`.
 * - **The active device, or a profile on one device**: today's notices (`wakeNotice`).
 */
export function pushNotice(
  wake: { token: string; kind: "message" | "call" | "online" | "device" } | null,
  found: Parameters<typeof wakeNotice>[0],
  device: NoticeDevice | null,
  options: { now: number; appVisible: boolean; profile: string; text?: Partial<Record<keyof typeof DEVICE_NOTICE_DEFAULTS, string>> & { title?: string } },
): PushNotice | null {
  if (!wake) return null;
  const text = { ...DEVICE_NOTICE_DEFAULTS, ...Object.fromEntries(Object.entries(options.text ?? {}).filter(([, value]) => typeof value === "string" && value)) };
  const title = options.text?.title || "Ghostly";
  const home = { path: "/", profile: options.profile };
  const runs = !device || device.state === "active";
  if (wake.kind === "device") {
    // Only a token of its own: one that names what every object has (`__defineGetter__`) is no device's.
    if (!device || !Object.prototype.hasOwnProperty.call(device.tokens, wake.token) || options.appVisible) return null;
    const name = device.tokens[wake.token] || "Ghostly";
    return { title, body: fill(runs ? text.takeover : text.moveHere, name), tag: `device:${options.profile}`, call: false, data: home };
  }
  if (runs) return wakeNotice(found, { now: options.now, appVisible: options.appVisible, profile: options.profile, kind: wake.kind });
  // A contact online is news only where the person is: the active device. Here it has no notice of its own (the worker
  // shows `quietWakeNotice`).
  if (device.state === "removed" || options.appVisible || wake.kind === "online") return null;
  // A chat deleted or muted on the active device, or a token nobody hands out any more (a removed device's): nothing.
  if (device.allowed && !device.allowed.includes(wake.token)) return null;
  const muted = found?.entry.mutedUntil;
  if (muted === "forever" || (typeof muted === "number" && muted > options.now)) return null;
  const call = wake.kind === "call" && (!found || found.entry.path.startsWith("/chat/"));
  const body = device.active ? fill(call ? text.standbyCall : text.standby, device.active) : (call ? text.standbyCallUnnamed : text.standbyUnnamed);
  return { title, body, tag: `standby:${options.profile}`, call: false, quiet: true, data: home };
}

/**
 * What a push with nothing of its own to show shows (WISP 401 § Wake-up push): the app's name alone, quietly, one per
 * profile, replaced in place. Browsers end a subscription whose pushes show nothing, so the worker never shows nothing.
 */
export function quietWakeNotice(profile: string, title?: string): Omit<PushNotice, "quiet"> {
  return { title: title || "Ghostly", body: "", tag: quietWakeTag(profile), call: false, data: { path: "/", profile } };
}

/** The tag of a profile's quiet notice (`quietWakeNotice`): a notice of the profile that says something closes it. */
export function quietWakeTag(profile: string): string {
  return `quiet:${profile}`;
}

/** The tag of a chat's wake-up notice, one per kind: an online notice never replaces a "New message", nor either a call. */
export function wakeTag(kind: "wake" | "wake-call" | "wake-online", profile: string, path: string): string {
  return `${kind}:${profile}:${path}`;
}

/**
 * The wake-up notices of a chat that are stale once the person has it on screen: its "New message" and its online
 * notice. A call's is not among them: it says the caller is waiting, and it stays while the call rings.
 */
export function seenChatWakeTags(profile: string, path: string): string[] {
  return [wakeTag("wake", profile, path), wakeTag("wake-online", profile, path)];
}

/**
 * What a wake-up shows (WISP 401 § Wake-up push): "New message" for a chat the token names, or no notice of its own
 * (the worker shows `quietWakeNotice`) for a token this profile no longer knows (a contact it stopped sharing with),
 * for a muted chat, and while the app is on screen (it is live, and the message arrives by itself). Never a sender or
 * any text of the message.
 * An online notice (revision 2026-10-27) names the contact only by the name the table already holds for that chat,
 * else "A contact is online"; only for a 1:1 chat, under a tag of its own so it never replaces a "New message".
 * With "Notify me when a contact comes online" turned off here (`onlineOff`, written by the page), an online push has no
 * notice of its own (the worker shows `quietWakeNotice`): a contact that has not heard of the switch yet still sends one.
 */
export function wakeNotice(found: { entry: { path: string; name?: string; mutedUntil?: number | "forever" }; text: { title: string; body: string; call?: string; online?: string; onlineUnnamed?: string; onlineOff?: boolean } } | undefined, options: { now: number; appVisible: boolean; profile: string; kind?: "message" | "call" | "online" }):
  { title: string; body: string; tag: string; call: boolean; data: { path: string; profile: string } } | null {
  if (!found || options.appVisible) return null;
  const { entry, text } = found;
  if (entry.mutedUntil === "forever" || (typeof entry.mutedUntil === "number" && entry.mutedUntil > options.now)) return null;
  if (!/^\/(chat|group)\/[^/?#]+$/.test(entry.path)) return null;
  if (options.kind === "online") {
    if (!entry.path.startsWith("/chat/") || text.onlineOff) return null;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const body = name ? (text.online || "{name} is online").split("{name}").join(name) : text.onlineUnnamed || "A contact is online";
    return { title: text.title, body, tag: wakeTag("wake-online", options.profile, entry.path), call: false, data: { path: entry.path, profile: options.profile } };
  }
  // A call says so ("Incoming call", the app's own words): the caller is waiting for the chat to go live.
  // Groups have no calls: a group's token woken as a call is a message wake-up (WISP 902 · Group Mesh § Wake-up push).
  const call = options.kind === "call" && entry.path.startsWith("/chat/");
  return {
    title: text.title, body: call ? text.call || "Incoming call" : text.body, tag: wakeTag(call ? "wake-call" : "wake", options.profile, entry.path), call,
    data: { path: entry.path, profile: options.profile },
  };
}
