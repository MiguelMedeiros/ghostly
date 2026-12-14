import { engineError } from "./engineErrors";
import { bech32 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBolt11, type Bolt11Invoice } from "./bolt11";
import { linkEnd, linkTail } from "./linkPreview";
import { underLocalSuffix } from "./localNames";
import { stripHidden } from "./text";

/**
 * Paying a Lightning address or an LNURL: the payer's side of
 * [LUD-16](https://github.com/lnurl/luds/blob/luds/16.md) (`name@domain`),
 * [LUD-06](https://github.com/lnurl/luds/blob/luds/06.md) (`payRequest`),
 * [LUD-01](https://github.com/lnurl/luds/blob/luds/01.md) (`lnurl1…` bech32),
 * [LUD-17](https://github.com/lnurl/luds/blob/luds/17.md) (`lnurlp://`),
 * [LUD-12](https://github.com/lnurl/luds/blob/luds/12.md) (a comment) and
 * [LUD-09](https://github.com/lnurl/luds/blob/luds/09.md) (a success message).
 *
 * Resolving reveals the request to the service's domain (it is an HTTPS fetch), so the domain is part of
 * what a person is shown before anything is fetched. Everything the service answers is checked: the
 * amounts it allows, the invoice it returns (its amount, and that it commits to the metadata the person
 * saw), and how much of it is read at all. Paying then goes through the active Lightning source like any
 * other invoice. Receiving on a Lightning address needs a server the person runs; it is not here.
 */

export interface LightningDestination {
  kind: "address" | "lnurl";
  /** What was pasted, normalised: a lower-cased `name@domain`, or the `lnurl…` / `lnurlp://…` text. */
  text: string;
  /** Where the pay request is fetched from. */
  url: string;
  /** The host that learns about the request. */
  domain: string;
  /** LUD-16: the part before the `@`. */
  name?: string;
}

export interface LnurlSuccessAction {
  tag: "message" | "url";
  message?: string;
  description?: string;
  url?: string;
}

/** A service's `payRequest`, checked. Amounts in `minSendable`/`maxSendable` are millisats, `minSat`/`maxSat` whole sats. */
export interface LnurlPayParams {
  destination: LightningDestination;
  callback: string;
  /** The host the invoice is asked from, when it is not the one that answered. */
  callbackDomain: string;
  minSendable: number;
  maxSendable: number;
  minSat: number;
  maxSat: number;
  /** The metadata string as the service sent it: what the invoice must commit to. */
  metadata: string;
  /** sha256 of `metadata`, hex: the invoice's `h` tag when it has one. */
  descriptionHash: string;
  /** The `text/plain` entry: what the payment is for, as the service says. */
  description: string;
  /** The `text/identifier` or `text/email` entry, when the service names an address. */
  identifier?: string;
  /** LUD-12: how long a comment may be; 0 when none is taken. */
  commentAllowed: number;
}

export interface LnurlFetchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

export const LNURL_LIMITS = { timeoutMs: 15_000, maxBytes: 64 * 1024, maxRedirects: 5, maxUrlLength: 2048, maxMetadataLength: 8 * 1024, maxComment: 2000 } as const;

