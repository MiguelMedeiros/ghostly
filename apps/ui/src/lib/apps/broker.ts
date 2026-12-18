/**
 * The mini-app broker on the web (WISP 1200, "The runner and the broker"): what an app in the runner's sandbox
 * (apps/web/public/app-frame.html) may ask the client for, and nothing more.
 *
 * - The app is known by its port: one MessageChannel per app instance, handed to the frame once, after its first
 *   `load`. Nothing an app sends names it; extra fields in a request are never read.
 * - The frame loads twice: the runner, then the app the runner writes into itself after `writing`. Any other load is a
 *   navigation, and tears the app down.
 * - Requests are `{id, type, args}`, at most 66 KiB as JSON (a 64 KiB stored value with its key) and 50 a second;
 *   answers `{id, ok, value | error}`; events
 *   `{event, data}`. An unknown type is refused. An app that sends ten times the rate is stopped. `file`,
 *   `files.read` and `files.list` answer at most 16 MiB a second together, one at a time.
 * - `files.*` (WISP 1200 · Linked files) only for an app granted `files`, through the platform's `linkedFiles`: the client
 *   asks the person and keeps the links; the app names only the ids it was given.
 * - The read lane (WISP 1200 § A read lane to the contact), through the platform's `ranges`, in a chat with `chat`:
 *   `files.serve` (with `files` too) lets the same app on the contact's side read one kept file, and this broker answers
 *   the ranges it asks of its own serves; `remote.read` and `remote.stat` read what the contact's app serves, counted
 *   with `file`'s bytes.
 *
 * `createBroker` is the protocol alone (tested without a browser); `startApp` frames it in a page.
 */
import type { AppFileAt } from "@ghostly/browser/engine/apps";
import { MINI_APP_LIMITS, type MiniAppContext, type MiniAppErrorCode, type MiniAppJson, type MiniAppLinkedFile, type MiniAppPeerEvent, type MiniAppRequestType } from "@ghostly/core/miniApp";
import type { AppsPlatform } from "../platform";
import { appInput } from "./open";
import { relayedChannel } from "./relayedChannel";

/** An app to run: its checked entry (the engine's `appEntry`), what the person granted it, and where it opens. */
export interface AppLaunch {
  /** `<publisher key in z-base32>/<name>`. */
  ref: string;
  /** The digest of the version it runs (the entry's): what the engine judges while it runs. */
  digest: string;
  version: string;
  title: string;
  /** What the person granted at install: `chat`, `name`. */
  permissions: readonly string[];
  /** The bundle's entry HTML, as the engine checked it. */
  entry: string;
  /** The 1:1 chat it is opened in (its link id, and the person's name there), or null when it is opened alone. */
  chat: { linkId: string; name?: string } | null;
}

/** What the app sees of the client: read when it asks, so a change of theme or language shows on its next `context`. */
export interface AppView {
  theme(): "light" | "dark";
  locale(): string;
}

/**
 * Why an app stopped: it asked (`closed`), its frame loaded when it should not have (`navigated`), it broke the
 * protocol before it started or sent far past the request rate (`protocol`), it never started (`timeout`), it stopped
 * answering the page's watchdog (`unresponsive`, `watchApp`), it kept taking the page's focus by script (`focus`,
 * `holdFocus`), or the client stopped it (`stopped`).
 */
export type AppStopReason = "closed" | "navigated" | "protocol" | "timeout" | "unresponsive" | "focus" | "stopped";

export type AppPhase = "loading" | "starting" | "writing" | "running" | "stopped";

/** Every request type the broker answers: the whole `ghostly.*` API (WISP 1200). */
export const BROKER_REQUESTS: readonly MiniAppRequestType[] = [
  "context", "file", "storage.get", "storage.set", "storage.delete", "storage.keys", "chat.send", "files.pick", "files.list", "files.read", "files.forget",
  "files.serve", "files.unserve", "remote.read", "remote.stat", "close",
];

/** How long the runner has to say `writing` once it has the port. */
export const START_TIMEOUT_MS = 15_000;

/** How often the page asks a running app's runner whether it still answers (`watchApp`). */
export const PING_EVERY_MS = 1_000;

/**
 * How long a running app may hold its thread before the page stops it (`watchApp`): far past any frame an app draws
 * or a move an engine thinks on its own thread, and short enough that a hung app does not hold the person's chats.
 */
export const UNRESPONSIVE_AFTER_MS = 10_000;

/**
 * How many messages in one second stop the app: ten times the rate. Past the rate a request is refused, yet the page
 * still receives it; only closing the port ends that, and an app this far over is not one that miscounted.
 */
export const STOP_REQUESTS_PER_SECOND = 10 * MINI_APP_LIMITS.requestsPerSecond;

/**
 * How long after the person cancels a `files.pick` the app's next one is refused (`too-fast`): asking again at once
 * would put the picker back in front of them each time they close it.
 */
export const PICK_AFTER_CANCEL_MS = 10_000;

/** The deepest JSON a request may carry: a value deeper than this is refused rather than walked. */
const MAX_DEPTH = 64;

interface BrokerOptions {
  host: AppsPlatform;
  launch: AppLaunch;
  view: AppView;
  /** Posts to the app's port. */
  post(message: unknown, transfer?: Transferable[]): void;
  /** Tears the frame down: called once, with why. */
  stopped(reason: AppStopReason): void;
  /**
   * The opener hands a file's bytes to the app itself (Desktop: Rust, from its own file storage): a `file` answer says
   * where they lie (`{id, ok, file: AppFileAt}`) when the host can, instead of carrying them. Every check is the same.
   */
  byReference?: boolean;
  /**
   * Whether the app is on screen now. A `files.pick` from one that is not (its chat's panel hidden, another chat or
   * page showing) is refused (`too-fast`): its sheet would come up over what the person is doing, take the focus from
   * the box they type in, and name an app they cannot see. On Desktop the sheet is in the Ghostly window, so an app
   * whose own window does not have the focus would pull that window over what the person is doing. A `files.list` from
   * one that is not answers the links without asking the person again about kept picks.
   */
  shown?: () => boolean | Promise<boolean>;
  /**
   * Whether the person is in the app now: its frame has the focus in a page that has it and was just tapped or typed in
   * (web), its window has it (Desktop). Only then is the runner's `activity` their input (`onInput`): an app on screen beside a chat, or one
   * left behind another window, keeps nothing unlocked.
   */
  inUse?: () => boolean | Promise<boolean>;
  /** The person tapped or typed in the app (`activity`, while `inUse`): the lock screen counts it. */
  onInput?: () => void;
  /** The app serves a file to its contact now (true), or no longer (false): the panel's header says so. */
  serving?: (on: boolean) => void;
  /** The runner answered the watchdog's ping `n` (`{pong: n}` on the port, counted with the requests). */
  pong?: (n: number) => void;
  /** Its seconds (the rates, the wait after a cancelled pick): a clock the device's time cannot set back. On the wall
   * clock, set back an hour, no request aged out of its second for that hour: past 50 the app was refused everything,
   * and past 500 stopped as a flood. */
  now?: () => number;
}

