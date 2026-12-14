import {
  GROUP_CALL_SKEW_S, GROUP_CALL_SOURCES, engineError, isLocalHost, isZ32Key, parseGroupCallOccupancy, randomBytes, sign, signGroupCallModeration, signGroupCallOccupancy, toBase64Url,
  utf8Encode, type GroupCallModerationAct, type GroupCallOccupancy, type GroupCallSource, type GroupMeta,
} from "@ghostly/core";

/**
 * A member asks its group's call node for a pass (WISP 602 · Group Calls § The token request): signed with its member
 * key, sent to the node the admin named in the group's metadata (`call.sfu`), and the reply checked before a page uses it.
 */

/** What the node answers, as checked here (WISP 602 § The reply). */
export interface GroupCallPass {
  url: string;
  token: string;
  room: string;
  identity: string;
  expiresIn: number;
  iceServers?: RTCIceServer[];
}

/** The request as it goes to `<sfu>/sfu/group-token`. */
export interface GroupCallRequest { v: 1; g: string; k: string; room: string; ts: number; n: string; name?: string; sig: string }

/** Tries of a refused request (the node may not have taken the commit that let me in yet), and the waits between them. */
export const GROUP_CALL_RETRY_MS = [3_000, 7_000] as const;
/** How long one request may take. */
export const GROUP_CALL_TIMEOUT_MS = 10_000;
/** The most of a reply read: a pass with a few TURN servers is a couple of kilobytes. */
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_NAME = 64;
const MAX_SFU = 200;
/** WISP 602: a pass lets one join for at most an hour. */
const MAX_EXPIRES_IN = 3600;

/**
 * The node a group's metadata names for its calls, when `call.sfu` holds (an `https` origin in its one spelling);
 * undefined for none. Stands in until the metadata parses `call` itself (`parseGroupMetaBody`), then reads it there.
 */
export function groupCallSfu(meta: GroupMeta | undefined): string | undefined {
  if (!meta) return undefined;
  let body: unknown;
  try { body = JSON.parse(meta.body); } catch { return undefined; }
  const sfu = (body as { call?: { sfu?: unknown } } | null)?.call?.sfu;
  if (typeof sfu !== "string" || sfu.length > MAX_SFU) return undefined;
  try {
    const url = new URL(sfu);
    return url.protocol === "https:" && url.origin === sfu ? sfu : undefined;
  } catch { return undefined; }
}

/** The group's `call` as its metadata writes it, so a change to it (its node, its sealing) is told from a rename. */
export function groupCallStamp(meta: GroupMeta | undefined): string {
  try { return JSON.stringify((JSON.parse(meta?.body ?? "null") as { call?: unknown } | null)?.call ?? null); } catch { return "null"; }
}

/** WISP 602 § Signed bytes. */
export const groupCallRequestBytes = (sfu: string, g: string, room: string, k: string, ts: number, n: string): Uint8Array =>
  utf8Encode(JSON.stringify(["ghostly-sfu/1 token", sfu, g, room, k, ts, n]));

/**
 * A token request signed by the member key whose seed is `seed`. Stands in for core's `signGroupCallRequest`: the same
 * request, the same signature (the WISP's test vector).
 */
export function signGroupCallRequest(sfu: string, fields: { g: string; k: string; ts: number; n: string; name?: string }, seed: Uint8Array): GroupCallRequest {
  const room = `g_${fields.g}`;
  const sig = toBase64Url(sign(groupCallRequestBytes(sfu, fields.g, room, fields.k, fields.ts, fields.n), seed));
  return { v: 1, g: fields.g, k: fields.k, room, ts: fields.ts, n: fields.n, ...(fields.name ? { name: fields.name } : {}), sig };
}

/**
 * Where a pass may send its LiveKit client: a `wss://` origin on the public internet, as a relay's address. LiveKit puts
 * the token in the address, so a `ws://` one would hand the pass to the path. The group's node names the address, and a
 * request to this machine or the member's network (`isLocalHost`), or to a path or with credentials of its choosing, is
 * not its to make. `ws://` to this machine only with `loopback` (the e2e suite's LiveKit).
 */
function passUrlHolds(url: string, loopback: boolean): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return false;
    if (loopback) return ["ws:", "wss:"].includes(parsed.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
      || parsed.protocol === "wss:" && !isLocalHost(parsed.hostname);
    return parsed.protocol === "wss:" && !isLocalHost(parsed.hostname);
  } catch { return false; }
}