const ADDRESS = /^([a-z0-9._+-]{1,64})@([a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?)$/i;
const LNURL_BECH32 = /^lnurl1[02-9ac-hj-np-z]{6,}$/i;
/** A Lightning address or LNURL inside free text: `lightning:` and `⚡` prefixes are tolerated. */
export const LIGHTNING_DESTINATION_PATTERN = /(?:lightning:|lnurlp:\/\/|lnurl1|[a-z0-9._+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+)/i;

const REDIRECTS = [301, 302, 303, 307, 308];

/**
 * A host that is not on the public internet, as far as its name tells: this machine, a single label, a name under a
 * local suffix (`localNames.ts`), private and reserved IP addresses. (What a public name resolves to is checked where
 * the client resolves names itself, as Ghostly Desktop and the CLI do, for every request.)
 */
export function isLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  let end = lower.length;
  while (end > 0 && lower.charCodeAt(end - 1) === 46) end--;
  const host = lower.slice(0, end).replace(/^\[|\]$/g, "");
  if (!host.includes(".") && !host.includes(":")) return true;
  if (underLocalSuffix(host)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0);
  }
  // Any IPv6 literal but a global unicast one (2000::/3: a first group of four digits, as `2::` is `0002::`), none
  // that embeds an IPv4 address (dotted, 6to4 2002::/16, Teredo 2001::/32: `new URL()` writes them all in hex), and
  // no documentation one (2001:db8::/32). Kept the same as apps/ui/src/lib/localHost.ts.
  if (host.includes(":")) {
    return !/^[23][0-9a-f]{3}:/.test(host) || host.includes(".") || host.startsWith("2002:") || /^2001:(0{0,4}|0{0,3}db8):/.test(host);
  }
  return false;
}

const isLoopback = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);

/** HTTPS, or plain HTTP only for a hidden service or a test server on this machine; never credentials. */
function acceptUrl(text: string): URL {
  if (text.length > LNURL_LIMITS.maxUrlLength) throw new Error("That LNURL is too long");
  let url: URL;
  try { url = new URL(text); } catch { throw new Error("That LNURL does not point to a valid address"); }
  const plainAllowed = url.hostname.endsWith(".onion") || isLoopback(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && plainAllowed)) throw new Error("Lightning addresses and LNURLs must use HTTPS");
  if (url.username || url.password) throw new Error("That LNURL carries credentials, which is not allowed");
  return url;
}

/**
 * Text without what a link leaves out at its end (`linkTail`): a direction mark a right-to-left sentence puts after it,
 * another character that draws as nothing, an emoji. Taken off one by one: linear however many there are.
 */
function withoutTail(text: string): string {
  let end = text.length;
  for (let tail = linkTail(text, end); tail; tail = linkTail(text, end)) end -= tail;
  return text.slice(0, end);
}

/** Reads what was pasted as a Lightning address or an LNURL; null when it is neither. Throws when it is one, but a bad one. */
export function parseLightningDestination(input: string): LightningDestination | null {
  const text = withoutTail(input.trim()).replace(/^(lightning:|⚡\s*)/i, "").trim();
  if (!text) return null;
  if (LNURL_BECH32.test(text)) {
    let decoded: { prefix: string; words: number[] };
    try { decoded = bech32.decode(text.toLowerCase() as `${string}1${string}`, LNURL_LIMITS.maxUrlLength); }
    catch { throw new Error("That LNURL is not valid"); }
    const url = acceptUrl(new TextDecoder().decode(bech32.fromWords(decoded.words)));
    return { kind: "lnurl", text: text.toLowerCase(), url: url.href, domain: url.host };
  }
  if (/^lnurlp:\/\//i.test(text)) {
    const bare = text.slice("lnurlp://".length);
    const host = bare.split(/[/?#]/)[0].toLowerCase();
    const scheme = host.endsWith(".onion") || isLoopback(host.replace(/:\d+$/, "")) ? "http" : "https";
    const url = acceptUrl(`${scheme}://${bare}`);
    return { kind: "lnurl", text: `lnurlp://${bare}`, url: url.href, domain: url.host };
  }
  const address = ADDRESS.exec(text);
  if (!address) return null;
  const name = address[1].toLowerCase(), domain = address[2].toLowerCase();
  const hostname = domain.replace(/:\d+$/, "");
  if (!hostname.includes(".") && !isLoopback(hostname)) return null;
  const scheme = hostname.endsWith(".onion") || isLoopback(hostname) ? "http" : "https";
  const url = acceptUrl(`${scheme}://${domain}/.well-known/lnurlp/${name}`);
  return { kind: "address", text: `${name}@${domain}`, url: url.href, domain: url.host, name };
}

/** The first Lightning address or LNURL in a message, with whatever else the message says. */
export function findLightningDestination(text: string): { destination: LightningDestination; rest: string } | null {
  const match = LIGHTNING_DESTINATION_PATTERN.exec(text);
  if (!match) return null;
  // Take the whole token the match starts in: an lnurl runs to the next space, an address stops at its domain.
  const start = match.index, end = text.slice(start).search(/\s|$/);
  // It ends where a link would (`linkEnd`, in linear time): at the first Chinese, Japanese or Arabic stop ("。", "،"),
  // and before the sentence's closing punctuation, a bracket it did not open, an emoji or a direction mark.
  const token = linkEnd(text.slice(start, start + end));
  let destination: LightningDestination | null;
  try { destination = parseLightningDestination(token); } catch { return null; }
  if (!destination) return null;
  return { destination, rest: (text.slice(0, start) + text.slice(start + token.length)).trim() };
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** A server's own words on one line, bounded, with no character that hides text or reorders what follows it. */
const reason = (value: unknown) => (typeof value === "string" ? stripHidden(value.replace(/\s+/g, " ")).slice(0, 200) : "");
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (text.length > maxBytes) throw new Error("The server's answer is too large");
    return text;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); throw new Error("The server's answer is too large"); }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(all);
}