export interface Broker {
  readonly phase: AppPhase;
  /** The frame's `load`. */
  load(): void;
  /** A message on the app's port. */
  message(data: unknown): void;
  /** Stops the app from outside (the person closed it, or the chat went away). */
  stop(reason?: AppStopReason): void;
}

const encoder = new TextEncoder();
const utf8Bytes = (text: string) => encoder.encode(text).byteLength;

/**
 * Half of a surrogate pair standing alone (`"😀".slice(0, 1)`). With the `u` flag a whole pair is one code point, so
 * only a lone half matches. Desktop's IPC is read with serde_json, which refuses one, so neither runner carries it
 * (WISP 1200 § The broker's messages): a request holding one is `bad-request`, and an answer or event holding one gets
 * U+FFFD in its place. A pattern, not `String.prototype.isWellFormed`: older WebKit and this code's ES2020 lib lack it.
 */
const LONE_SURROGATE = /\p{Cs}/u;
const LONE_SURROGATES = /\p{Cs}/gu;
const wellFormedText = (text: string) => !LONE_SURROGATE.test(text);

/** How deep `hasLoneSurrogate` and `withoutLoneSurrogates` walk an answer: deeper than any JSON Desktop can carry. */
const WALK_DEPTH = 256;

const isPlainObject = (value: object) => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Whether a string, or any string or member name in a JSON value (arrays and plain objects, nested), holds a lone
 * surrogate. Anything else (an ArrayBuffer, a typed array) holds none.
 */
export function hasLoneSurrogate(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return !wellFormedText(value);
  if (value === null || typeof value !== "object" || depth > WALK_DEPTH) return false;
  if (Array.isArray(value)) return value.some((item) => hasLoneSurrogate(item, depth + 1));
  if (!isPlainObject(value)) return false;
  for (const [key, item] of Object.entries(value)) if (!wellFormedText(key) || hasLoneSurrogate(item, depth + 1)) return true;
  return false;
}

/**
 * `value` with every lone surrogate in its strings and member names replaced by U+FFFD, as a decoder does: what the
 * broker posts to an app. A value already stored (a restored backup, a contact's older client) cannot be refused
 * after the fact, and on Desktop an answer holding one never reached the app, which waited a minute for `failed`.
 * The same value comes back when there is nothing to replace; binary data and the transfer list are kept as they are.
 */
