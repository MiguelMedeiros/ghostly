import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GhostlyHttpError, LIMITS, parseLocalTarget, VIEWER_PERMISSIONS_POLICY, type ClientRequest, type ClientResponse, type LocalFetch } from "@ghostly/core";
import { bool, chatOf, nameKey, node, num, ownChatOf, settingsOf, shownName, state, str, type ApiContext, type Lookup, type Method, type Params } from "./apiKit";
import { CliError, shownValue } from "./errors";
import { guardText } from "./secretGuard";
import { isLive } from "./views";
import { CLIPBOARD_GUARD_HASH, CLIPBOARD_GUARD_SCRIPT, guardViewerAnswer, type PageGuard } from "@ghostly/core";

/**
 * Shared services (WISP 700/701, WISP 1100 phase 3b): a web app on this machine a contact may open over the chat's live
 * link, and a contact's app opened here on a loopback port. As on the Desktop: only loopback is reached, redirects are
 * handed back rather than followed, and a service is shared with each contact by name, never by default.
 */

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** The engine's way to reach a shared app: loopback only, no redirect followed, no cookies (Node sends none). */
export const nodeLocalFetch: LocalFetch = async (request) => {
  const url = new URL(request.url);
  if (!["http:", "https:"].includes(url.protocol) || !(LOOPBACK.has(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname))) {
    throw new Error("Shared services are reached on this machine only");
  }
  const response = await fetch(url, { method: request.method, headers: request.headers, body: request.body as BodyInit | null, signal: request.signal, redirect: "manual", ...(request.body ? { duplex: "half" } : {}) } as RequestInit);
  const headers: [string, string][] = [];
  response.headers.forEach((value, name) => headers.push([name, value]));
  return {
    status: response.status, headers,
    body: response.body ? (async function* () {
      const reader = response.body!.getReader();
      try { for (;;) { const { done, value } = await reader.read(); if (done) return; if (value?.length) yield value; } } finally { reader.cancel().catch(() => {}); }
    })() : null,
  };
};

/**
 * Contact services open on loopback ports, by `<peer>/<service>`, while this process runs: each as soon as it starts
 * opening, so a second `service open` meanwhile answers the same one. A server that could not open is taken out.
 */
const open = new Map<string, Promise<OpenedService>>();
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Cookie names an opened service may set and have passed back (browsers keep about 180 per host). */
const MAX_COOKIE_NAMES = 256;

/**
 * The cookie that shows a browser was given this service's link here. It is this machine's, never the contact's:
 * it is not passed on to the contact, and a `Set-Cookie` from the contact by that name is dropped.
 */
export const OPEN_COOKIE = "ghostly_open";
/** The link `service open` prints: it sets `OPEN_COOKIE` and sends the browser on to `/`. */
const OPEN_PATH = "/.ghostly-open/";

/**
 * Only the cookies this service set itself (by name, from its own `Set-Cookie`) go on to the contact; any other a
 * browser sends (one set for localhost by another app here, this machine's `OPEN_COOKIE`) stays here.
 */
export function ownCookies(header: string, names: ReadonlySet<string>): string | null {
  const kept = header.split(";").map((pair) => pair.trim()).filter((pair) => {
    const at = pair.indexOf("=");
    const name = at > 0 ? pair.slice(0, at).trim() : "";
    return !!name && name !== OPEN_COOKIE && names.has(name);
  });
  return kept.length ? kept.join("; ") : null;
}

/** The cookie a `Set-Cookie` sets, by name. */
export function setCookieName(value: string): string | null {
  const at = value.indexOf("="), end = value.indexOf(";");
  if (at <= 0 || (end !== -1 && end < at)) return null;
  return value.slice(0, at).trim() || null;
}

/**
 * A contact's `Set-Cookie` as this machine passes it to the browser: without `Domain`, so the cookie stays on the
 * service's own host name (not every *.localhost). Null for one this machine does not take (`OPEN_COOKIE`, no name).
 */
export function hostOnlyCookie(value: string): string | null {
  const name = setCookieName(value);
  if (!name || name === OPEN_COOKIE) return null;
  return value.split(";").filter((part, i) => i === 0 || !/^\s*domain\s*(=|$)/i.test(part)).join(";");
}

