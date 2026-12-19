import { concatBytes, utf8Encode } from "./bytes";
import {
  CHUNK_KIND,
  LIMITS,
  encodeControl,
  isHeaderList,
  sendBody,
  type ChunkFrame,
  type FrameChannel,
  type HeaderList,
  type HttpRequestFrame,
  type HttpResponseFrame,
  type ResetFrame,
} from "./frames";

/**
 * HTTP over the Ghostly data link (`ghostly-http/1`).
 *
 * The client names a service id and an origin-form path. The host owns the
 * mapping from service id to a loopback target the user configured; nothing a
 * remote peer sends can change where a request goes.
 */

// ---------------------------------------------------------------------------
// Local targets
// ---------------------------------------------------------------------------

export interface LocalTarget {
  /** e.g. `http://localhost:3400` */
  origin: string;
  /** Path prefix without trailing slash, `""` for the root. */
  basePath: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Accepts `localhost:3400`, `http://127.0.0.1:8080/app`, … and nothing that is not loopback. */
export function parseLocalTarget(input: string): LocalTarget {
  let text = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("Not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https targets are supported");
  if (url.username || url.password) throw new Error("Credentials in the target URL are not supported");
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error("Only services on this machine can be shared (localhost, 127.0.0.1 or [::1])");
  }
  if (url.search || url.hash) throw new Error("The target cannot contain a query or fragment");
  // Port 0 asks the system for any free port when listening: nothing ever answers on it, so every contact who opened
  // the service got a failure that said nothing about why.
  if (url.port === "0") throw new Error("Port 0 is not a port a web app can listen on");
  return { origin: url.origin, basePath: url.pathname.replace(/\/+$/, "") };
}

export function formatLocalTarget(target: LocalTarget): string {
  return `${target.origin}${target.basePath}`;
}

/**
 * Whether one segment of a path may read as `..` (or `.`, or hold a separator) on some server, though the URL parser
 * kept it: servers that drop a segment's `;params` before they normalize (Tomcat, Jetty, older Spring) read `..;` and
 * `..;jsessionid=1` as `..`, and one that decodes twice (a proxy in front of the app) reads `%252e%252e` as `..`.
 */
function climbsOut(segment: string): boolean {
  // A plain `.` or `..` is the URL parser's to resolve, and the base path check below sees where it lands.
  if (segment === "." || segment === "..") return false;
  let text = segment;
  for (let round = 0; round < 4; round++) {
    const bare = text.split(";")[0];
    if (bare === "." || bare === ".." || /[/\\]/.test(text)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      return false;
    }
    if (decoded === text) return false;
    text = decoded;
  }
  return true;
}

/**
 * Resolves a peer-supplied path against the configured target. Returns null
 * unless the result stays on the target origin and under its base path.
 */
export function resolveTargetUrl(target: LocalTarget, path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 32 || code === 127) return null;
  }
  const queryAt = path.indexOf("?");
  const pathPart = queryAt === -1 ? path : path.slice(0, queryAt);
  // Some servers read `\` in the path as `/`. In the query a browser's fetch leaves it raw (`?path=C:\x`), so it passes.
  if (pathPart.includes("\\")) return null;
  // Encoded separators survive URL normalization here but not in every server:
  // one that decodes `%2f` before routing would take `/app/..%2fadmin` to `/admin`.
  if (/%(2f|5c|2e)/i.test(pathPart)) return null;
  if (pathPart.split("/").some(climbsOut)) return null;
  let url: URL;
  try {
    url = new URL(`${target.origin}${target.basePath}${path}`);
  } catch {
    return null;
  }
  if (url.origin !== target.origin || url.username || url.password) return null;
  if (target.basePath && url.pathname !== target.basePath && !url.pathname.startsWith(`${target.basePath}/`)) {
    return null;
  }
  return url.href;
}

// ---------------------------------------------------------------------------
// Header hygiene
// ---------------------------------------------------------------------------

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Set by the host's own HTTP stack, or meaningless once proxied. */
const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "origin",
  "referer",
  "content-length",
  "accept-encoding",
  "forwarded",
  "via",
  // Frameworks trust these from a proxy in front of them: they rewrite the
  // client address, the routed URL or the method the app sees.
  "x-real-ip",
  "x-client-ip",
  "x-cluster-client-ip",
  "true-client-ip",
  "cf-connecting-ip",
  "fastly-client-ip",
  "x-original-url",
  "x-original-uri",
  "x-original-host",
  "x-original-method",
  "x-rewrite-url",
  "x-host",
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
]);

/** `X-Forwarded-For/Host/Proto/Port/Prefix/Server/…`: all of them describe a proxy we are not. */
const DROPPED_REQUEST_HEADER_PREFIXES = ["sec-", "proxy-", "x-forwarded-"];

/** The local fetch decodes the body, so the encoding headers no longer apply. */
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "strict-transport-security",
  "alt-svc",
  "public-key-pins",
]);

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function isCleanHeaderValue(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0 || code === 10 || code === 13) return false;
  }
  return true;
}

export function sanitizeRequestHeaders(headers: HeaderList): HeaderList {
  return headers.filter(([name, value]) => {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name) || !isCleanHeaderValue(value)) return false;
    if (HOP_BY_HOP.has(lower) || DROPPED_REQUEST_HEADERS.has(lower)) return false;
    return !DROPPED_REQUEST_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
  });
}