export function withoutLoneSurrogates<T>(value: T): T {
  const fix = (item: unknown, depth: number): unknown => {
    if (typeof item === "string") return item.replace(LONE_SURROGATES, "\uFFFD");
    if (item === null || typeof item !== "object" || depth > WALK_DEPTH) return item;
    if (Array.isArray(item)) return item.map((inside) => fix(inside, depth + 1));
    if (!isPlainObject(item)) return item;
    const out: Record<string, unknown> = {};
    for (const [key, inside] of Object.entries(item)) {
      // Defined, not assigned: a member named `__proto__` stays a member (jsonValueOf).
      Object.defineProperty(out, fix(key, depth) as string, { value: fix(inside, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  };
  return hasLoneSurrogate(value) ? (fix(value, 0) as T) : value;
}

const NOT_JSON: unique symbol = Symbol("not JSON");

/**
 * A request's value as JSON.stringify writes it (WISP 1200 § The app API): an object member that is `undefined` is left
 * out, and `undefined` in an array is null; anything else that is not plain JSON (a function, a Map, a Date, a number
 * that is not finite, a value deeper than MAX_DEPTH, a string or member name with a lone surrogate) makes it NOT_JSON.
 * Apps written in JavaScript spread records with `field: undefined` all the time; refusing those refused Chess's every
 * move.
 */
export function jsonValueOf(value: unknown, depth = 0): MiniAppJson | typeof NOT_JSON {
  if (depth > MAX_DEPTH) return NOT_JSON;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return wellFormedText(value) ? value : NOT_JSON;
  if (typeof value === "number") return Number.isFinite(value) ? value : NOT_JSON;
  if (Array.isArray(value)) {
    const out: MiniAppJson[] = [];
    for (const item of value) {
      const next = item === undefined ? null : jsonValueOf(item, depth + 1);
      if (next === NOT_JSON) return NOT_JSON;
      out.push(next);
    }
    return out;
  }
  if (typeof value !== "object") return NOT_JSON;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return NOT_JSON;
  const out: Record<string, MiniAppJson> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (!wellFormedText(key)) return NOT_JSON;
    const next = jsonValueOf(item, depth + 1);
    if (next === NOT_JSON) return NOT_JSON;
    // A member named `__proto__` (a word a person typed) is defined, not assigned, and kept as JSON.stringify keeps it,
    // where an assignment would set the copy's prototype and lose it. Defining every member took twice what assigning did.
    if (key === "__proto__") Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true });
    else out[key] = next;
  }
  return out;
}

/**
 * At least how many bytes `value` takes as JSON, counted only until it passes `budget`: a string by its length (UTF-8
 * and escapes only add), anything else by its fewest. Binary data (an ArrayBuffer or a view on one) and a value too
 * deep, an object that is not plain, or one that throws as it is read are NOT_JSON. A member JSON leaves out (undefined)
 * counts 1. It looks at no more than `budget` members, so a request far over 66 KiB is refused
 * without JSON.stringify writing it whole: a 16 MiB Uint8Array took that 1.6 s on the page's thread.
 */
function jsonBytesAtLeast(value: unknown, budget: number): number | typeof NOT_JSON {
  let bytes = 0;
  const walk = (item: unknown, depth: number): boolean => {
    // MAX_DEPTH within the args, one level below the request.
    if (depth > MAX_DEPTH + 1) return false;
    if (typeof item === "string") bytes += item.length + 2;
    // Binary data is an object: asking every number whether it was one took 10 times what JSON.stringify did.
    else if (item === null || typeof item !== "object") bytes += 1;
    else if (item instanceof ArrayBuffer || ArrayBuffer.isView(item)) return false;
    else if (Array.isArray(item)) {
      bytes += item.length + 1;
      for (let i = 0; i < item.length && bytes <= budget; i++) if (!walk(item[i], depth + 1)) return false;
    } else {
      // Only a plain object is JSON (jsonValueOf): anything else is refused before `for...in` lists its keys, which for
      // a String object of 10 million characters took 1.5 s on the page's thread and from 30 million threw.
      const proto = Object.getPrototypeOf(item);
      if (proto !== Object.prototype && proto !== null) return false;
      bytes += 2;
      for (const key in item) {
        if (bytes > budget) break;
        const member = (item as Record<string, unknown>)[key];
        // A member JSON leaves out still costs its step: one object shared by reference (a structured clone keeps it)
        // with 2000 undefined members, 22000 times in an array, counted nothing and froze the page for 15 s.
        if (!Object.prototype.hasOwnProperty.call(item, key) || member === undefined) { bytes += 1; continue; }
        bytes += key.length + 2;
        if (!walk(member, depth + 1)) return false;
      }
    }
    return true;
  };
  try { return walk(value, 0) ? bytes : NOT_JSON; } catch { return NOT_JSON; }
}

class Refusal extends Error { declare message: MiniAppErrorCode }
const refuse = (code: MiniAppErrorCode): never => { throw new Refusal(code); };

/**
 * The engine's refusals an app is told by their code (its errors cross the RPC as "<code>: words", engine/apps.ts):
 * `full` (its storage in this scope holds 5 MiB), `no-file` (no such file in its bundle), `stopped` (a store removed
 * or its publisher revoked the version running, WISP 1200 § Takedowns), and the bounds the broker checks too. Any other failure is `failed`, without the words.
 */
const ENGINE_REFUSALS: ReadonlySet<string> = new Set<MiniAppErrorCode>(["full", "no-file", "too-large", "too-fast", "bad-key", "stopped", "cancelled", "changed", "gone"]);

/** What the read lane answers an app with, as it is; anything else is `failed`. */
const RANGE_REFUSALS: ReadonlySet<string> = new Set<MiniAppErrorCode>(["not-open", "not-served", "offline", "peer-closed", "changed", "gone"]);

/**
 * The serve ids an app ended that it still answers asks under. The engine holds at most 4 asks of an app's in flight,
 * so one still on its way is under one of the last few ids ended; every id it was ever given grew with each serve.
 */
const ENDED_SERVES_KEPT = 16;

function refusalOf(error: unknown): MiniAppErrorCode {
  if (error instanceof Refusal) return error.message;
  const code = error instanceof Error ? /^([a-z][a-z-]*): /.exec(error.message)?.[1] : undefined;
  return code && ENGINE_REFUSALS.has(code) ? code as MiniAppErrorCode : "failed";
}

/** A linked file's id, as the client gives them: 22 base64url characters. */
const LINK_ID = /^[A-Za-z0-9_-]{22}$/;
const EXTENSION = /^[a-z0-9]{1,16}$/;

/**
 * At least how many bytes a `files.list` answer takes as JSON, without writing it: each entry's path, and 80 for the
 * rest of it (`{"id":"<22 characters>","path":"","size":0,"modified":0,"available":true}`).
 */
function listBytes(entries: readonly MiniAppLinkedFile[]): number {
  let bytes = 2;
  for (const entry of entries) bytes += 80 + entry.path.length;
  return bytes;
}

/** `files.pick`'s options, or a refusal: `{folder?, accept?}` and nothing else that matters. */
function pickOptions(value: unknown): { folder: boolean; accept: string[] } {
  if (value === undefined || value === null) return { folder: false, accept: [] };
  if (typeof value !== "object" || Array.isArray(value)) return refuse("bad-request");
  const { folder, accept } = value as { folder?: unknown; accept?: unknown };
  if (folder !== undefined && typeof folder !== "boolean") refuse("bad-request");
  if (accept !== undefined && (!Array.isArray(accept) || accept.length > MINI_APP_LIMITS.filesAccept || !accept.every((e) => typeof e === "string" && EXTENSION.test(e)))) refuse("bad-request");
  return { folder: folder === true, accept: [...new Set((accept as string[] | undefined) ?? [])] };
}

/** `files.read`'s range: whole numbers, an offset within a safe integer, a length of 1 to `filesReadBytes`. */
function readRange(value: unknown): { offset: number; length: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse("bad-request");
  const { offset, length } = value as { offset?: unknown; length?: unknown };
  if (!Number.isSafeInteger(offset) || (offset as number) < 0) refuse("bad-request");
  if (!Number.isSafeInteger(length) || (length as number) < 1) refuse("bad-request");
  if ((length as number) > MINI_APP_LIMITS.filesReadBytes) refuse("too-large");
  return { offset: offset as number, length: length as number };
}

/**
 * How many bytes a `storage.keys` answer takes as JSON, escapes included, in UTF-8 as every answer is counted: a key is
 * bounded by its UTF-8 bytes, but a control character, one byte kept, is six as JSON (`\u0001`), so a full scope's list
 * reaches about 3.7 MB.
 */
export function keysBytes(keys: readonly string[]): number {
  let bytes = 2;
  for (const key of keys) bytes += utf8Bytes(JSON.stringify(key)) + 1;
  return bytes;
}

function storageKey(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || utf8Bytes(value) > MINI_APP_LIMITS.storageKeyBytes) refuse("bad-key");
  return value as string;
}