/** A cookie's values in a `Cookie` header, by name (a page may set another by the same name on a narrower path). */
function cookieValues(header: string | undefined, name: string): string[] {
  return (header ?? "").split(";").flatMap((pair) => {
    const at = pair.indexOf("=");
    return at > 0 && pair.slice(0, at).trim() === name ? [pair.slice(at + 1).trim()] : [];
  });
}

function sameSecret(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** How an opened service reaches the contact's app: the engine's `request` for that contact and service. */
export type ServiceSend = (request: ClientRequest) => Promise<ClientResponse>;

export interface OpenedService {
  server: Server;
  /** The link to open: it hands the browser this service's cookie, then shows `/`. */
  url: string;
  /** The service's own host name, `<random>.localhost:<port>`: any other `Host` is not this service. */
  host: string;
}

/**
 * Added to every answer of a contact's app, next to any policy the contact sends (a browser enforces both): its
 * requests (fetch, XHR, beacons, WebSockets, EventSource) and forms reach only its own origin, the contact's server;
 * its scripts, pictures, frames, fonts, media, styles and workers its own origin and https sites (and inline, data:
 * and blob: content), never plain http. The page is served from `<random>.localhost`, which Chrome counts as this
 * machine, so its own guard for requests to local addresses (Local Network Access) would not ask before the page
 * reached another service on 127.0.0.1 or the local network, and a policy cannot tell a public https site from one
 * here or on the local network with a trusted certificate: requests that can read an answer or post go nowhere else.
 * Inline scripts and styles stay allowed: this policy bounds where the page reaches, not how the app is written. A
 * top-level navigation is not covered: no browser lets a policy bound it.
 */
export const OPENED_SERVICE_CSP = "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'";

/**
 * The policy while Hide my IP from contacts is on (`relayOnly`): no `https:`, so the page loads nothing but its own
 * origin. A picture or script from a server the contact names would show that server this machine's address.
 */
export const OPENED_SERVICE_CSP_RELAY_ONLY = "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'";

/**
 * Added to the policy of every answer, as the extension's viewer adds it (`sandboxed()`): the page keeps its scripts,
 * its origin (cookies, storage) and its forms, but starts no download, opens no window or tab (a `target="_blank"`
 * link, `window.open`) and shows none of the browser's own dialogs (`alert`, `confirm`, `prompt`), as on the web and in
 * Desktop. A tab here has no word of the person's tap, so a link the app opens in a new window is dropped, as the
 * sandbox drops it.
 */
export const OPENED_SERVICE_SANDBOX = "sandbox allow-scripts allow-same-origin allow-forms";

/** The types a tab shows as a page; a browser saves any other as a file (the extension's `SHOWN_TYPES`). */
const SHOWN_TYPES = new Set([
  "text/html", "text/plain", "text/css", "text/javascript", "text/xml", "application/xml", "application/xhtml+xml", "application/json", "application/javascript",
  "image/svg+xml", "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon", "image/vnd.microsoft.icon",
  "video/mp4", "video/webm", "audio/mpeg", "audio/ogg", "audio/wav", "audio/webm", "audio/mp4", "audio/flac",
]);

/** The `Sec-Fetch-Dest` of a page's own load: the tab's, or a frame's. */
const PAGE_LOADS = new Set(["document", "iframe", "frame"]);

/** A page's load answered with a file to save (`shownAsPage` false): refused, as the extension's viewer refuses it. */
export const SERVICE_SAVES_A_FILE = "The app answered a page with a file to save";

/**
 * Whether a browser would show this answer to a page's load, not save it as a file (the extension's `shownAsPage`).
 * The sandbox keeps the page from starting a download, but a load that no page of the app started (the link
 * `service open` gives, a reload, back) has none, so it is refused instead, as Desktop and the web view save no file a
 * contact's app sends. Fail closed: no type, an unknown one, several, or a disposition other than inline.
 */
function shownAsPage(status: number, headers: [string, string][]): boolean {
  const named = (name: string) => headers.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
  if (status === 204 || status === 205 || (status >= 300 && status < 400 && named("location").length)) return true;
  if (named("content-disposition").some((value) => value.split(";")[0].trim().toLowerCase() !== "inline")) return false;
  const types = named("content-type").flatMap((value) => value.split(","));
  return types.length === 1 && SHOWN_TYPES.has(types[0].split(";")[0].trim().toLowerCase());
}

/**
 * The contact's headers that are not passed on: each makes the browser send something to a place it names, outside
 * `connect-src` (violation and network-error reports, and the endpoints they go to; `Link` preloads, prefetches and
 * early connections; `Speculation-Rules` prefetches and prerenders). Only the contact's server is reached.
 */
export const OPENED_SERVICE_DROPPED_HEADERS = ["content-security-policy-report-only", "reporting-endpoints", "report-to", "nel", "link", "speculation-rules"];

/**
 * A contact's headers that would set the page's browser features (camera, microphone, location, a device): the
 * viewer's own `VIEWER_PERMISSIONS_POLICY` takes their place, as in the extension's viewer (core `withViewerPolicy`).
 */
const OPENED_SERVICE_FEATURE_HEADERS = ["permissions-policy", "feature-policy"];

/** The directives of a contact's policy that send reports to a URL it names, dropped from it. */
export const OPENED_SERVICE_DROPPED_DIRECTIVES = ["report-uri", "report-to"];

/** A contact's `Content-Security-Policy` value (one policy or several joined by commas) without its report directives. */
export function withoutReports(value: string): string {
  return value.split(",")
    .map((policy) => policy.split(";").filter((directive) => !OPENED_SERVICE_DROPPED_DIRECTIVES.includes(directive.trim().split(/\s+/)[0].toLowerCase())).join(";").trim())
    .filter((policy) => policy.replaceAll(";", "").trim())
    .join(", ");
}

/**
 * What each page of the app runs first, as in the web runner (`guardViewerAnswer`): the clipboard guard. The viewer's
 * `clipboard-write=()` keeps the page off `navigator.clipboard`, but not off `execCommand("copy")`, which a browser
 * allows for a while after any tap, from a timer too.
 */
const OPENED_SERVICE_GUARDS: PageGuard[] = [{ script: CLIPBOARD_GUARD_SCRIPT, hash: CLIPBOARD_GUARD_HASH }];

/** `service open` while Hide my IP from contacts is on (as the browser extension refuses to open one). */
export const SERVICE_OPEN_OFF_RELAY_ONLY = "A contact's app does not open here while Hide my IP from contacts is on: a browser tab cannot keep its page off WebRTC";

/** `service open` or `service close` in a one-shot: only the daemon keeps a contact's app open on a port. */
export const SERVICE_NEEDS_DAEMON = "An opened service lives in the daemon: start `ghostly daemon --detach` first";

function plain(response: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers, "content-security-policy": OWN_ANSWER_CSP, "x-content-type-options": "nosniff" });
  response.end(text);
}