/**
 * A cookie's `Path` as the client sees the app: without the target's base path, which the client never sees (as
 * `relativizeLocation` takes it off), so a cookie the app keeps on `/notes` is sent back to its `/home` at `/`. One
 * outside the base path would never be sent at all and goes on `/`; one that does not start with `/` the browser
 * ignores, so it stays.
 */
function cookieOnClient(cookie: string, target: LocalTarget): string {
  if (!target.basePath) return cookie;
  return cookie.replace(/;\s*path\s*=\s*([^;]*)/gi, (attribute, value: string) => {
    const path = value.trim();
    if (!path.startsWith("/")) return attribute;
    const under = path === target.basePath || path.startsWith(`${target.basePath}/`);
    return `; Path=${under ? path.slice(target.basePath.length) || "/" : "/"}`;
  });
}

/** `from`: the local URL of the request answered, the one a relative `Location` is read against. */
export function sanitizeResponseHeaders(headers: HeaderList, target: LocalTarget, from?: string): HeaderList {
  const out: HeaderList = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name) || !isCleanHeaderValue(value)) continue;
    if (HOP_BY_HOP.has(lower) || DROPPED_RESPONSE_HEADERS.has(lower)) continue;
    if (lower === "location" || lower === "content-location") {
      // Off-target locations are dropped, never disclosed.
      const location = relativizeLocation(value, target, from);
      if (location !== null) out.push([name, location]);
    } else if (lower === "set-cookie") {
      // The cookie belongs to the virtual origin on the client, not to localhost.
      out.push([name, cookieOnClient(value.replace(/;\s*domain\s*=[^;]*/gi, ""), target)]);
    } else {
      out.push([name, value]);
    }
  }
  return out;
}

/**
 * The contact's headers a viewer does not pass on: each makes the browser send something to a place it names, outside
 * `connect-src` (violation and network-error reports, and the endpoints they go to; `Link` preloads, prefetches and
 * early connections; `Speculation-Rules` prefetches and prerenders). With Hide my IP from contacts on, that place would
 * learn this device's address. The same list as the CLI's `OPENED_SERVICE_DROPPED_HEADERS` and Desktop's
 * `DROPPED_HEADERS`.
 */
export const VIEWER_DROPPED_HEADERS = ["content-security-policy-report-only", "reporting-endpoints", "report-to", "nel", "link", "speculation-rules"];

/** The directives of a contact's policy that send reports to a URL it names, dropped from it (`OPENED_SERVICE_DROPPED_DIRECTIVES`). */
export const VIEWER_DROPPED_DIRECTIVES = ["report-uri", "report-to"];

/** A contact's `Content-Security-Policy` value (one policy or several joined by commas) without its report directives. */
function withoutReports(value: string): string {
  return value.split(",")
    .map((policy) => policy.split(";").filter((directive) => !VIEWER_DROPPED_DIRECTIVES.includes(directive.trim().split(/\s+/)[0].toLowerCase())).join(";").trim())
    .filter((policy) => policy.replace(/;/g, "").trim())
    .join(", ");
}

/**
 * A contact's response headers as a viewer serves them to the page (the extension's viewer tab, Desktop's viewer
 * window, the web app's view).
 * The contact's app decides them, and the wire checks only that they are strings, so a header whose name
 * is not a token or whose value carries CR, LF or NUL is dropped: it could otherwise add headers of its own. Each
 * `Set-Cookie` stays on the exact origin it came from (no `Domain=`), and one holding several cookies on separate
 * lines becomes one header per cookie. No header or policy directive that sends a report or an early request elsewhere
 * (`VIEWER_DROPPED_HEADERS`, `VIEWER_DROPPED_DIRECTIVES`); a policy left empty goes.
 */
export function viewerResponseHeaders(headers: HeaderList): HeaderList {
  const out: HeaderList = [];
  for (const [name, value] of headers) {
    if (typeof name !== "string" || typeof value !== "string" || !HEADER_NAME.test(name)) continue;
    const lower = name.toLowerCase();
    if (VIEWER_DROPPED_HEADERS.includes(lower)) continue;
    if (lower === "set-cookie") {
      for (const cookie of value.split(/\r?\n/)) {
        const scoped = cookie.replace(/;\s*domain\s*=[^;]*/gi, "");
        if (scoped.trim() && isCleanHeaderValue(scoped)) out.push([name, scoped]);
      }
    } else if (lower === "content-security-policy") {
      const policy = withoutReports(value);
      if (policy && isCleanHeaderValue(policy)) out.push([name, policy]);
    } else if (isCleanHeaderValue(value)) {
      out.push([name, value]);
    }
  }
  return out;
}

/**
 * Ghostly's connection policy for a contact's app in a viewer: its requests and forms reach only its own origin, the
 * contact's service; its scripts, pictures, frames and the rest its own origin and public https sites (and inline,
 * data: and blob: content), never plain http, so not a service on this machine or the local network. The same value as
 * Desktop's `SERVICE_CSP` (apps/desktop/src/viewer.rs) and `OPENED_SERVICE_CSP` (`service open`,
 * packages/cli/src/services.ts).
 */
export const VIEWER_SERVICE_CSP = "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'";