/** One GET to an LNURL service (and to each checked redirect of it): bounded in time and size, no credentials, no referrer, and the answer must be JSON. */
export async function fetchLnurlJson(url: string, options: LnurlFetchOptions = {}): Promise<unknown> {
  const target = acceptUrl(url);
  // The rule a redirect has: this machine or the local network is never asked, but for a test server on this machine.
  if (!isLoopback(target.hostname) && isLocalHost(target.hostname)) throw new Error(`${target.host} is a local address`);
  const doFetch = options.fetch ?? globalThis.fetch;
  if (!doFetch) throw new Error("No way to reach the network here");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("The server took too long to answer")), options.timeoutMs ?? LNURL_LIMITS.timeoutMs);
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    let response: Response;
    // Redirects are followed here, one by one: each is checked before anything is sent to it.
    for (let at = target, hops = 0; ; hops++) {
      try {
        response = await doFetch(at.href, { signal: controller.signal, headers: { accept: "application/json" }, credentials: "omit", referrerPolicy: "no-referrer", redirect: "manual" });
      } catch {
        if (controller.signal.aborted) throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error("The request was cancelled");
        throw engineError("lnurlUnreachable", { host: target.host });
      }
      // A fetcher that followed one after all: where it landed is still checked.
      if (response.url) acceptUrl(response.url);
      // A browser's `fetch` does not say where a redirect leads (an opaque answer: no status, no `Location`), so a page
      // cannot check it: refused here. A host that can read each hop passes its own `fetch` (Ghostly Desktop, from Rust).
      if (response.type === "opaqueredirect") throw new Error(`${target.host} redirects to another address, which cannot be checked here`);
      const location = REDIRECTS.includes(response.status) ? response.headers.get("location") : null;
      if (!location) break;
      await response.body?.cancel().catch(() => {});
      if (hops >= LNURL_LIMITS.maxRedirects) throw new Error(`${target.host} redirects too many times`);
      let next: URL;
      try { next = new URL(location, at); } catch { throw new Error(`${target.host} redirects to an invalid address`); }
      next = acceptUrl(next.href);
      // Another host only over HTTPS and at a public address: never plain HTTP (a hidden service, this machine), this
      // machine or the local network as a way in from the host that was asked.
      if (next.host !== at.host) {
        if (next.protocol !== "https:") throw new Error("Lightning addresses and LNURLs must use HTTPS");
        if (isLocalHost(next.hostname)) throw new Error(`${target.host} redirects to a local address`);
      }
      at = next;
    }
    const text = await readBounded(response, options.maxBytes ?? LNURL_LIMITS.maxBytes);
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error(`${target.host} did not answer with JSON${response.ok ? "" : ` (HTTP ${response.status})`}`); }
    if (isRecord(body) && body.status === "ERROR") throw new Error(`${target.host} refused: ${reason(body.reason) || "no reason given"}`);
    if (!response.ok) throw new Error(`${target.host} answered HTTP ${response.status}`);
    return body;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** Checks a service's `payRequest` answer (LUD-06), and reads what a person needs to see of it. */