export function createBroker({ host: platform, launch, view, post: postToApp, stopped, byReference = false, shown = () => true, inUse = () => false, onInput, serving: onServing, pong, now = () => performance.now() }: BrokerOptions): Broker {
  // Every answer and event alike, on both runners: a lone surrogate becomes U+FFFD (withoutLoneSurrogates).
  const post = (message: unknown, transfer?: Transferable[]) => postToApp(withoutLoneSurrogates(message), transfer);
  const host = platform.running?.(launch.digest) ?? platform;
  let phase: AppPhase = "loading";
  const recent: number[] = [];
  /** The `file` answers of the last second (when, how many bytes) and their sum: what `fileBytesPerSecond` counts. */
  const served: { at: number; bytes: number }[] = [];
  let servedBytes = 0;
  /** The `file` read in progress: reads go one at a time, so each is counted before the next one starts. */
  let reading: Promise<unknown> = Promise.resolve();
  /**
   * The app's forgets, one at a time: each is a write on the host, and 50 at once (the requests a second) each took
   * the Desktop's one writing lock in turn on threads of their own, holding off every other app's pick for seconds.
   */
  let forgetting: Promise<unknown> = Promise.resolve();
  /** The `files.list` asking the person about kept picks, one at a time and apart from `reading`. */
  let askingKept: Promise<unknown> = Promise.resolve();
  const scope = launch.chat?.linkId ?? "alone";
  const chatAllowed = !!launch.chat && launch.permissions.includes("chat");
  /** Linked files: only for an app granted `files`, in a client that keeps them. Not a version's: the outer platform's. */
  const linkedFiles = () => (launch.permissions.includes("files") ? platform.linkedFiles ?? null : null);
  /** The linked files for an app's call, once the engine says the version it runs may still run: else `stopped`, as its storage. */
  const runningFiles = async () => {
    const files = linkedFiles();
    if (files) await host.runnable?.(launch.ref);
    return files;
  };
  /** The read lane: only in a chat, for an app granted `chat`, where the engine has it. The version's, as the chat's. */
  const ranges = () => (chatAllowed ? host.ranges ?? null : null);
  /**
   * What this app serves on its chat's session now: serve id to the linked file, its size as listed and the serves not
   * unserved yet. The engine answers the same id for a file served again, so each serve needs its own unserve.
   */
  const serving = new Map<string, { file: string; size: number; count: number }>();
  /**
   * The app's serves and unserves, one at a time and in order: an unserve that overtook a serve of the same file ended
   * the id that serve was then answered with, and the app was handed a serve the engine no longer held.
   */
  let serveTurn: Promise<unknown> = Promise.resolve();
  /** Counts the times every serve ended at once (the contact's close, the app's stop): a serve answered across one is gone. */
  let servesCleared = 0;
  /** The last serve ids this app ended: an ask under one that was on its way is still answered, so its place frees at once. */
  const ended: string[] = [];
  /** Says when the app starts or stops serving anything. */
  const servingChange = (change: () => void) => {
    const was = serving.size > 0;
    change();
    if (was !== serving.size > 0) onServing?.(!was);
  };
  /** A pick waiting for the person: one at a time per app. */
  let picking = false;
  /** Aborts as the app stops: a sheet the client shows for it goes with it. */
  const alive = new AbortController();
  /** When a pick may be asked again: `PICK_AFTER_CANCEL_MS` after the person cancelled one. */
  let pickAgainAt = 0;
  let appId: string | null = null;
  let chatOpened = false;
  let peer: { version: string } | null = null;
  let unsubscribe: (() => void) | null = null;
  /** Settles once the chat open has answered (the chat app id, the contact's side as last heard): `context` waits for it. */
  let opened: Promise<void> = Promise.resolve();

  const event = (name: "chat.message" | "chat.peer", data: MiniAppJson | MiniAppPeerEvent) => {
    if (phase === "writing" || phase === "running") post({ event: name, data });
  };

  /** The chat open was refused (a chat whose contact is still joining): asked again once the contact is heard there. */
  let openRefused = false;
  const openIn = (linkId: string) => {
    openRefused = false;
    opened = host.chat.open(linkId, launch.ref, launch.version).then(({ app }) => {
      if (phase === "stopped") return;
      appId = app;
      peer = host.chat.peer(linkId, app);
      if (peer) event("chat.peer", { open: true, version: peer.version });
    }, () => { openRefused = true; /* the chat cannot run apps: chat.send says why */ });
  };

  const openChat = () => {
    if (!chatAllowed || !launch.chat) return;
    const { linkId } = launch.chat;
    unsubscribe = host.chat.onFrame((frameLink, frame) => {
      if (frameLink !== linkId) return;
      // A frame in this chat comes on a session with the pinned contact: an open refused before the pairing is asked
      // again, so the app hears the contact's side (its `open`, kept by the client) and the contact hears this one.
      if (appId === null) { if (openRefused && phase !== "stopped") openIn(linkId); return; }
      if (frame.app !== appId) return;
      if ("d" in frame) { if (peer) event("chat.message", frame.d as MiniAppJson); return; }
      if (frame.o === "open") { peer = { version: frame.v }; event("chat.peer", { open: true, version: frame.v }); }
      // The contact's side closed (or the session went): every serve ended with it.
      else { peer = null; servesCleared++; servingChange(() => serving.clear()); ended.length = 0; event("chat.peer", { open: false }); }
    });
    const lane = ranges(), files = linkedFiles();
    const asks = lane && files ? lane.onAsk((askLink, ask) => {
      if (askLink !== linkId || ask.app !== appId || (!serving.has(ask.serve) && !ended.includes(ask.serve))) return;
      const serve = serving.get(ask.serve);
      // Ended meanwhile (unserved, or the app stopped): nothing to read, but the answer frees its place.
      if (serve?.file !== ask.file || phase === "stopped") { void lane.answer(linkId, { app: ask.app, request: ask.request, error: "gone" }).catch(() => {}); return; }
      // The bytes as the link reads them now: a file that changed or went says so, as `files.read` would.
      void files.read(launch.ref, ask.file, ask.offset, ask.length).then(
        (bytes) => lane.answer(linkId, { app: ask.app, request: ask.request, bytes, size: serve.size }),
        (error) => { const code = refusalOf(error); return lane.answer(linkId, { app: ask.app, request: ask.request, error: code === "changed" ? "changed" : "gone" }); },
      ).catch(() => { /* the engine went: the contact's read fails as the session does */ });
    }) : null;
    const frames = unsubscribe;
    unsubscribe = () => { frames?.(); asks?.(); };
    chatOpened = true;
    openIn(linkId);
  };

  const stop = (reason: AppStopReason = "stopped") => {
    if (phase === "stopped") return;
    phase = "stopped";
    alive.abort();
    servesCleared++;
    servingChange(() => serving.clear());
    ended.length = 0;
    unsubscribe?.();
    unsubscribe = null;
    if (chatOpened && launch.chat) void host.chat.close(launch.chat.linkId, launch.ref).catch(() => {});
    stopped(reason);
  };

  /**
   * Counted against `fileBytesPerSecond` with every other read, one at a time: `file`, `files.read`, `files.list` and
   * `storage.keys` share the chain, so an app cannot double its bytes a second by mixing them.
   */
  const counted = <T>(load: () => Promise<T>, size: (answer: T) => number): Promise<T> => {
    const read = reading.then(async () => {
      if (phase === "stopped") refuse("stopped");
      const at = now();
      while (served.length && served[0]!.at <= at - 1000) servedBytes -= served.shift()!.bytes;
      if (servedBytes >= MINI_APP_LIMITS.fileBytesPerSecond) refuse("too-fast");
      const answer = await load();
      const bytes = size(answer);
      served.push({ at, bytes });
      servedBytes += bytes;
      return answer;
    });
    reading = read.catch(() => {});
    return read;
  };

  /** The bytes of the contact's reads (`remote.*`) asked and not answered yet: counted against the budget with `served`. */
  let remoteAsked = 0;
  /**
   * Counted as `counted` counts, but waiting for the contact only: a contact that never answered held the app's own
   * `file`, `files.read`, `files.list` and `files.serve` behind it for good. Not one at a time either: the read lane
   * keeps 4 asks in flight (and queues the rest), where a chain made each wait for the one before it. Its `length`
   * is reserved against the budget before it asks, so asks at once cannot pass it; the bytes that came replace it.
   */
  const countedRemote = async <T>(length: number, load: () => Promise<T>, size: (answer: T) => number): Promise<T> => {
    await counted(async () => {
      if (servedBytes + remoteAsked >= MINI_APP_LIMITS.fileBytesPerSecond) refuse("too-fast");
      remoteAsked += length;
    }, () => 0);
    try {
      const answer = await load();
      const bytes = size(answer);
      served.push({ at: now(), bytes });
      servedBytes += bytes;
      return answer;
    } finally {
      remoteAsked -= length;
    }
  };

  const answer = async (type: string, args: unknown[]): Promise<{ value?: MiniAppJson | ArrayBuffer; transfer?: Transferable[]; file?: AppFileAt }> => {
    switch (type as MiniAppRequestType) {
      case "context": {
        // After the chat open answered: before it, a contact whose app is already open would read as not open, and the
        // event saying it is open could reach the app before it listens.
        await opened;
        const context: MiniAppContext = { version: launch.version, inChat: !!launch.chat, peer: chatAllowed ? peer : null, theme: view.theme(), locale: view.locale() };
        if (launch.chat?.name !== undefined && launch.permissions.includes("name")) context.name = launch.chat.name;
        return { value: context as unknown as MiniAppJson };
      }
      case "file": {
        const path = args[0];
        if (typeof path !== "string" || path.length === 0 || path.length > 1024) refuse("bad-path");
        // Bounded in bytes too: 50 reads a second of a 16 MiB file made the page copy 800 MB a second.
        const read = reading.then(async () => {
          if (phase === "stopped") refuse("stopped");
          const at = now();
          while (served.length && served[0]!.at <= at - 1000) servedBytes -= served.shift()!.bytes;
          if (servedBytes >= MINI_APP_LIMITS.fileBytesPerSecond) refuse("too-fast");
          const where = byReference && host.fileAt ? await host.fileAt(launch.ref, path as string) : null;
          const file = where ?? await host.file(launch.ref, path as string);
          const size = where ? where.length : (file as Uint8Array).byteLength;
          served.push({ at, bytes: size });
          servedBytes += size;
          return file;
        });
        reading = read.catch(() => {});
        const got = await read;
        if (!(got instanceof Uint8Array)) return { file: got };
        const bytes = got;
        // The host's copy is the caller's (AppsPlatform.file): handed over as it is when it is the whole buffer, where
        // copying it again doubled what a read cost the page.
        const whole = bytes.byteOffset === 0 && bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength;
        const buffer = whole ? bytes.buffer as ArrayBuffer : bytes.slice().buffer as ArrayBuffer;
        return { value: buffer, transfer: [buffer] };
      }
      case "storage.get": {
        const found = await host.storage.get(launch.ref, scope, storageKey(args[0]));
        return found ? { value: found.value } : {};
      }
      case "storage.set": {
        const key = storageKey(args[0]);
        const value = args[1];
        // No value is a request the call does not take, not one too large (`storage.delete` removes a key). Any other
        // value is JSON already (jsonValueOf): walking it again cost as much as the rest of the request.
        if (value === undefined) refuse("bad-request");
        if (utf8Bytes(JSON.stringify(value)) > MINI_APP_LIMITS.storageValueBytes) refuse("too-large");
        await host.storage.set(launch.ref, scope, key, value as MiniAppJson);
        return {};
      }
      case "storage.delete":
        await host.storage.delete(launch.ref, scope, storageKey(args[0]));
        return {};
      case "storage.keys":
        // Counted with the file reads: the app sets the size of each list, and 50 lists a second of a full scope
        // were ~185 MB of JSON a second for the page to write (and on Desktop, the main thread to read again).
        return { value: await counted(() => host.storage.keys(launch.ref, scope), keysBytes) };
      case "chat.send": {
        if (!chatAllowed || !launch.chat) refuse("not-allowed");
        if (args.length !== 1 || utf8Bytes(JSON.stringify(args[0])) > MINI_APP_LIMITS.chatDataBytes) refuse("too-large");
        const error = await host.chat.send(launch.chat!.linkId, launch.ref, args[0] as MiniAppJson);
        if (error) refuse(error);
        return {};
      }
      case "files.pick": {
        const files = await runningFiles();
        if (!files) return refuse("not-allowed");
        const options = pickOptions(args[0]);
        if (picking || now() < pickAgainAt) refuse("too-fast");
        picking = true;
        try {
          if (!await shown()) refuse("too-fast");
          return { value: await files.pick(launch.ref, launch.title, options, alive.signal) as unknown as MiniAppJson };
        } catch (error) {
          if (refusalOf(error) === "cancelled") pickAgainAt = now() + PICK_AFTER_CANCEL_MS;
          throw error;
        } finally {
          picking = false;
        }
      }
      case "files.list": {
        const files = await runningFiles();
        if (!files) return refuse("not-allowed");
        // Asking the person again about kept picks is a sheet, as a pick's: only for an app on screen.
        const ask = await shown();
        // Their answer is waited for apart from the chain, where a sheet left open held the app's own `file`,
        // `storage.keys`, `files.read` and `files.serve` until it was answered: those answer as the files read now.
        // Lists ask one at a time, so a second one waits for the first one's sheet, as it did on the chain.
        if (ask && files.askKept) {
          const asked = askingKept.then(() => files.askKept!(launch.ref, launch.title, alive.signal));
          askingKept = asked.catch(() => {});
          await asked;
        }
        // Counted as file bytes: 100 000 links answered 15 MB, and 50 lists a second made the page copy 758 MB a second.
        return { value: await counted(() => files.list(launch.ref, launch.title, alive.signal, ask && !files.askKept), listBytes) as unknown as MiniAppJson };
      }
      case "files.read": {
        const files = await runningFiles();
        if (!files) return refuse("not-allowed");
        const id = args[0];
        if (typeof id !== "string" || !LINK_ID.test(id)) refuse("bad-request");
        const { offset, length } = readRange(args[1]);
        const bytes = await counted(() => files.read(launch.ref, id as string, offset, length), (read) => read.byteLength);
        if (bytes.byteLength > length) refuse("failed");
        // The host's answer is the caller's (LinkedFilesHost.read): handed over as it is, as `file`'s is, where copying
        // it again cost the page a third of the read.
        const whole = bytes.byteOffset === 0 && bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength;
        const buffer = whole ? bytes.buffer as ArrayBuffer : bytes.slice().buffer as ArrayBuffer;
        return { value: buffer, transfer: [buffer] };
      }
      case "files.serve": {
        const files = await runningFiles(), lane = ranges();
        if (!files || !lane || !launch.chat) return refuse("not-allowed");
        const id = args[0];
        if (typeof id !== "string" || !LINK_ID.test(id)) refuse("bad-request");
        // A stop or the contact's close from here on ends what this serve would be answered with.
        const cleared = servesCleared;
        // Its size, as the contact's reads tell it: an id this app does not keep, or cannot read now, is gone.
        // The one link where the host can look it up: a library's whole list per serve spent the app's second on it.
        const entry = files.entry
          ? await counted(() => files.entry!(launch.ref, id as string), (link) => (link ? listBytes([link]) : 0))
          : (await counted(() => files.list(launch.ref, launch.title, alive.signal), listBytes)).find((link) => link.id === id);
        if (!entry?.available) refuse("gone");
        const stillServing = () => { if (servesCleared !== cleared) refuse(phase === "stopped" ? "stopped" : "peer-closed"); };
        const turn = serveTurn.then(async () => {
          // Ended while its file was looked up or a serve before it was answered: the engine is not asked.
          stillServing();
          const answer = await lane.serve(launch.chat!.linkId, launch.ref, id as string);
          if ("error" in answer) refuse(answer.error);
          // The contact closed or the app stopped while the engine answered: that ended the serve it answered with.
          stillServing();
          const { serve } = answer as { serve: string };
          const held = serving.get(serve);
          const count = (held && held.file === id ? held.count : 0) + 1;
          servingChange(() => serving.set(serve, { file: id as string, size: entry!.size, count }));
          return serve;
        });
        serveTurn = turn.catch(() => {});
        return { value: await turn };
      }
      case "files.unserve": {
        const lane = ranges();
        if (!linkedFiles() || !lane || !launch.chat) return refuse("not-allowed");
        const serve = args[0];
        if (typeof serve !== "string" || !LINK_ID.test(serve)) refuse("bad-request");
        const turn = serveTurn.then(async () => {
          const held = serving.get(serve as string);
          if (held && held.count > 1) held.count--;
          else if (held) {
            servingChange(() => serving.delete(serve as string));
            ended.push(serve as string);
            if (ended.length > ENDED_SERVES_KEPT) ended.shift();
            await lane.unserve(launch.chat!.linkId, serve as string);
          }
        });
        serveTurn = turn.catch(() => {});
        await turn;
        return {};
      }
      case "remote.read":
      case "remote.stat": {
        const lane = ranges();
        if (!lane || !launch.chat) return refuse("not-allowed");
        const serve = args[0];
        if (typeof serve !== "string" || !LINK_ID.test(serve)) refuse("bad-request");
        const { offset, length } = type === "remote.stat" ? { offset: 0, length: 1 } : readRange(args[1]);
        const read = await countedRemote(length, () => lane.read(launch.chat!.linkId, launch.ref, serve as string, offset, length), (got) => ("bytes" in got ? got.bytes.byteLength : 0));
        // The contact's limits (`busy`) are a wait: the app backs off and asks again, as for its own (agents#1766).
        if ("error" in read) refuse(read.error === "busy" ? "too-fast" : RANGE_REFUSALS.has(read.error) ? read.error as MiniAppErrorCode : "failed");
        const { bytes, size } = read as { bytes: Uint8Array; size: number };
        if (type === "remote.stat") return { value: { size } };
        if (bytes.byteLength > length) refuse("failed");
        const whole = bytes.byteOffset === 0 && bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength;
        const buffer = whole ? bytes.buffer as ArrayBuffer : bytes.slice().buffer as ArrayBuffer;
        return { value: buffer, transfer: [buffer] };
      }
      case "files.forget": {
        const files = await runningFiles();
        if (!files) return refuse("not-allowed");
        const id = args[0];
        if (typeof id !== "string" || (id !== "all" && !LINK_ID.test(id))) refuse("bad-request");
        const forget = forgetting.then(() => {
          if (phase === "stopped") refuse("stopped");
          return files.forget(launch.ref, id as string);
        });
        forgetting = forget.catch(() => {});
        await forget;
        return {};
      }
      default:
        return refuse("unknown-type");
    }
  };

  const message = (data: unknown) => {
    if (phase === "stopped" || phase === "loading") return;
    if (phase === "starting") {
      // The runner's one word before the app, exactly: anything else first is not the runner.
      const first = data as { id?: unknown; type?: unknown; args?: unknown } | null;
      if (!first || typeof first !== "object" || first.type !== "writing" || !Number.isSafeInteger(first.id) || !Array.isArray(first.args) || first.args.length !== 0) return stop("protocol");
      recent.push(now());
      phase = "writing";
      openChat();
      post({ id: first.id, ok: true });
      return;
    }
    // The rate counts every message, malformed ones too.
    const at = now();
    recent.push(at);
    while (recent.length && recent[0]! <= at - 1000) recent.shift();
    // Before anything of the message is read: stopping closes the port, so `recent` never holds more than this.
    if (recent.length > STOP_REQUESTS_PER_SECOND) return stop("protocol");
    // The runner's answer to the watchdog, one a second: counted with the requests (a flood of them is a flood) but never
    // refused for the rate, so an app busy with requests still answers it.
    // Two reads, not a walk of the message: a pong is `{pong: n}` with no `id`.
    if (data && typeof data === "object" && Number.isSafeInteger((data as { pong?: unknown }).pong) && !("id" in data)) {
      pong?.((data as { pong: number }).pong);
      return;
    }

    const id = data && typeof data === "object" && Number.isSafeInteger((data as { id?: unknown }).id) && (data as { id: number }).id >= 0 ? (data as { id: number }).id : null;
    const fail = (error: MiniAppErrorCode) => { if (id !== null) post({ id, ok: false, error }); };
    if (recent.length > MINI_APP_LIMITS.requestsPerSecond) return fail("too-fast");
    // A bounded count first: what passes it is small enough to write as JSON and measure exactly.
    const least = jsonBytesAtLeast(data, MINI_APP_LIMITS.requestBytes);
    if (least === NOT_JSON) return fail("bad-request");
    if (least > MINI_APP_LIMITS.requestBytes) return fail("too-large");
    let text: string;
    try { text = JSON.stringify(data) ?? ""; } catch { return fail("bad-request"); }
    if (utf8Bytes(text) > MINI_APP_LIMITS.requestBytes) return fail("too-large");
    const { type, args: raw } = data as { type?: unknown; args?: unknown };
    // The arguments as JSON writes them: undefined members left out (jsonValueOf), anything else not JSON refused.
    const args = Array.isArray(raw) ? jsonValueOf(raw) : NOT_JSON;
    if (id === null || typeof type !== "string" || !Array.isArray(args)) return fail("bad-request");

    if (type === "writing") return stop("protocol");
    if (type === "close") {
      post({ id, ok: true });
      return stop("closed");
    }
    // The runner's word that the person tapped or typed in the app (a trusted pointerdown or keydown, at most one every
    // few seconds). The app runs in the runner's realm and can send it too, so it counts only while the person is in
    // the app; the answer is the same either way.
    if (type === "activity") {
      post({ id, ok: true });
      void Promise.resolve().then(inUse).then((yes) => { if (yes && phase !== "stopped") onInput?.(); }, () => {});
      return;
    }

    answer(type, args).then(({ value, transfer, file }) => {
      if (phase === "stopped") return;
      if (file) return post({ id, ok: true, file });
      post(value === undefined ? { id, ok: true } : { id, ok: true, value }, transfer);
    }, (error: unknown) => {
      if (phase === "stopped") return;
      fail(refusalOf(error));
    });
  };

  return {
    get phase() { return phase; },
    load() {
      if (phase === "loading") { phase = "starting"; return; }
      if (phase === "writing") { phase = "running"; return; }
      stop("navigated");
    },
    message,
    stop,
  };
}