/**
 * The policy while Hide my IP from contacts is on (`relayOnly`, WISP 100 § Relay only): `VIEWER_SERVICE_CSP` without
 * `https:`, so the app loads nothing but its own origin (and inline, data: and blob: content). A picture, script or
 * frame from a server the contact names would show that server this device's address. The same value as Desktop's
 * `SERVICE_CSP_RELAY_ONLY` and `OPENED_SERVICE_CSP_RELAY_ONLY`.
 */
export const VIEWER_SERVICE_CSP_RELAY_ONLY = "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'";

/** Ghostly's policy for a contact's app, by whether Hide my IP from contacts is on. */
export function viewerServicePolicy(relayOnly: boolean): string {
  return relayOnly ? VIEWER_SERVICE_CSP_RELAY_ONLY : VIEWER_SERVICE_CSP;
}

/**
 * The browser features a contact's app in the extension's viewer tab may not use. Its tab is a site of its own, so
 * what the person granted it (camera, microphone, location, a device) would be a site setting of the browser's, which
 * no Delete chat, Clear all data or Delete profile reaches; denied here, the browser never asks and ignores a grant
 * made before. The web app's view is a frame of another site, which gets none of them, and Desktop's window grants none
 * and is served the same value (`PERMISSIONS_POLICY` in `apps/desktop/src/viewer.rs`).
 */
export const VIEWER_PERMISSIONS_POLICY = [
  "camera", "microphone", "display-capture", "geolocation", "midi", "usb", "serial", "hid", "clipboard-read",
  "clipboard-write", "idle-detection", "local-fonts", "window-management", "storage-access", "publickey-credentials-create",
].map((feature) => `${feature}=()`).join(", ");

/** A contact's headers that would set the page's features: the viewer's own policy takes their place. */
const VIEWER_FEATURE_HEADERS = ["permissions-policy", "feature-policy"];

/**
 * `headers` with Ghostly's policy after the contact's own, all in one `content-security-policy` joined by commas: a
 * browser enforces every policy of the list, so the contact's can narrow Ghostly's but never widen it. The page's
 * features are Ghostly's alone (`VIEWER_PERMISSIONS_POLICY`): a contact's permissions policy could allow them, and one
 * the browser cannot read would void the whole header, Ghostly's part with it.
 */
export function withViewerPolicy(headers: HeaderList, relayOnly = false): HeaderList {
  const policies: string[] = [];
  const out: HeaderList = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (lower === "content-security-policy") policies.push(value);
    else if (!VIEWER_FEATURE_HEADERS.includes(lower)) out.push([name, value]);
  }
  out.push(["content-security-policy", [...policies, viewerServicePolicy(relayOnly)].join(", ")]);
  out.push(["permissions-policy", VIEWER_PERMISSIONS_POLICY]);
  return out;
}

/**
 * Whether `url` is on the target's origin, or on the same scheme and port under another loopback name: an app that
 * builds its redirects from its own base URL says `127.0.0.1` while the contact shared `localhost`. The location only
 * goes back as a path, and the next request still goes to the target, so it reaches nothing else.
 */