/** The reply's pass, or null when it is not one for this room and key. */
export function parseGroupCallPass(raw: unknown, room: string, identity: string, loopback = false): GroupCallPass | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.url !== "string" || typeof r.token !== "string" || !r.token || r.room !== room || r.identity !== identity) return null;
  if (!passUrlHolds(r.url, loopback)) return null;
  if (typeof r.expiresIn !== "number" || !Number.isFinite(r.expiresIn) || r.expiresIn <= 0) return null;
  const iceServers = Array.isArray(r.iceServers) ? r.iceServers.flatMap(iceServer) : undefined;
  return { url: r.url, token: r.token, room, identity, expiresIn: Math.min(r.expiresIn, MAX_EXPIRES_IN), ...(iceServers?.length ? { iceServers } : {}) };
}

/**
 * A pass's ICE server, as `callRtcConfig` takes a profile's: STUN and TURN URLs only, and a TURN server only with its
 * username and credential. A browser refuses to make the connection at all with a bad entry in its list.
 */
function iceServer(raw: unknown): RTCIceServer[] {
  if (!raw || typeof raw !== "object") return [];
  const s = raw as Record<string, unknown>;
  const urls = (typeof s.urls === "string" ? [s.urls] : Array.isArray(s.urls) ? s.urls : [])
    .filter((u): u is string => typeof u === "string" && /^(stuns?|turns?):\S+$/i.test(u));
  if (!urls.length) return [];
  const username = typeof s.username === "string" && s.username.trim() ? s.username : undefined;
  const credential = typeof s.credential === "string" && s.credential.trim() ? s.credential : undefined;
  if (urls.some((u) => /^turns?:/i.test(u)) && (!username || !credential)) return [];
  return [{ urls, ...(username && { username }), ...(credential && { credential }) }];
}

export interface GroupCallAsk {
  sfu: string;
  g: string;
  /** My member key in the group, and its seed. */
  k: string;
  seed: Uint8Array;
  /** The name members know me by; the node prefers its own. */
  name?: string;
  fetch?: typeof fetch;
  /** A pass's `ws://` address on this machine is taken (tests only, `passUrlHolds`). */
  loopback?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Asks the group's node for a pass: a fresh request each try (its own `ts` and nonce). A `403` is asked again after
 * `GROUP_CALL_RETRY_MS`, since a node that has not taken the commit that let me in yet refuses me for a few seconds.
 * Every way it fails is one engine error a page says in a line.
 */
export async function fetchGroupCallToken(ask: GroupCallAsk): Promise<GroupCallPass> {
  const doFetch = ask.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = ask.now ?? Date.now, sleep = ask.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const host = new URL(ask.sfu).host, room = `g_${ask.g}`;
  const name = ask.name ? [...ask.name].slice(0, MAX_NAME).join("") : undefined;
  for (let attempt = 0; ; attempt++) {
    const request = signGroupCallRequest(ask.sfu, { g: ask.g, k: ask.k, ts: Math.floor(now() / 1000), n: toBase64Url(randomBytes(16)), name }, ask.seed);
    let response: Response;
    const signal = AbortSignal.timeout(GROUP_CALL_TIMEOUT_MS);
    try {
      // No redirect: one would send my key, name and signed request to a host the group never named.
      response = await doFetch(`${ask.sfu}/sfu/group-token`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), signal,
        redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
      });
    } catch (error) {
      throw timedOut(error, signal) ? engineError("hostTimedOut", { host }) : engineError("hostUnreachable", { host });
    }
    if (response.status === 403 && attempt < GROUP_CALL_RETRY_MS.length) {
      await sleep(GROUP_CALL_RETRY_MS[attempt]);
      continue;
    }
    if (response.status === 403) throw engineError("groupCallRefused", { host });
    if (response.status === 429) throw engineError("groupCallBusy", { host });
    let raw: unknown = null;
    if (response.ok) try { const text = await readCapped(response, MAX_REPLY_BYTES); raw = text === null ? null : JSON.parse(text); } catch { raw = null; }
    const pass = parseGroupCallPass(raw, room, ask.k, ask.loopback === true);
    if (!pass) throw engineError("groupCallFailed", { host });
    return pass;
  }
}