/**
 * The runner an app runs in, from what the person granted (`launch.permissions`, the engine's record), never from what
 * the app says: the network runner only for `internet`. Throws where this client has no network runner.
 */
export function runnerFor(host: AppsPlatform, launch: Pick<AppLaunch, "permissions">): string {
  if (!launch.permissions.includes("internet")) return host.runnerUrl;
  if (!host.netRunnerUrl) throw new Error("Apps with internet access cannot run in this app");
  return host.netRunnerUrl;
}

export interface RunningApp {
  readonly frame: HTMLIFrameElement;
  readonly phase: AppPhase;
  stop(): void;
}

/**
 * Whether an app's frame is on screen: in the page, in a tab that shows, and not under anything hidden (a chat kept
 * loaded behind another one, a panel Back hid), nor inert under a layer over it (an app open alone, a dialog): a frame
 * covered that way still counts as visible to `checkVisibility`. The client's own dialogs (the chat's Apps, Forward, a
 * payment's review) make nothing inert: one that shows, holds no part of the app and is not itself under a layer (another
 * app open alone, under this one) covers it too, or the app's file sheet came up over it and took the focus from its field.
 */
export function onScreen(frame: HTMLIFrameElement): boolean {
  return frame.isConnected && document.visibilityState !== "hidden" && !frame.closest("[inert]") && (frame.checkVisibility?.() ?? true)
    && ![...document.querySelectorAll<HTMLElement>("[aria-modal='true'], dialog[open]")]
      .some((layer) => !layer.contains(frame) && !layer.closest("[inert]") && (layer.checkVisibility?.() ?? true));
}