function onTargetOrigin(url: URL, target: LocalTarget): boolean {
  if (url.origin === target.origin) return true;
  const own = new URL(target.origin);
  return url.protocol === own.protocol && url.port === own.port && LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * Turns `http://localhost:3400/base/x` into `/x` so the client never learns or
 * follows the local address. Null when the location is not on the target origin
 * (or its port under another loopback name) and under its base path. A relative
 * one (`edit`, `?page=2`, `../x`) is read against `from`, the local URL of the
 * request it answers, as a browser reads it; without one, against the base path.
 */
export function relativizeLocation(location: string, target: LocalTarget, from?: string): string | null {
  let url: URL;
  try {
    url = new URL(location, from ?? `${target.origin}${target.basePath}/`);
  } catch {
    return null;
  }
  if (!onTargetOrigin(url, target) || url.username || url.password) return null;
  let path = url.pathname;
  if (target.basePath) {
    if (path !== target.basePath && !path.startsWith(`${target.basePath}/`)) return null;
    path = path.slice(target.basePath.length) || "/";
  }
  // `//host/x` would read as another origin on the client.
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  return `${path}${url.search}${url.hash}`;
}

function isRedirectBlocked(response: LocalResponse, target: LocalTarget, from: string): boolean {
  if (response.status < 300 || response.status > 399) return false;
  const location = response.headers.find(([name]) => name.toLowerCase() === "location");
  return location !== undefined && relativizeLocation(location[1], target, from) === null;
}

// ---------------------------------------------------------------------------
// Host
// ---------------------------------------------------------------------------

export interface HostedHttpService {
  id: string;
  target: LocalTarget;
  /**
   * Aborts once this peer may no longer reach the service (stopped, removed,
   * or the contact taken off its list): the requests still open are reset, not
   * answered.
   */
  revoked?: AbortSignal;
}

export interface LocalRequest {
  url: string;
  method: string;
  headers: HeaderList;
  body: Uint8Array | null;
  signal: AbortSignal;
}

export interface LocalResponse {
  status: number;
  headers: HeaderList;
  body: AsyncIterable<Uint8Array> | Iterable<Uint8Array> | null;
  /**
   * Final URL when the local stack followed redirects itself (a browser's
   * fetch: its manual mode hides where a redirect goes). Desktop never follows
   * and returns the 3xx as it is.
   */
  finalUrl?: string;
}

/** Performs the request against the local service. Browser: `fetch`. Desktop: the Rust side. */
export type LocalFetch = (request: LocalRequest) => Promise<LocalResponse>;

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const BODYLESS_METHODS = new Set(["GET", "HEAD"]);

interface HostStream {
  frame: HttpRequestFrame;
  service: HostedHttpService;
  url: string;
  /** Full slabs of `BODY_SLAB_BYTES` and the one being filled: a body costs its bytes, however small its chunks. */
  body: Uint8Array[];
  bodyBytes: number;
  /** Body bytes since the pace was last checked. */
  movedBytes: number;
  abort: AbortController;
  started: boolean;
  paceTimer?: ReturnType<typeof setTimeout>;
}

const BODY_SLAB_BYTES = 64 * 1024;

/** Copied into the last slab, not kept as its own array: a body in 1-byte chunks would weigh many times its size. */
function appendBody(stream: HostStream, payload: Uint8Array): void {
  for (let at = 0; at < payload.length; ) {
    const filled = stream.bodyBytes % BODY_SLAB_BYTES;
    if (filled === 0) stream.body.push(new Uint8Array(BODY_SLAB_BYTES));
    const n = Math.min(payload.length - at, BODY_SLAB_BYTES - filled);
    stream.body[stream.body.length - 1]!.set(payload.subarray(at, at + n), filled);
    at += n;
    stream.bodyBytes += n;
  }
}

function joinBody(stream: HostStream): Uint8Array {
  const body = new Uint8Array(stream.bodyBytes);
  stream.body.forEach((slab, i) => {
    const offset = i * BODY_SLAB_BYTES;
    body.set(slab.subarray(0, Math.min(BODY_SLAB_BYTES, body.length - offset)), offset);
  });
  return body;
}

export class HttpHost {
  private readonly streams = new Map<number, HostStream>();
  /**
   * Streams in the map plus those reset while their local fetch still runs. A
   * local stack may not honour the abort signal (Desktop's Rust fetch doesn't),
   * so a stream counts toward the limit until its fetch has settled.
   */
  private readonly live = new Set<HostStream>();
  /** Body bytes of the streams in `live`: a peer cannot make the host hold more than `maxHostBodyBytesPerPeer`. */
  private heldBodyBytes = 0;
  /** One listener per `revoked` signal of the open streams, not one per stream: a page opens dozens at once. */
  private readonly revokedListeners = new Map<AbortSignal, () => void>();

  constructor(
    private readonly channel: FrameChannel,
    private readonly getService: (id: string) => HostedHttpService | undefined,
    private readonly localFetch: LocalFetch,
  ) {}

  get activeRequests(): number {
    return this.live.size;
  }

  handleRequest(frame: HttpRequestFrame): void {
    if (this.streams.has(frame.id)) return;

    const method = frame.m.toUpperCase();
    const service = this.getService(frame.s);
    if (!service || service.revoked?.aborted) return this.fail(frame.id, 404, "unknown-service", "This peer does not share that service.");
    if (!ALLOWED_METHODS.has(method)) return this.fail(frame.id, 405, "method-not-allowed", "Method not allowed.");
    if (this.live.size >= LIMITS.maxConcurrentRequestsPerPeer) {
      return this.fail(frame.id, 503, "busy", "Too many concurrent requests.");
    }
    const url = resolveTargetUrl(service.target, frame.p);
    if (!url) return this.fail(frame.id, 400, "bad-path", "Invalid request path.");

    const stream: HostStream = {
      frame: { ...frame, m: method },
      service,
      url,
      body: [],
      bodyBytes: 0,
      movedBytes: 0,
      abort: new AbortController(),
      started: false,
    };
    this.streams.set(frame.id, stream);
    this.live.add(stream);
    if (service.revoked) this.watchRevoked(service.revoked);

    if (frame.b && !BODYLESS_METHODS.has(method)) this.watchPace(stream);
    else void this.run(stream);
  }

  handleChunk(chunk: ChunkFrame): void {
    const stream = this.streams.get(chunk.id);
    if (!stream || stream.started) return;

    const bytes = chunk.payload.length;
    if (stream.bodyBytes + bytes > LIMITS.maxRequestBodyBytes) {
      this.end(stream);
      return this.fail(chunk.id, 413, "request-too-large", "Request body too large.");
    }
    if (this.heldBodyBytes + bytes > LIMITS.maxHostBodyBytesPerPeer) {
      this.end(stream);
      return this.fail(chunk.id, 503, "busy", "Too many request bodies at once.");
    }
    appendBody(stream, chunk.payload);
    this.heldBodyBytes += bytes;
    stream.movedBytes += bytes;
    if (chunk.end) void this.run(stream);
  }

  handleReset(frame: ResetFrame): void {
    const stream = this.streams.get(frame.id);
    if (stream) this.end(stream);
  }

  closeAll(): void {
    for (const stream of [...this.streams.values()]) this.end(stream);
  }

  /** A body that brings less than `minRequestBodyBytesPerIdle` in a `bodyIdleTimeoutMs` is let go, even if it trickles. */
  private watchPace(stream: HostStream): void {
    stream.paceTimer = setTimeout(() => {
      if (stream.movedBytes >= LIMITS.minRequestBodyBytesPerIdle) {
        stream.movedBytes = 0;
        return this.watchPace(stream);
      }
      this.end(stream);
      this.fail(stream.frame.id, 408, "request-timeout", "Request body timed out.");
    }, LIMITS.bodyIdleTimeoutMs);
  }

  /** Ids are reused after a reset, so a stream is current only if it is the one in the map. */
  private isCurrent(stream: HostStream): boolean {
    return this.streams.get(stream.frame.id) === stream;
  }

  private end(stream: HostStream): void {
    clearTimeout(stream.paceTimer);
    stream.abort.abort();
    if (this.isCurrent(stream)) this.streams.delete(stream.frame.id);
    if (!stream.started) this.release(stream);
    const revoked = stream.service.revoked;
    const listener = revoked && this.revokedListeners.get(revoked);
    if (listener && ![...this.streams.values()].some((s) => s.service.revoked === revoked)) {
      revoked.removeEventListener("abort", listener);
      this.revokedListeners.delete(revoked);
    }
  }

  /** An answer still on its way would reach someone the app is no longer shared with: those streams are reset. */
  private watchRevoked(revoked: AbortSignal): void {
    if (this.revokedListeners.has(revoked)) return;
    const listener = () => {
      this.revokedListeners.delete(revoked);
      for (const stream of [...this.streams.values()]) {
        if (stream.service.revoked !== revoked) continue;
        this.end(stream);
        try {
          this.channel.send(encodeControl({ t: "rst", id: stream.frame.id, d: "s", e: "The app is no longer shared with you." }));
        } catch {
          // channel already closed
        }
      }
    };
    this.revokedListeners.set(revoked, listener);
    revoked.addEventListener("abort", listener, { once: true });
  }

  /** The stream no longer counts toward the limits: its body is dropped, or its local fetch has settled. */
  private release(stream: HostStream): void {
    this.live.delete(stream);
    this.heldBodyBytes -= stream.bodyBytes;
    stream.body = [];
    stream.bodyBytes = 0;
  }

  private fail(id: number, status: number, code: string, message: string): void {
    const body = utf8Encode(`${message}\n`);
    try {
      this.channel.send(
        encodeControl({
          t: "res",
          id,
          st: status,
          h: [
            ["content-type", "text/plain; charset=utf-8"],
            ["x-ghostly-error", code],
          ],
          b: true,
        }),
      );
      void sendBody(this.channel, CHUNK_KIND.responseBody, id, [body]).catch(() => {});
    } catch {
      // channel already closed
    }
  }

  private async run(stream: HostStream): Promise<void> {
    stream.started = true;
    clearTimeout(stream.paceTimer);
    const { frame, service } = stream;
    const timeout = setTimeout(() => stream.abort.abort(), LIMITS.requestTimeoutMs);
    let headersSent = false;
    // The slabs go once joined, so a body is held once while the local service reads it.
    const body = stream.bodyBytes > 0 ? joinBody(stream) : null;
    stream.body = [];

    try {
      const response = await this.localFetch({
        url: stream.url,
        method: frame.m,
        headers: sanitizeRequestHeaders(frame.h),
        body,
        signal: stream.abort.signal,
      });
      clearTimeout(timeout);
      if (!this.isCurrent(stream)) return;

      if (response.finalUrl && response.finalUrl !== stream.url) {
        // A browser followed a redirect. Hand it back to the client so its
        // address bar and relative URLs stay right, but never off the target.
        const location = relativizeLocation(response.finalUrl, service.target);
        this.end(stream);
        if (location === null) return this.fail(frame.id, 502, "redirect-blocked", "The service redirected outside of the shared target.");
        this.channel.send(
          encodeControl({ t: "res", id: frame.id, st: BODYLESS_METHODS.has(frame.m) ? 302 : 303, h: [["location", location]], b: false }),
        );
        return;
      }

      // Redirects reach the client as they are, with a relative Location, and
      // only when they stay on the target. Anything else is neither followed
      // nor disclosed.
      if (isRedirectBlocked(response, service.target, stream.url)) {
        this.end(stream);
        return this.fail(frame.id, 502, "redirect-blocked", "The service redirected outside of the shared target.");
      }

      const headers = sanitizeResponseHeaders(response.headers, service.target, stream.url);
      // The client drops a response past the link's header limits without a word: it would wait out the timeout.
      if (!isHeaderList(headers)) {
        this.end(stream);
        return this.fail(frame.id, 502, "headers-too-large", "The local service answered with more headers than the link carries.");
      }
      const hasBody = response.body !== null && frame.m !== "HEAD";
      const res: HttpResponseFrame = {
        t: "res",
        id: frame.id,
        st: response.status,
        h: headers,
        b: hasBody,
      };
      this.channel.send(encodeControl(res));
      headersSent = true;
      if (hasBody && response.body) {
        await sendBody(this.channel, CHUNK_KIND.responseBody, frame.id, response.body, () => !this.isCurrent(stream));
      }
      this.end(stream);
    } catch (error) {
      clearTimeout(timeout);
      if (!this.isCurrent(stream)) return;
      // Read before end(), which aborts the signal itself.
      const timedOut = stream.abort.signal.aborted;
      this.end(stream);
      if (headersSent) {
        try {
          this.channel.send(encodeControl({ t: "rst", id: frame.id, d: "s", e: "The local service dropped the response." }));
        } catch {
          // channel already closed
        }
      } else if (timedOut && (error as Error)?.name === "AbortError") {
        this.fail(frame.id, 504, "timeout", "The local service did not answer in time.");
      } else {
        this.fail(frame.id, 502, "unreachable", "The local service is not reachable.");
      }
    } finally {
      this.release(stream);
    }
  }
}

/** `LocalFetch` on top of the web `fetch` API, for any host that has one. */
export const webLocalFetch: LocalFetch = async (request) => {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    try {
      headers.append(name, value);
    } catch {
      // header rejected by the platform
    }
  }
  const response = await fetch(request.url, {
    method: request.method,
    headers,
    body: request.body as BodyInit | null,
    signal: request.signal,
    // Never the host user's own cookies or HTTP auth: a remote peer must not
    // inherit the session the host has with its local application.
    credentials: "omit",
    cache: "no-store",
    // Browsers hide where a manual redirect goes, so a same-app redirect
    // (`/docs` → `/docs/`, a login's 303) could only be refused. Followed
    // redirects are checked afterwards and never leave the target for the
    // client; the local request itself has happened by then (docs/SECURITY-REVIEW.md).
    redirect: "follow",
    referrerPolicy: "no-referrer",
  });

  const responseHeaders: HeaderList = [];
  response.headers.forEach((value, name) => responseHeaders.push([name, value]));

  return {
    status: response.status,
    headers: responseHeaders,
    body: response.body ? readStream(response.body) : null,
    finalUrl: response.redirected ? response.url : undefined,
  };
};