/**
 * Whether a request failed because its time ran out. A browser's `fetch` rejects with the signal's reason, a
 * `TimeoutError`; Node's `https.request` (the CLI's fetch, packages/cli groupCallFetch.ts) with an `AbortError` whose
 * `cause` is that `TimeoutError`; and a fetch may say only `AbortError` once the signal timed out. Moderation and
 * occupancy say both ways with one code, so only the token request asks.
 */
function isTimeout(error: unknown): boolean { return (error as { name?: unknown } | null)?.name === "TimeoutError"; }
function timedOut(error: unknown, signal: AbortSignal): boolean {
  return isTimeout(error) || isTimeout((error as { cause?: unknown } | null)?.cause) || (signal.aborted && isTimeout(signal.reason));
}

/** The room's state after an act (WISP 602 § Moderation, the reply): the sources taken from each key, and who is banned. */
export interface GroupCallRoomState { muted: Record<string, GroupCallSource[]>; banned: string[] }

/**
 * Why a moderation request did nothing. `not_admin`: I am not the group's admin, so nothing was sent. `refused`: the
 * node's 403. `rate_limited`: its 429, again after `retryAfter` seconds. `unsupported`: the group names no node, or
 * its node is older than the route (404 or 405). `unreachable`: no answer in time, or one that is not a room's state.
 */
export type GroupCallModerationCode = "not_admin" | "refused" | "rate_limited" | "unsupported" | "unreachable";
export type GroupCallModerationResult = { ok: true; state: GroupCallRoomState } | { ok: false; code: GroupCallModerationCode; retryAfter?: number };

/** A 429 that says no time (or says it badly) is asked again after the node's window, a minute; one that says more, an hour at most. */
const DEFAULT_RETRY_AFTER_S = 60;
const MAX_RETRY_AFTER_S = 3600;

export interface GroupCallModerationAsk {
  sfu: string;
  g: string;
  /** The seed of my member key in the group, the admin's. */
  seed: Uint8Array;
  act: GroupCallModerationAct;
  target?: string;
  src?: readonly GroupCallSource[];
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * Sends the admin's signed request to `<sfu>/sfu/group-moderate` (WISP 602 § Moderation) once, as a token request goes
 * (no redirect, no cookie, the same timeout and capped read), and says what came back as a code, never as a throw.
 */
export async function sendGroupCallModeration(ask: GroupCallModerationAsk): Promise<GroupCallModerationResult> {
  const doFetch = ask.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = ask.now ?? Date.now;
  const request = signGroupCallModeration({ sfu: ask.sfu, g: ask.g, act: ask.act, target: ask.target, src: ask.src, ts: Math.floor(now() / 1000) }, ask.seed);
  let response: Response;
  try {
    response = await doFetch(`${ask.sfu}/sfu/group-moderate`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), signal: AbortSignal.timeout(GROUP_CALL_TIMEOUT_MS),
      redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
    });
  } catch { return { ok: false, code: "unreachable" }; }
  if (response.status === 403) return { ok: false, code: "refused" };
  if (response.status === 429) return { ok: false, code: "rate_limited", retryAfter: retryAfterS(response.headers.get("Retry-After"), now()) };
  if (response.status === 404 || response.status === 405) return { ok: false, code: "unsupported" };
  let raw: unknown = null;
  if (response.ok) try { const text = await readCapped(response, MAX_REPLY_BYTES); raw = text === null ? null : JSON.parse(text); } catch { raw = null; }
  const state = parseGroupCallRoomState(raw);
  return state ? { ok: true, state } : { ok: false, code: "unreachable" };
}

/** `Retry-After` in seconds, given as seconds or as an HTTP date; the node's minute when it says none. */
const retryAfterS = (header: string | null, now: number): number => readRetryAfterS(header, now) ?? DEFAULT_RETRY_AFTER_S;

/** `Retry-After` in seconds, given as seconds or as an HTTP date, an hour at most; null when it is absent or unreadable. */
function readRetryAfterS(header: string | null, now: number): number | null {
  const value = header?.trim() ?? "";
  if (/^\d{1,10}$/.test(value)) return Math.min(Number(value), MAX_RETRY_AFTER_S);
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? Math.min(Math.max(0, Math.ceil((at - now) / 1000)), MAX_RETRY_AFTER_S) : null;
}

/**
 * The reply's room state, or null when it is none: its keys are member keys and its sources known ones, listed once and
 * sorted, as the WISP has the node write them. A key with no source left is not muted.
 */