export interface AppWatch {
  /** Every `PING_EVERY_MS` while the app runs. */
  tick(): void;
  /** The runner answered ping `n`. */
  pong(n: number): void;
  /** The page was hidden: what it waited through meanwhile (a frozen tab, a phone asleep) is not the app's. */
  hidden(): void;
}

/**
 * The page's watchdog on a running app (WISP 1200 § The runner and the broker): a ping on the port each tick, which
 * the runner answers at once, and `hung` once the app has held its thread `boundMs` while the page was shown.
 *
 * Where the runner's frame has a thread of its own (site isolation), an app that loops leaves its ping unanswered
 * while the page runs on, and is stopped at the bound. Where it shares the page's (WebKit, Chromium without site
 * isolation), nothing of the page runs while the app loops: it is seen when the loop gives the thread back, by a tick
 * that comes `boundMs` late. The page cannot tell which frame held that thread, so every app running then is stopped;
 * an endless loop there never gives it back, and the tab hangs until the browser offers to close it.
 */
export function watchApp({ ping, hung, boundMs = UNRESPONSIVE_AFTER_MS, now = () => performance.now(), shown = () => document.visibilityState !== "hidden" }: {
  ping: (n: number) => void;
  hung: () => void;
  boundMs?: number;
  now?: () => number;
  shown?: () => boolean;
}): AppWatch {
  let asked: { n: number; at: number } | null = null;
  let count = 0;
  let last = now();
  /** The page was hidden since the last tick: nothing is judged until a ping goes out in a shown page again. */
  let excused = false;
  return {
    tick() {
      const at = now();
      const gap = at - last;
      last = at;
      if (!shown()) { excused = true; return; }
      if (!excused && (gap >= boundMs || (asked && at - asked.at >= boundMs))) return hung();
      if (!asked || excused) { asked = { n: ++count, at }; ping(asked.n); }
      excused = false;
    },
    pong(n) { if (asked?.n === n) asked = null; },
    hidden() { excused = true; },
  };
}