async function* readStream(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value && value.length > 0) yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface ClientRequest {
  method: string;
  path: string;
  headers?: HeaderList;
  body?: Uint8Array | null;
  signal?: AbortSignal;
  maxResponseBytes?: number;
  /**
   * The caller hands the body on as it comes and lets go of it on `signal` (a page's own fetch): a `text/event-stream`
   * answer is then kept open through quiet spells while it is read. One collected whole (`bytes()`) is not.
   */
  stream?: boolean;
}

export interface ClientResponse {
  status: number;
  headers: HeaderList;
  body: AsyncIterable<Uint8Array>;
  /** Collects the whole body, bounded by `maxResponseBytes`. */
  bytes(): Promise<Uint8Array>;
  /**
   * Settles with the error the body ends in (let go unread, reset, timed out, the link closed), read up to it or not:
   * a reader that waits on someone else before reading on learns of it. Never settles for a body that arrived whole.
   */
  failed?: Promise<Error>;
}

export class GhostlyHttpError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface ClientStream {
  resolve: (response: ClientResponse) => void;
  reject: (error: Error) => void;
  headersTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  unreadCheck?: ReturnType<typeof setTimeout>;
  paceTimer?: ReturnType<typeof setTimeout>;
  queue: BodyQueue | null;
  received: number;
  /** Bytes received since the last pace check (`watchPace`). */
  movedBytes: number;
  maxBytes: number;
  /** Asked for as a stream (`ClientRequest.stream`). */
  stream?: boolean;
  /** A `text/event-stream` answer to a `stream` request: its server may be quiet for minutes between events. */
  events?: boolean;
}