export function parsePayParams(body: unknown, destination: LightningDestination): LnurlPayParams {
  if (!isRecord(body)) throw new Error(`${destination.domain} did not answer with a pay request`);
  if (body.tag !== "payRequest") throw new Error(`${destination.domain} answered with something other than a pay request${typeof body.tag === "string" ? ` (${reason(body.tag)})` : ""}`);
  if (typeof body.callback !== "string") throw new Error("The pay request has no callback");
  const callback = acceptUrl(body.callback);
  // The same rule as a redirect: another host only over HTTPS and at a public address.
  if (callback.host !== new URL(destination.url).host) {
    if (callback.protocol !== "https:") throw new Error("Lightning addresses and LNURLs must use HTTPS");
    if (isLocalHost(callback.hostname)) throw new Error(`${destination.domain} asks for the invoice at a local address`);
  }
  const { minSendable, maxSendable, metadata, commentAllowed } = body;
  if (!Number.isSafeInteger(minSendable) || !Number.isSafeInteger(maxSendable) || (minSendable as number) <= 0 || (maxSendable as number) < (minSendable as number)) throw new Error("The pay request has invalid amount limits");
  const minSat = Math.ceil((minSendable as number) / 1000), maxSat = Math.floor((maxSendable as number) / 1000);
  if (minSat > maxSat) throw new Error("The pay request only takes fractions of a sat, which cannot be paid here");
  if (typeof metadata !== "string" || metadata.length > LNURL_LIMITS.maxMetadataLength) throw new Error("The pay request has no usable metadata");
  let entries: unknown;
  try { entries = JSON.parse(metadata); } catch { throw new Error("The pay request's metadata is not JSON"); }
  if (!Array.isArray(entries) || !entries.every((e) => Array.isArray(e) && typeof e[0] === "string")) throw new Error("The pay request's metadata is malformed");
  const entry = (type: string) => (entries as unknown[][]).find((e) => e[0] === type)?.[1];
  const description = entry("text/plain");
  if (typeof description !== "string") throw new Error("The pay request says nothing about what it is for (no text/plain metadata)");
  const identifier = [entry("text/identifier"), entry("text/email")].find((v): v is string => typeof v === "string")?.toLowerCase();
  if (destination.kind === "address" && identifier && identifier !== destination.text) throw new Error(`${destination.domain} answered for ${identifier}, not ${destination.text}`);
  const comment = Number.isSafeInteger(commentAllowed) && (commentAllowed as number) > 0 ? Math.min(commentAllowed as number, LNURL_LIMITS.maxComment) : 0;
  return {
    destination, callback: callback.href, callbackDomain: callback.host,
    minSendable: minSendable as number, maxSendable: maxSendable as number, minSat, maxSat,
    metadata, descriptionHash: hex(sha256(new TextEncoder().encode(metadata))), description: stripHidden(description.replace(/\s+/g, " ")).slice(0, 280), identifier, commentAllowed: comment,
  };
}