/**
 * How long, in any one second, the page may spend reading a running app's messages (`event.data`, the structured clone
 * of what the app posted) before the app is stopped. The clone runs on the page's thread before any check of the broker:
 * 21k empty objects a message at 450 a second held it 98% of the time (gaps of 2 s), and 20 messages of 4M numbers each
 * 2.5 s, all short of the watchdog's bound. A request within 66 KiB clones in well under a millisecond.
 */
export const READ_MS_PER_SECOND = 200;

/** Returned by `readWithin`'s reader once the reads of the last second took more than the budget. */
export const OVER_BUDGET: unique symbol = Symbol("over budget");

/**
 * Times each read of an app's message and keeps a one-second sliding total: past `budgetMs` the reader answers
 * `OVER_BUDGET`, and stopping the app closes its port, which drops the messages still queued without cloning them.
 */
export function readWithin(budgetMs = READ_MS_PER_SECOND, now = () => performance.now()): (read: () => unknown) => unknown {
  const reads: { at: number; ms: number }[] = [];
  let total = 0;
  return (read) => {
    const start = now();
    const data = read();
    const at = now();
    reads.push({ at, ms: at - start });
    total += at - start;
    while (reads.length && reads[0]!.at <= at - 1000) total -= reads.shift()!.ms;
    return total > budgetMs ? OVER_BUDGET : data;
  };
}

/** How long after a key typed in the page the focus stays there, even with the pointer resting on an app's frame. */
const TYPING_MS = 1_000;
/** A Tab this recent moved the focus into the frame (keyboard navigation), not the app. */
const TAB_MS = 500;
/** An app whose frame took the focus by script this many times in a row is stopped. */
export const FOCUS_TAKEOVERS = 3;