/** What a queued chunk counts toward the unread bounds: its payload, and at least what keeping it costs. */
const countedBytes = (chunk: Uint8Array) => Math.max(chunk.length, LIMITS.minUnreadChunkBytes);

class BodyQueue implements AsyncIterable<Uint8Array> {
  private chunks: Uint8Array[] = [];
  /** The next chunk to read: read by index, as `shift` on a long queue takes time in its length for each one. */
  private head = 0;
  private done = false;
  private error: Error | null = null;
  private wake: (() => void) | null = null;
  /** Its reader stopped reading before the end. */
  private left = false;
  /** Bytes received and not yet read. */
  held = 0;
  /** Bytes read so far, all told. */
  taken = 0;
  private fail!: (error: Error) => void;
  /** `ClientResponse.failed`. */
  readonly failed = new Promise<Error>((resolve) => (this.fail = resolve));

  /** `all`: what every queue of the same client holds, kept with this one's. */
  constructor(private readonly all: { held: number }) {}

  /**
   * The one way queued bytes leave unread (an error end, `drop`, a reader that left): they come off the client's total
   * as `held` goes to 0 with them, so a second end takes nothing more off.
   */
  private release(): void {
    this.chunks = [];
    this.head = 0;
    this.all.held -= this.held;
    this.held = 0;
  }

  push(chunk: Uint8Array): void {
    // Its reader left: nobody takes what still arrives, so it is neither kept nor counted.
    if (this.left) return;
    this.chunks.push(chunk);
    this.held += countedBytes(chunk);
    this.all.held += countedBytes(chunk);
    this.wake?.();
  }

  /**
   * Ends the body. One that ends in an error (let go, reset, timed out, the link closed) is read no further: what it
   * still holds goes at once, as with `drop`, and the reader gets the error.
   */
  finish(error?: Error): void {
    if (this.done) return;
    if (error) return this.drop(error);
    this.done = true;
    this.wake?.();
  }

  /** Lets go of what was not read yet, ended or not: the reader gets `error` in its place. */
  drop(error: Error): void {
    this.release();
    this.done = true;
    this.error = error;
    this.fail(error);
    this.wake?.();
  }