/** Where to ask for the invoice of `amountSat` (and a comment, LUD-12). Throws when the amount or comment is not allowed. */
export function invoiceCallbackUrl(params: LnurlPayParams, amountSat: number, comment?: string): string {
  if (!Number.isSafeInteger(amountSat) || amountSat <= 0) throw new Error("Enter a whole number of sats");
  if (amountSat < params.minSat || amountSat > params.maxSat) throw params.minSat === params.maxSat ? engineError("lnurlExactly", { domain: params.destination.domain, amount: params.minSat.toLocaleString() }) : engineError("lnurlRange", { domain: params.destination.domain, min: params.minSat.toLocaleString(), max: params.maxSat.toLocaleString() });
  const url = new URL(params.callback);
  url.searchParams.set("amount", String(amountSat * 1000));
  const text = comment?.trim();
  if (text) {
    if (!params.commentAllowed) throw new Error(`${params.destination.domain} does not take a comment`);
    if (text.length > params.commentAllowed) throw new Error(`The comment can be at most ${params.commentAllowed} characters`);
    url.searchParams.set("comment", text);
  }
  return url.href;
}

/**
 * A success action's link: HTTPS, bounded, no user part ("https://www.paypal.com@evil.example" opens evil.example),
 * and on the callback's own host (LUD-09), so a service cannot hand out a link to somewhere else.
 */
function successUrl(text: string, host: string): boolean {
  if (!/^https:\/\//i.test(text) || text.length > LNURL_LIMITS.maxUrlLength) return false;
  try { const url = new URL(text); return !url.username && !url.password && url.host === host; } catch { return false; }
}

/**
 * Checks the invoice a service answered with (LUD-06): the amount asked, a payment hash, not expired, and
 * a commitment to the metadata the person was shown: the `h` tag is its sha256, or the invoice carries the
 * metadata itself as its description (the same commitment, unhashed).
 */
export function parseInvoiceCallback(body: unknown, params: LnurlPayParams, amountSat: number): { invoice: Bolt11Invoice; successAction?: LnurlSuccessAction } {
  if (!isRecord(body) || typeof body.pr !== "string") throw new Error(`${params.callbackDomain} did not answer with an invoice`);
  const invoice = decodeBolt11(body.pr);
  if (!invoice) throw new Error(`${params.callbackDomain} answered with an invoice that does not decode`);
  // Its amounts in en-US, whatever the language of the process (a browser's worker): the app matches this English (errorText.ts).
  if (invoice.amountMsat !== BigInt(amountSat) * 1000n) throw new Error(`The invoice asks for ${invoice.amountSat === null ? "any amount" : `${invoice.amountSat.toLocaleString("en-US")} sats`}, not the ${amountSat.toLocaleString("en-US")} sats you chose`);
  if (!invoice.paymentHash) throw new Error("The invoice has no payment hash");
  if (invoice.descriptionHash !== params.descriptionHash && invoice.description !== params.metadata) throw new Error("The invoice does not commit to what the service said the payment is for");
  if (invoice.expiresAt * 1000 < Date.now()) throw new Error("The invoice the service answered with has already expired");
  let successAction: LnurlSuccessAction | undefined;
  const action = body.successAction;
  if (isRecord(action)) {
    if (action.tag === "message" && typeof action.message === "string") successAction = { tag: "message", message: reason(action.message) };
    else if (action.tag === "url" && typeof action.url === "string" && successUrl(action.url, params.callbackDomain)) successAction = { tag: "url", description: reason(action.description), url: action.url };
  }
  return { invoice, successAction };
}

/** Fetches and checks what a Lightning address or LNURL asks for. The service's domain learns of it. */
export async function resolveLightningDestination(text: string, options: LnurlFetchOptions = {}): Promise<LnurlPayParams> {
  const destination = parseLightningDestination(text);
  if (!destination) throw new Error("That is not a Lightning address or an LNURL");
  return parsePayParams(await fetchLnurlJson(destination.url, options), destination);
}

/** Asks the service for an invoice of `amountSat`, and checks it before it is handed to any wallet. */
export async function requestLnurlInvoice(params: LnurlPayParams, amountSat: number, comment: string | undefined, options: LnurlFetchOptions = {}): Promise<{ invoice: Bolt11Invoice; successAction?: LnurlSuccessAction }> {
  return parseInvoiceCallback(await fetchLnurlJson(invoiceCallbackUrl(params, amountSat, comment), options), params, amountSat);
}