/**
 * Keeps the page's focus from an app that takes it by script (`focus()` in its frame, no tap or key in it): the keys and
 * pastes the person types into the page would go to the app. The focus may go into the frame only with the pointer on
 * it (a click; a tap, whose compatibility `mouseover` the page sees too) and no key typed in the page while it rested
 * there in the last `TYPING_MS`, or with a Tab; else it goes back where it was. Giving it back takes a turn of the event
 * loop, and an app that takes it again and again gets the keys typed in between: at the `FOCUS_TAKEOVERS`th time in a
 * row (the count starts again when the person goes into the app) the focus goes back at once and `stop` is called, which
 * stops the app. One that focuses itself when it opens is refused once and keeps running. The returned function stops it.
 */
export function holdFocus(frame: HTMLIFrameElement, stop: () => void, now = () => performance.now()): () => void {
  let previous: HTMLElement | null = null;
  let refused = 0;
  let overAt: number | null = null;
  let keyAt = -Infinity;
  let tabAt = -Infinity;
  const focusin = (event: FocusEvent) => {
    if (event.target instanceof HTMLElement && !(event.target instanceof HTMLIFrameElement)) previous = event.target;
  };
  const keydown = (event: KeyboardEvent) => { if (event.key === "Tab") tabAt = now(); else keyAt = now(); };
  const over = () => { overAt ??= now(); };
  const out = () => { overAt = null; };
  const blur = () => {
    if (document.activeElement !== frame) return;
    const at = now();
    if (at - tabAt < TAB_MS || (overAt !== null && !(keyAt >= overAt && at - keyAt < TYPING_MS))) { refused = 0; return; }
    if (++refused >= FOCUS_TAKEOVERS) {
      // From inside the blur this time: the frame goes with the app, so the focus cannot finish moving into it.
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      stop();
      // The browser took the focus from the page for a frame that is gone: the page asks for it back, or the field
      // would get the keys with no caret and no focus ring.
      window.focus();
      return;
    }
    // Not from inside the blur: the browser is still moving the focus, and would finish moving it into the frame.
    setTimeout(() => {
      if (document.activeElement !== frame) return;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      if (document.activeElement === frame) frame.blur();
    }, 0);
  };
  window.addEventListener("focusin", focusin, true);
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("blur", blur);
  frame.addEventListener("pointerover", over);
  frame.addEventListener("mouseover", over);
  frame.addEventListener("pointerout", out);
  frame.addEventListener("mouseout", out);
  return () => {
    window.removeEventListener("focusin", focusin, true);
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("blur", blur);
  };
}

/**
 * Runs an app in a sandboxed frame of the runner, inside `container`: the frame, its one port, the start and the
 * teardown, and once it runs the watchdog (`watchApp`). The frame is removed when the app stops, for whatever reason.
 */
export function startApp({ container, host, launch, view, onStop, onServing, startTimeoutMs = START_TIMEOUT_MS, unresponsiveAfterMs = UNRESPONSIVE_AFTER_MS }: {
  container: HTMLElement;
  host: AppsPlatform;
  launch: AppLaunch;
  view: AppView;
  onStop?: (reason: AppStopReason) => void;
  /** It serves a file to its contact now, or no longer. */
  onServing?: (on: boolean) => void;
  startTimeoutMs?: number;
  unresponsiveAfterMs?: number;
}): RunningApp {
  const runner = runnerFor(host, launch);
  const frame = document.createElement("iframe");
  // Scripts, and the pointer for mouse look (Esc always gives it back): nothing else of what a page may do.
  frame.setAttribute("sandbox", "allow-scripts allow-pointer-lock");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("allow", "");
  frame.title = launch.title;
  let port: MessagePort | null = null;
  let relay: ReturnType<typeof relayedChannel> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let watch: AppWatch | null = null;
  let watching: ReturnType<typeof setInterval> | null = null;
  const hidden = () => { if (document.visibilityState === "hidden") watch?.hidden(); };
  const unhold = holdFocus(frame, () => broker.stop("focus"));

  const broker = createBroker({
    host, launch, view,
    shown: () => onScreen(frame),
    // The app can post `activity` itself, and left in front it would keep the lock away for good: the person's tap or key
    // in the frame also activates this page (HTML § user activation), which no script can, so that is asked too (a
    // browser without the API: the focus only, as before).
    inUse: () => onScreen(frame) && document.hasFocus() && document.activeElement === frame
      && ((navigator as { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? true),
    onInput: appInput,
    serving: onServing,
    pong: (n) => watch?.pong(n),
    post:(message, transfer) => { try { port?.postMessage(message, transfer ?? []); } catch { /* closed */ } },
    stopped: (reason) => {
      if (timer) clearTimeout(timer);
      if (watching) clearInterval(watching);
      document.removeEventListener("visibilitychange", hidden);
      unhold();
      frame.removeEventListener("load", loaded);
      port?.close();
      port = null;
      relay?.end();
      frame.remove();
      onStop?.(reason);
    },
  });

  function loaded() {
    broker.load();
    if (broker.phase === "running" && timer) { clearTimeout(timer); timer = null; }
    if (broker.phase === "running" && !watch) {
      watch = watchApp({
        boundMs: unresponsiveAfterMs,
        ping: (n) => { try { port?.postMessage({ event: "ping", data: n }); } catch { /* closed */ } },
        hung: () => broker.stop("unresponsive"),
      });
      watching = setInterval(() => watch?.tick(), PING_EVERY_MS);
      document.addEventListener("visibilitychange", hidden);
      watch.tick();
    }
    if (broker.phase !== "starting" || port) return;
    const channel = (relay = relayedChannel(STOP_REQUESTS_PER_SECOND, () => broker.stop("protocol")));
    port = channel.port1;
    const reading = readWithin();
    port.onmessage = (event) => {
      const data = reading(() => event.data);
      if (data === OVER_BUDGET) return broker.stop("protocol");
      broker.message(data);
    };
    port.onmessageerror = () => broker.message(null);
    frame.contentWindow?.postMessage({ ghostly: "port" }, "*", [channel.port2]);
    port.postMessage({ event: "start", data: launch.entry });
    timer = setTimeout(() => { if (broker.phase === "starting" || broker.phase === "writing") broker.stop("timeout"); }, startTimeoutMs);
  }

  frame.addEventListener("load", loaded);
  frame.src = runner;
  container.appendChild(frame);
  return {
    frame,
    get phase() { return broker.phase; },
    stop: () => broker.stop("stopped"),
  };
}