export function parseGroupCallRoomState(raw: unknown): GroupCallRoomState | null {
  const state = (raw as { state?: unknown } | null)?.state as { muted?: unknown; banned?: unknown } | null | undefined;
  if (!state || typeof state !== "object" || !state.muted || typeof state.muted !== "object" || Array.isArray(state.muted) || !Array.isArray(state.banned)) return null;
  const muted: Record<string, GroupCallSource[]> = {};
  for (const [key, src] of Object.entries(state.muted)) {
    if (!isZ32Key(key) || !Array.isArray(src)) return null;
    const known = GROUP_CALL_SOURCES.filter(s => src.includes(s));
    if (known.length) muted[key] = known;
  }
  if (!state.banned.every(isZ32Key)) return null;
  return { muted, banned: [...new Set(state.banned as string[])].sort() };
}

/**
 * Whether the group's call is on (WISP 602 § Occupancy): how many members are in the room, and since when (unix
 * seconds) once one is; or why that is not known. `not_member`: I am not in the group, so nothing was sent.
 * `unsupported`: the group names no node, or its node is older than the route (404 or 405). `refused`: its 403.
 * `hidden`: Hide my IP is on, so nothing was sent (the node, the admin's choice, would learn this device's address).
 * `rate_limited`: its 429, with `retryAfter` the seconds its `Retry-After` says, or null when the page cannot read one.
 * `no_answer`: the request got no status at all (a network error, the timeout, or a node from before the route that
 * refuses the browser's preflight); the page waits longer each time. `bad_reply`: any other status, or a 200 that is
 * not an occupancy, or counts more members than the group's roster has. A `since` past now (beyond the clock skew a
 * request is allowed) is left out. Each of them says nothing about the call: a page shows it as it would without the route.
 */
export type GroupCallOccupancyResult =
  | ({ ok: true } & GroupCallOccupancy)
  | { ok: false; code: "not_member" | "hidden" | "unsupported" | "refused" | "no_answer" | "bad_reply" }
  | { ok: false; code: "rate_limited"; retryAfter: number | null };
export type GroupCallOccupancyCode = Extract<GroupCallOccupancyResult, { ok: false }>["code"];

export interface GroupCallOccupancyAsk {
  sfu: string;
  g: string;
  /** The seed of my member key in the group. */
  seed: Uint8Array;
  /** How many keys the group's roster has: a count above it is no occupancy. */
  members?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * Asks `<sfu>/sfu/group-occupancy` once, signed with my member key (WISP 602 § Occupancy), as a token request goes (no
 * redirect, no cookie, the same timeout and capped read), and says what came back as a result, never as a throw.
 */
export async function fetchGroupCallOccupancy(ask: GroupCallOccupancyAsk): Promise<GroupCallOccupancyResult> {
  const doFetch = ask.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = ask.now ?? Date.now;
  const request = signGroupCallOccupancy({ sfu: ask.sfu, g: ask.g, ts: Math.floor(now() / 1000) }, ask.seed);
  let response: Response;
  try {
    response = await doFetch(`${ask.sfu}/sfu/group-occupancy`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), signal: AbortSignal.timeout(GROUP_CALL_TIMEOUT_MS),
      redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
    });
  } catch { return { ok: false, code: "no_answer" }; }
  if (response.status === 403) return { ok: false, code: "refused" };
  if (response.status === 429) return { ok: false, code: "rate_limited", retryAfter: readRetryAfterS(response.headers.get("Retry-After"), now()) };
  if (response.status === 404 || response.status === 405) return { ok: false, code: "unsupported" };
  let raw: unknown = null;
  if (response.status === 200) try { const text = await readCapped(response, MAX_REPLY_BYTES); raw = text === null ? null : JSON.parse(text); } catch { raw = null; }
  const occupancy = parseGroupCallOccupancy(raw);
  if (!occupancy || (ask.members !== undefined && occupancy.count > ask.members)) return { ok: false, code: "bad_reply" };
  if (occupancy.since !== undefined && occupancy.since > Math.floor(now() / 1000) + GROUP_CALL_SKEW_S) delete occupancy.since;
  return { ok: true, ...occupancy };
}

/**
 * The reply's text, or null past `max` bytes: read as it comes and stopped there, so a node's endless (or gzip-bombed)
 * reply never sits whole in the engine's memory.
 */
async function readCapped(response: Response, max: number): Promise<string | null> {
  if (Number(response.headers.get("content-length")) > max) { await response.body?.cancel().catch(() => {}); return null; }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > max) return null;
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(all);
}