  /** A reader is waiting for the next chunk. */
  get awaited(): boolean {
    return this.wake !== null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    try {
      for (;;) {
        while (this.head < this.chunks.length) {
          const chunk = this.chunks[this.head++]!;
          // Read to its end, the queue starts over; a long one read slowly sheds what was read now and then.
          if (this.head === this.chunks.length) {
            this.chunks = [];
            this.head = 0;
          } else if (this.head >= 1024 && this.head * 2 >= this.chunks.length) {
            this.chunks = this.chunks.slice(this.head);
            this.head = 0;
          }
          this.held -= countedBytes(chunk);
          this.all.held -= countedBytes(chunk);
          this.taken += chunk.length;
          yield chunk;
        }
        if (this.error) throw this.error;
        if (this.done) return;
        await new Promise<void>((resolve) => (this.wake = resolve));
        this.wake = null;
      }
    } finally {
      // Left before the end (a `for await` broken out of, as the web opener does on "cancel"): what is queued goes, and
      // a later read gets an error rather than a body with a hole in it.
      if (!this.done || this.head < this.chunks.length) {
        this.left = true;
        this.release();
        this.error ??= new GhostlyHttpError("aborted", "Response body let go");
      }
    }
  }
}

export class HttpClient {
  private nextId = 1;
  private readonly streams = new Map<number, ClientStream>();
  private readonly waiting: (() => void)[] = [];
  private waitingBytes = 0;
  private inFlight = 0;
  private closed = false;
  /** Response-body bytes all this client's responses hold before their readers took them. */
  private readonly unread = { held: 0 };

  constructor(private readonly channel: FrameChannel) {}

  async request(serviceId: string, request: ClientRequest): Promise<ClientResponse> {
    if (this.closed) throw new GhostlyHttpError("closed", "Data link is closed");
    // The host drops a request past the link's header limits without a word: it would wait out the timeout.
    if (!isHeaderList(request.headers ?? [])) throw new GhostlyHttpError("headers-too-large", "Request headers too large");
    if (this.inFlight >= LIMITS.maxClientInFlight) {
      const bytes = request.body?.length ?? 0;
      if (this.waiting.length >= LIMITS.maxClientWaiting || this.waitingBytes + bytes > LIMITS.maxClientWaitingBodyBytes) {
        throw new GhostlyHttpError("busy", "Too many requests waiting");
      }
      this.waitingBytes += bytes;
      // Aborted while it waits: it leaves the queue at once, and lets go of its body.
      let leave = () => {};
      try {
        await new Promise<void>((resolve, reject) => {
          const wake = () => { request.signal?.removeEventListener("abort", leave); resolve(); };
          leave = () => {
            const at = this.waiting.indexOf(wake);
            if (at >= 0) this.waiting.splice(at, 1);
            reject(new GhostlyHttpError("aborted", "Request aborted"));
          };
          if (request.signal?.aborted) return leave();
          this.waiting.push(wake);
          request.signal?.addEventListener("abort", leave, { once: true });
        });
      } finally {
        this.waitingBytes -= bytes;
      }
      if (this.closed) throw new GhostlyHttpError("closed", "Data link is closed");
    }
    this.inFlight++;

    const id = this.nextId++;
    const body = request.body && request.body.length > 0 ? request.body : null;
    if (body && body.length > LIMITS.maxRequestBodyBytes) {
      this.release();
      throw new GhostlyHttpError("request-too-large", "Request body too large");
    }

    return new Promise<ClientResponse>((resolve, reject) => {
      const stream: ClientStream = {
        resolve,
        reject,
        queue: null,
        received: 0,
        movedBytes: 0,
        maxBytes: request.maxResponseBytes ?? LIMITS.maxResponseBodyBytes,
        stream: request.stream,
      };
      this.streams.set(id, stream);
      stream.headersTimer = setTimeout(
        () => this.abort(id, new GhostlyHttpError("timeout", "The peer did not answer in time")),
        LIMITS.requestTimeoutMs + 5_000,
      );
      request.signal?.addEventListener("abort", () => this.abort(id, new GhostlyHttpError("aborted", "Request aborted")));
      // Aborted before this point (while it waited for a slot, or before the call): the listener never fires.
      if (request.signal?.aborted) {
        this.abort(id, new GhostlyHttpError("aborted", "Request aborted"), false);
        return;
      }

      try {
        this.channel.send(
          encodeControl({
            t: "req",
            id,
            s: serviceId,
            m: request.method.toUpperCase(),
            p: request.path,
            h: request.headers ?? [],
            b: body !== null,
          }),
        );
        if (body) {
          sendBody(this.channel, CHUNK_KIND.requestBody, id, [body], () => !this.streams.has(id)).catch((error) =>
            this.abort(id, error as Error),
          );
        }
      } catch (error) {
        this.abort(id, error as Error, false);
      }
    });
  }

  handleResponse(frame: HttpResponseFrame): void {
    const stream = this.streams.get(frame.id);
    if (!stream || stream.queue) return;
    clearTimeout(stream.headersTimer);

    const queue = new BodyQueue(this.unread);
    stream.queue = queue;
    stream.events = stream.stream && frame.h.some(([name, value]) => name.toLowerCase() === "content-type" && /^\s*text\/event-stream\s*(;|$)/i.test(value));
    if (frame.b) this.armIdleTimer(frame.id, stream);
    else this.finish(frame.id);

    stream.resolve({
      status: frame.st,
      headers: frame.h,
      body: queue,
      bytes: async () => {
        if (this.streams.get(frame.id) === stream && !stream.paceTimer) this.watchPace(frame.id, stream);
        const parts: Uint8Array[] = [];
        for await (const part of queue) parts.push(part);
        return concatBytes(...parts);
      },
      failed: queue.failed,
    });
  }