/**
 * The policy of this machine's own answers on the service's origin (its 404, 413, 502, 503, the link's redirect): they
 * load and reach nothing. A page of the app may frame one, as it is on its own origin, and use its window: what it
 * sends from there is bounded by this policy, so it must be no looser than `OPENED_SERVICE_CSP`.
 */
export const OWN_ANSWER_CSP = "default-src 'none'; form-action 'none'; base-uri 'none'";

/**
 * A contact's app on a loopback port of this machine, under a host name of its own (`<random>.localhost`): its
 * cookies and storage are its own, apart from any other app on 127.0.0.1 or localhost, and a name that merely
 * resolves here (DNS rebinding) is not it. Only a browser given the link (which sets `OPEN_COOKIE`) is served; anyone
 * else on this machine who finds the port gets 404. The body streams through, bounded by `MAX_RESPONSE_BYTES`.
 * `relayOnly`: Hide my IP from contacts was on when it opened (`OPENED_SERVICE_CSP_RELAY_ONLY`). Either way with
 * `OPENED_SERVICE_SANDBOX`.
 */
export async function openServiceServer(send: ServiceSend, port = 0, { relayOnly = false }: { relayOnly?: boolean } = {}): Promise<OpenedService> {
  const policy = `${relayOnly ? OPENED_SERVICE_CSP_RELAY_ONLY : OPENED_SERVICE_CSP}; ${OPENED_SERVICE_SANDBOX}`;
  const name = `${randomBytes(16).toString("hex")}.localhost`;
  const token = randomBytes(32).toString("hex");
  const cookies = new Set<string>();
  let host = "", portless = "";
  const server = createServer((request, response) => {
    const asked = request.headers.host?.toLowerCase();
    if (!asked || (asked !== host && asked !== portless)) return plain(response, 404, "Not found");
    const path = request.url ?? "/";
    if (path.startsWith(OPEN_PATH)) {
      if (!sameSecret(path.slice(OPEN_PATH.length), token)) return plain(response, 404, "Not found");
      return plain(response, 303, "", { location: "/", "referrer-policy": "no-referrer", "set-cookie": `${OPEN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax` });
    }
    if (!cookieValues(request.headers.cookie, OPEN_COOKIE).some((value) => sameSecret(value, token))) return plain(response, 404, "Not found");
    const chunks: Buffer[] = [];
    let size = 0, refused = false;
    request.on("data", (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > LIMITS.maxRequestBodyBytes) {
        refused = true;
        chunks.length = 0;
        plain(response, 413, "The request body is too large", { connection: "close" });
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => { if (!refused) void proxy(request, response, chunks, send, cookies, policy); });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
  const on = (server.address() as AddressInfo).port;
  host = `${name}:${on}`;
  // On port 80 a browser leaves the port out of Host (`new URL("http://a.localhost:80/").host` is `a.localhost`).
  if (on === 80) portless = name;
  return { server, host, url: `http://${host}${OPEN_PATH}${token}` };
}

/**
 * Sends the request on with its body joined once, and empties `chunks`. Not async, and called with the pieces rather
 * than the body: `proxy` waits for the answer and then streams it, maybe for long, and its suspended frame would
 * otherwise keep the pieces and the joined copy (up to `LIMITS.maxRequestBodyBytes` each) all that time.
 */
function start(send: ServiceSend, request: IncomingMessage, headers: [string, string][], chunks: Buffer[], signal: AbortSignal): Promise<ClientResponse> {
  return send({ method: request.method ?? "GET", path: request.url ?? "/", headers, body: joined(chunks), maxResponseBytes: MAX_RESPONSE_BYTES, signal });
}

/**
 * The pieces as one body in memory of its own (never a slice of Node's shared pool, as `Buffer.concat` gives for a
 * small one: whatever reads its `.buffer` reads only these bytes), and `chunks` emptied. No pieces: no body.
 */
function joined(chunks: Buffer[]): Uint8Array | null {
  if (!chunks.length) return null;
  const body = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  chunks.length = 0;
  return body;
}

async function proxy(request: IncomingMessage, response: ServerResponse, chunks: Buffer[], send: ServiceSend, cookies: Set<string>, policy: string): Promise<void> {
  // A browser that goes away stops the contact's answer too.
  const stop = new AbortController();
  response.on("close", () => { if (!response.writableFinished) stop.abort(); });
  try {
    const headers = Object.entries(request.headers).flatMap(([name, value]) => (Array.isArray(value) ? value.map((v) => [name, v] as [string, string]) : value === undefined ? [] : [[name, value] as [string, string]]))
      .flatMap(([name, value]): [string, string][] => {
        if (name.toLowerCase() !== "cookie") return [[name, value]];
        const own = ownCookies(value, cookies);
        return own ? [[name, own]] : [];
      });
    const sent = await start(send, request, headers, chunks, stop.signal);
    const destination = request.headers["sec-fetch-dest"];
    const answer = { status: sent.status, ...(await guardViewerAnswer(sent.headers, sent.body, typeof destination === "string" ? destination : null, OPENED_SERVICE_GUARDS)) };
    const out: Record<string, string | string[]> = {};
    for (const [name, value] of answer.headers) {
      const lower = name.toLowerCase();
      if (lower === "transfer-encoding" || lower === "connection" || OPENED_SERVICE_DROPPED_HEADERS.includes(lower) || OPENED_SERVICE_FEATURE_HEADERS.includes(lower)) continue;
      if (lower === "set-cookie") {
        const cookie = hostOnlyCookie(value);
        if (!cookie) continue;
        if (cookies.size < MAX_COOKIE_NAMES) cookies.add(setCookieName(cookie)!);
        out[lower] = [...((out[lower] as string[] | undefined) ?? []), cookie];
      } else if (lower === "content-security-policy") {
        const policy = withoutReports(value);
        if (policy) out[lower] = [...((out[lower] as string[] | undefined) ?? []), policy];
      } else out[lower] = value;
    }
    out["content-security-policy"] = [...((out["content-security-policy"] as string[] | undefined) ?? []), policy];
    out["permissions-policy"] = VIEWER_PERMISSIONS_POLICY;
    // What the browser loads (`Sec-Fetch-Dest`, which no page can set): a page's own load is refused when the browser
    // would save its answer as a file.
    const dest = request.headers["sec-fetch-dest"];
    if (typeof dest === "string" && PAGE_LOADS.has(dest.toLowerCase()) && !shownAsPage(answer.status, answer.headers)) {
      stop.abort();
      return plain(response, 502, SERVICE_SAVES_A_FILE);
    }
    response.writeHead(answer.status, out);
    // Streamed, not gathered: past the cap (or when the contact drops it) the body stops and the connection closes.
    await pipeline(Readable.from(answer.body, { objectMode: false }), response);
  } catch (error) {
    // Once the status line is out, a second one cannot follow: the response is cut, and the browser sees it end short.
    if (response.headersSent) { response.destroy(); return; }
    const gone = error instanceof GhostlyHttpError && ["unreachable", "timeout", "closed", "offline"].includes(error.code);
    plain(response, gone ? 503 : 502, gone ? "This service is not reachable. Services exist while their ghost is online." : `The request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The service a command names, by its id: one of this profile's. The engine changes nothing for an id it does not
 * know and says nothing, so a mistyped id read as done ("shared": true, with a contact). Or by its name, when no other
 * service has that name (`service add "My App"` makes `my-app`): before, the name was refused as "No service" while
 * `service list` showed it. An id comes first; a name several services share is refused with their ids. Read from the
 * engine's services in the order a state lists them (the oldest first), not from a state: each built every chat's view
 * for it (~10 ms at 1,000 chats).
 */
function serviceOf(ctx: ApiContext, params: Params): string {
  const given = str(params, "service", true);
  const services = [...node(ctx).services].sort((a, b) => a.createdAt - b.createdAt);
  if (services.some((s) => s.id === given)) return given;
  const named = servicesNamed(services, given);
  if (named.length === 1) return named[0];
  throw noService(given, named);
}

/** The ids of the services `given` names by their name, compared as a chat's label is (`nameKey`: one case, one form). */
function servicesNamed(services: readonly { id: string; name: string }[], given: string): string[] {
  const key = nameKey(given);
  return key ? services.filter((s) => nameKey(s.name) === key).map((s) => s.id) : [];
}

/** No service of that id or name, or a name several services share: which ids it names. Same code and exit either way. */
function noService(given: string, named: readonly string[]): CliError {
  const quoted = shownValue(given);
  if (!named.length) return new CliError("not_found", `No service ${quoted} (ghostly service list)`);
  const which = `${named.length} services, ${named.slice(0, -1).join(", ")} and ${named.at(-1)}: use one of their ids`;
  return new CliError("not_found", `No service with id ${quoted}. ${quoted} is the name of ${which} (ghostly service list)`);
}

/**
 * On, unless `off`; or as the answer's own key (`shared`, `enabled`) says, when a socket client sends it back. Before,
 * only `off` was read, so `{"shared": false}` shared the service with the contact and `{"enabled": false}` turned it on.
 * Both, saying the opposite, are refused: neither is guessed.
 */
function onUnlessOff(params: Params, key: string): boolean {
  const on = !bool(params, "off");
  if (params[key] === undefined || params[key] === null) return on;
  const said = bool(params, key);
  if (params.off !== undefined && params.off !== null && said !== on) throw new CliError("bad_request", `${key}: ${said} and off: ${!on} say the opposite: give one of them`);
  return said;
}

/**
 * A port the person chose that could not be taken, in words that name it. Before, one in use was Node's EADDRINUSE as
 * `engine`, and one not allowed read as a file (`localFileError`): "Not allowed to write or read the path".
 */
/** As long as the engine keeps a service's name (node.ts addService) and the Desktop's form takes it (Services.tsx). */
const MAX_SERVICE_NAME_LENGTH = 48;

/**
 * The `name` of `service add`, refused as a chat's or the profile's name is (`shownName`), before anything is made.
 * Before, one of spaces was the engine's plain error as `engine` (exit 1), and a longer one was cut with exit 0.
 */
function serviceNameOf(params: Params): string {
  const name = shownName(str(params, "name", true), MAX_SERVICE_NAME_LENGTH, "A service's name");
  // The engine cuts at 48 UTF-16 units, where a character of two units (most emoji) counts as 2.
  if (name.length > MAX_SERVICE_NAME_LENGTH) {
    throw new CliError("bad_request", `A service's name is up to ${MAX_SERVICE_NAME_LENGTH} characters as stored, an emoji counting as 2 (this one is ${name.length})`, { length: name.length, max: MAX_SERVICE_NAME_LENGTH });
  }
  return name;
}

/** `service add`'s name and target, checked with no profile open (api.ts `refuseBeforeStart`). */
export function serviceShape(params: Params): { name: string; target: string } {
  const name = serviceNameOf(params);
  const target = str(params, "target", true);
  // The engine's own check of the target (core http.ts `parseLocalTarget`), the only one: a query, a fragment, a user
  // and password or a scheme other than http(s) is the person's input to fix, `bad_request` naming it. Thrown by the
  // engine, they were plain errors, `engine` (exit 1): "the engine failed" (agents#894). A check of its own here
  // read `localhost:8080` as the scheme `localhost:`, refused `127.0.0.1:8080` as no URL, and let `127.0.0.2` through
  // for the engine to refuse in other words.
  try { parseLocalTarget(target); } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    // Read as the engine reads it (no scheme is http) and named without its user, password, query and fragment: the
    // parts refused here can hold a secret (a token). One that is no URL at all (a mistyped port) is not repeated: it
    // has no parts to tell apart, and a token or password in it would be said whole.
    const text = target.trim();
    let shown = "";
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
      shown = `: ${url.protocol}//${url.host}${url.pathname}`;
    } catch { /* Not a URL: not repeated. */ }
    throw new CliError(/^Only services on this machine/.test(said) ? "refused" : "bad_request", `${said}${shown}`);
  }
  // Every contact it is shared with reads its name, as a group's members read the group's.
  guardText(name, bool(params, "force"), "service's name", "add it");
  return { name, target };
}

function portError(error: unknown, port: number): unknown {
  const { code } = (error ?? {}) as { code?: unknown };
  if (port && code === "EADDRINUSE") return new CliError("busy", `Port ${port} is in use on this machine: choose another, or leave out --port`);
  if (port && (code === "EACCES" || code === "EPERM")) return new CliError("refused", `Port ${port} is not allowed for this user: choose another, or leave out --port`);
  return error;
}

/** What a one-shot looks up before any chat starts (api.ts `startOnceFound`): the service, and `enable`'s on or off first, as it reads them. */
export const SERVICE_LOOKUPS: Record<string, Lookup> = {
  "service.remove": serviceOf,
  "service.enable": (ctx, params) => { onUnlessOff(params, "enabled"); return serviceOf(ctx, params); },
};

export const SERVICE_METHODS: Record<string, Method> = {
  async "service.list"(ctx) {
    return { services: state(ctx).services.map((s) => ({ id: s.id, name: s.name, target: s.target, enabled: s.enabled, sharedWith: s.sharedWith ?? [], requests: s.requests })) };
  },
  async "service.add"(ctx, params) {
    const { name, target } = serviceShape(params);
    // `service`, as the rest of the family answers it; `serviceId` (the engine's key) stays beside it for a release.
    const { serviceId } = node(ctx).addService({ name, target });
    return { service: serviceId, serviceId };
  },
  async "service.remove"(ctx, params) {
    const serviceId = serviceOf(ctx, params);
    await node(ctx).removeService({ serviceId });
    return { removed: serviceId };
  },
  async "service.enable"(ctx, params) {
    const enabled = onUnlessOff(params, "enabled");
    const serviceId = serviceOf(ctx, params);
    await node(ctx).setServiceEnabled({ serviceId, enabled });
    return { service: serviceId, enabled };
  },
  async "service.share"(ctx, params) {
    // A grant the contact keeps using: only what this side chose names its chat, as for `call auto --from`.
    const link = ownChatOf(ctx, params);
    const shared = onUnlessOff(params, "shared");
    const serviceId = serviceOf(ctx, params);
    await node(ctx).setServiceShared({ serviceId, peerPubKeyZ32: link.peerPubKeyZ32, shared });
    return { service: serviceId, chat: link.id, shared };
  },
  /** What a contact shares with this profile (while its app is live). */
  async "service.peer"(ctx, params) {
    const link = chatOf(ctx, params);
    return { chat: link.id, live: isLive(link), services: link.peerServices ?? [] };
  },
  /** A contact's shared app on a loopback port of this machine, as the Desktop opens it in a window. */
  async "service.open"(ctx, params) {
    if (ctx.mode !== "daemon") throw new CliError("unavailable", SERVICE_NEEDS_DAEMON);
    // Hide my IP from contacts: the app would run in an ordinary browser tab, where nothing keeps its page off WebRTC
    // (a STUN server the contact names would see this machine's address), so none opens while it is on.
    if (settingsOf(ctx).relayOnly === true) throw new CliError("unavailable", SERVICE_OPEN_OFF_RELAY_ONLY);
    const link = chatOf(ctx, params);
    const service = str(params, "service", true);
    const key = `${link.peerPubKeyZ32}/${service}`;
    const port = num(params, "port", 0, { min: 0, max: 65535, whole: true });
    // One the contact took back (or no longer live): before, one open here answered its old link with exit 0, a port
    // where each request was a 404 until `service close`. It closes, and the answer is a first open's.
    if (!link.peerServices?.some((s) => s.id === service)) {
      const held = open.get(key);
      if (held) {
        open.delete(key);
        const entry = await held.catch(() => undefined);
        if (entry) await closeOpened(entry);
      }
      throw new CliError("not_found", `The contact shares no service ${service} (or is not live)`);
    }
    // One still opening counts: before, two opens at once each made a server, and `service close` closed only the second.
    const already = await open.get(key)?.catch(() => undefined);
    if (already) {
      // Another port asked for: the link on this one, with exit 0, left a script that was told a port on the wrong one.
      const on = (already.server.address() as AddressInfo).port;
      if (port && port !== on) throw new CliError("busy", `That service is open here on port ${on}: ghostly service close ${link.id} ${service} first, or leave out --port`);
      return { chat: link.id, service, url: already.url };
    }
    const peer = link.peerPubKeyZ32;
    // Another open began while this one waited: it answers that one.
    if (open.has(key)) return SERVICE_METHODS["service.open"](ctx, params);
    const opening = openServiceServer((request) => node(ctx).request(peer, service, request), port).catch((error: unknown) => {
      if (open.get(key) === opening) open.delete(key);
      throw portError(error, port);
    });
    open.set(key, opening);
    const opened = await opening;
    return { chat: link.id, service, url: opened.url };
  },
  async "service.close"(ctx, params) {
    // A one-shot has none open: it said "not open here" of one the daemon has.
    if (ctx.mode !== "daemon") throw new CliError("unavailable", SERVICE_NEEDS_DAEMON);
    const link = chatOf(ctx, params);
    const key = `${link.peerPubKeyZ32}/${str(params, "service", true)}`;
    const pending = open.get(key);
    open.delete(key);
    const entry = await pending?.catch(() => undefined);
    if (!entry) throw new CliError("not_found", "That service is not open here");
    await closeOpened(entry);
    return { closed: key };
  },
};

/**
 * Closed means closed: an answer still streaming (a page's EventSource) kept `close` waiting for good, and kept coming.
 * Each connection's end stops the contact's answer too (`proxy`).
 */
function closeOpened(entry: OpenedService): Promise<void> {
  return new Promise<void>((resolve) => {
    entry.server.close(() => resolve());
    entry.server.closeAllConnections();
  });
}

/**
 * `chat remove`: the services opened from a contact no chat here has any more. Before, they stayed on their ports, each
 * request a 503, and `service close` answered `No chat` for good.
 */
export async function closeServicesOf(ctx: ApiContext, peer: string): Promise<void> {
  if (state(ctx).links.some((link) => link.peerPubKeyZ32 === peer)) return;
  const keys = [...open.keys()].filter((key) => key.startsWith(`${peer}/`));
  await Promise.all(keys.map(async (key) => {
    const pending = open.get(key);
    open.delete(key);
    const entry = await pending?.catch(() => undefined);
    if (entry) await closeOpened(entry);
  }));
}