  handleChunk(chunk: ChunkFrame): void {
    const stream = this.streams.get(chunk.id);
    if (!stream?.queue) return;

    stream.received += chunk.payload.length;
    stream.movedBytes += chunk.payload.length;
    if (stream.received > stream.maxBytes) {
      return this.abort(chunk.id, new GhostlyHttpError("response-too-large", "Response body too large"));
    }
    if (chunk.payload.length > 0) stream.queue.push(chunk.payload.slice());
    const clientOver = this.unread.held > LIMITS.maxClientUnreadResponseBytes;
    if (stream.queue.held > LIMITS.maxUnreadResponseBytes || clientOver) {
      // Many responses read slowly add up: past the client's bound, one over its own is let go without a turn, and one
      // under it (answers that arrive whole, each under the bound, and are never read) gets `unreadStallMs`.
      if (clientOver && stream.queue.held > LIMITS.maxUnreadResponseBytes) return this.dropUnread(chunk.id, stream.queue);
      this.checkUnread(chunk.id, stream, stream.queue);
    }
    if (chunk.end) this.finish(chunk.id);
    else this.armIdleTimer(chunk.id, stream);
  }

  /**
   * Nothing tells the peer to slow down, and its last chunk frees the slot: a reader that stalls (a contact's page that
   * never reads what it fetched) would have the whole body held here, one per request it leaves unread. Past the bound
   * (its own, or the client's for all its responses) the reader gets `unreadStallMs`, as a link that hands over many
   * chunks at once leaves it no turn: one that took something in it is looked at again, one that took nothing has the
   * response reset and what it held let go.
   */
  private checkUnread(id: number, stream: ClientStream, queue: BodyQueue): void {
    if (stream.unreadCheck) return;
    const taken = queue.taken;
    stream.unreadCheck = setTimeout(() => {
      stream.unreadCheck = undefined;
      if (queue.held <= LIMITS.maxUnreadResponseBytes && (queue.held === 0 || this.unread.held <= LIMITS.maxClientUnreadResponseBytes)) return;
      if (queue.taken > taken) return this.checkUnread(id, stream, queue);
      this.dropUnread(id, queue);
    }, LIMITS.unreadStallMs);
  }

  private dropUnread(id: number, queue: BodyQueue): void {
    const error = new GhostlyHttpError("unread", "Response body not read in time");
    queue.drop(error);
    this.abort(id, error);
  }

  handleReset(frame: ResetFrame): void {
    this.abort(frame.id, new GhostlyHttpError("reset", frame.e || "Request reset by peer"), false);
  }

  close(): void {
    this.closed = true;
    for (const id of [...this.streams.keys()]) {
      this.abort(id, new GhostlyHttpError("closed", "Data link closed"), false);
    }
    for (const wake of this.waiting.splice(0)) wake();
  }

  /**
   * A body quiet for `bodyIdleTimeoutMs` is let go, but an event stream asked for as a stream stays open while its reader
   * waits for the next event, as a browser keeps it, up to `eventStreamIdleTimeoutMs`: cut, its EventSource would
   * reconnect every quiet spell and lose what came in between. `quiet`: the spells it has been quiet already.
   */
  private armIdleTimer(id: number, stream: ClientStream, quiet = 0): void {
    clearTimeout(stream.idleTimer);
    stream.idleTimer = setTimeout(() => {
      const waited = (quiet + 1) * LIMITS.bodyIdleTimeoutMs;
      if (stream.events && stream.queue?.awaited && waited < LIMITS.eventStreamIdleTimeoutMs) {
        return this.armIdleTimer(id, stream, quiet + 1);
      }
      this.abort(id, new GhostlyHttpError("timeout", "Response body timed out"));
    }, LIMITS.bodyIdleTimeoutMs);
  }

  /**
   * A body read whole (`bytes()`) that brings less than `minResponseBodyBytesPerIdle` in a `bodyIdleTimeoutMs` is let
   * go, even if it trickles: its reader passed no signal (a viewer's answer), so nothing else would free the slot.
   */
  private watchPace(id: number, stream: ClientStream): void {
    stream.movedBytes = 0;
    stream.paceTimer = setTimeout(() => {
      if (stream.movedBytes >= LIMITS.minResponseBodyBytesPerIdle) return this.watchPace(id, stream);
      this.abort(id, new GhostlyHttpError("timeout", "Response body timed out"));
    }, LIMITS.bodyIdleTimeoutMs);
  }

  private finish(id: number): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    clearTimeout(stream.headersTimer);
    clearTimeout(stream.idleTimer);
    clearTimeout(stream.paceTimer);
    this.streams.delete(id);
    stream.queue?.finish();
    this.release();
  }

  private abort(id: number, error: Error, notifyPeer = true): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    clearTimeout(stream.headersTimer);
    clearTimeout(stream.idleTimer);
    clearTimeout(stream.paceTimer);
    this.streams.delete(id);
    if (stream.queue) stream.queue.finish(error);
    else stream.reject(error);
    if (notifyPeer) {
      try {
        this.channel.send(encodeControl({ t: "rst", id, d: "q", e: error.message }));
      } catch {
        // channel already closed
      }
    }
    this.release();
  }

  private release(): void {
    this.inFlight--;
    this.waiting.shift()?.();
  }
}
