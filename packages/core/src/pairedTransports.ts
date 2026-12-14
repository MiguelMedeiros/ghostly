import type { FrameChannel } from "./frames";
import { isHoldUrl } from "./storeForward";

export const TRANSPORTS = ["iroh/1", "hyperdht/1", "webrtc/1"] as const;
export type PairedTransport = typeof TRANSPORTS[number];
export type NativeTransport = Exclude<PairedTransport, "webrtc/1">;

/** Supplied only by the local adapter after its real cryptographic handshake.
 * Iroh uses a TLS exporter; HyperDHT uses its Noise handshake hash. */
export interface NativeBinding {
  transport: NativeTransport;
  context: string;
  identities: [string, string];
}
export interface BoundChannel { channel: FrameChannel; binding: NativeBinding }
export interface NativeEndpoint {
  transport: NativeTransport;
  descriptor: unknown;
  connect(descriptor: unknown): Promise<BoundChannel>;
  close(): Promise<void>;
  onConnection: ((connection: BoundChannel) => void) | null;
  onDescriptor: (() => void) | null;
  onUnavailable?: (() => void) | null;
  /** The endpoint is connected to its relay again after it lost it (the native Iroh's home relay; nothing else says it). */
  onRelayBack?: (() => void) | null;
}
export type TransportDescriptors = Partial<Record<NativeTransport, unknown>>;

/**
 * One spelling per Iroh relay. Iroh compares relay URLs as text, and its own relays are named with the trailing dot
 * of a fully qualified name (`https://use1-1.relay.n0.iroh.link./`): the same server written without the dot is
 * another relay to it, and an endpoint dialling a contact there opens a second connection to the server it is already
 * homed on, which the server answers by setting the first one aside.
 *
 * So every relay URL is put in one spelling before it goes into an Iroh endpoint (the relays it homes on, a contact's
 * descriptor before a dial), and which one depends on the endpoint:
 * - `"dotted"`, n0's relays with their trailing dot: what native Iroh homes on by default (the Desktop), and the form
 *   to compare two relays in. Any other relay keeps its plain name here too: a relay behind a proxy (a Cloudflare
 *   tunnel) is found by its Host header, and the proxy answers the dotted name with 404.
 * - `"plain"`, the name without it: the only one every browser opens. WebKit (Safari, the iPhone app) refuses a
 *   host name that ends in a dot, for `fetch` and for a WebSocket alike, so nothing a browser's Iroh is given has one.
 *
 * An IP address and a single-label name (a search domain may complete it) stay as written; `localhost.` loses its dot
 * in both, the form the relay settings accept. What does not parse comes back untouched, for the caller's own check.
 */
export type IrohRelaySpelling = "dotted" | "plain";
/**
 * The most Iroh relays an endpoint homes on: the browser's wasm refuses more (`native/transports/iroh-web`), as does the
 * Desktop. Settings takes that many, so the device record's copy and an enrollment's grant hold that many too.
 */
export const MAX_IROH_RELAYS = 5;
export function irohRelayUrl(value: string, spelling: IrohRelaySpelling = "dotted"): string {
  let url: URL;
  try { url = new URL(value); } catch { return value; }
  const host = url.hostname, name = host.replace(/\.$/, "");
  if (!name.includes(".") && name !== "localhost") return value;
  if (name.startsWith("[") || /^\d+(\.\d+){3}$/.test(name)) return value;
  const wanted = spelling === "dotted" && /(^|\.)iroh\.link$/.test(name) ? `${name}.` : name;
  if (wanted === host) return value;
  url.hostname = wanted;
  return url.href;
}

/** An Iroh descriptor with its relay in one spelling (`irohRelayUrl`); anything else as it is. */
export function irohDescriptor<T>(descriptor: T, spelling: IrohRelaySpelling = "dotted"): T {
  const relay = (descriptor as { relay?: unknown } | null | undefined)?.relay;
  if (typeof relay !== "string") return descriptor;
  const canonical = irohRelayUrl(relay, spelling);
  return canonical === relay ? descriptor : { ...descriptor, relay: canonical };
}

/**
 * A relay server's URL, short: https, or wss for a browser's relay; plain http or ws only on this machine's loopback,
 * as a test relay is (the same rule as the relay settings).
 */
export const RELAY_URL = /^((https|wss):\/\/[^\s]{1,120}|(http|ws):\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?(\/[^\s]{0,100})?)$/;
/**
 * A relay URL with more than its server's address in it: a login, a query or a fragment, which no relay setting takes
 * (irohWeb.ts `irohRelayProblem`, hyperdhtRelay.ts `hyperdhtRelayProblem`). An older app named its HyperDHT relay as
 * set, with them; such a descriptor is not dialed or kept, and the rest of what the contact told still is.
 */
export const RELAY_WITH_SECRETS = /^[a-z]+:\/\/[^/?#]*@|[?#]/i;
/** A relay URL a descriptor may name: `RELAY_URL`, with nothing but the server's address in it. */
export const relayUrl = (value: unknown): value is string => typeof value === "string" && RELAY_URL.test(value) && !RELAY_WITH_SECRETS.test(value);
/** `RELAY_URL` at any length. */
const RELAY_URL_ANY_LENGTH = /^((https|wss):\/\/[^\s]+|(http|ws):\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?(\/[^\s]*)?)$/;
/**
 * A relay URL `relayUrl` refuses for its length alone (past 120 characters, a loopback path past 100): a relay setting
 * asks for a shorter one, where "not a relay address" sent the person looking for a typo in it.
 */
export const relayUrlTooLong = (value: string): boolean => !relayUrl(value) && !RELAY_WITH_SECRETS.test(value) && RELAY_URL_ANY_LENGTH.test(value);
/**
 * Whether an Iroh endpoint may dial a contact through the relay its descriptor names (none: a direct address alone).
 * The contact chose that relay and this device opens it on its own, again on each redial, so it is held to what a held
 * item's address is (`isHoldUrl`): https at a public name or a public address, never this machine or its network.
 * One of the endpoint's own relays (`own`: the person's settings, a private network's or a test's) is dialled as well,
 * in either spelling: this device opens it anyway.
 */
export function dialableIrohRelay(relay: unknown, own: readonly string[]): boolean {
  if (relay === null || relay === undefined) return true;
  if (!relayUrl(relay)) return false;
  const same = (a: string, b: string) => { try { return new URL(irohRelayUrl(a, "plain")).href === new URL(irohRelayUrl(b, "plain")).href; } catch { return false; } };
  return own.some(mine => same(mine, relay)) || isHoldUrl(relay);
}
const HEX_KEY = /^[0-9a-f]{64}$/;
/** An Iroh direct address as the adapters parse it: an IPv4 or bracketed IPv6 address and its port. */
const SOCKET_ADDRESS = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9A-Fa-f:.]{2,45}(%[A-Za-z0-9._-]{1,16})?\]):\d{1,5}$/;
const MAX_ADDRESSES = 8;

/**
 * A contact's native descriptors as it tells them on a session (`paired-policy`, `paired-adapters`) or as this app
 * kept them: only what the adapters dial, each field in the shape its adapter makes. The keys are 64 hex characters,
 * a relay passes `relayUrl` (the rule its capability record is read by), an Iroh descriptor lists at most eight
 * socket addresses. A descriptor that is anything else is left out, as one the contact never told; a field this app
 * does not know is not kept.
 */
export function checkedDescriptors(value: unknown): TransportDescriptors {
  const out: TransportDescriptors = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  const raw = value as Record<string, unknown>;
  const relayed = (v: unknown) => v === undefined || typeof v === "boolean";
  const iroh = raw["iroh/1"] as { id?: unknown; relay?: unknown; addresses?: unknown; relayed?: unknown } | null | undefined;
  if (iroh && typeof iroh === "object" && typeof iroh.id === "string" && HEX_KEY.test(iroh.id) &&
    (iroh.relay === undefined || iroh.relay === null || relayUrl(iroh.relay)) && relayed(iroh.relayed) &&
    Array.isArray(iroh.addresses) && iroh.addresses.length <= MAX_ADDRESSES &&
    iroh.addresses.every(a => typeof a === "string" && SOCKET_ADDRESS.test(a)))
    out["iroh/1"] = { id: iroh.id, relay: (iroh.relay as string | null | undefined) ?? null, addresses: [...iroh.addresses] as string[],
      ...(iroh.relayed !== undefined ? { relayed: iroh.relayed } : {}) };
  const hyper = raw["hyperdht/1"] as { publicKey?: unknown; relay?: unknown; relayed?: unknown } | null | undefined;
  if (hyper && typeof hyper === "object" && typeof hyper.publicKey === "string" && HEX_KEY.test(hyper.publicKey) &&
    (hyper.relay === undefined || relayUrl(hyper.relay)) && relayed(hyper.relayed))
    out["hyperdht/1"] = { publicKey: hyper.publicKey, ...(hyper.relay !== undefined ? { relay: hyper.relay } : {}),
      ...(hyper.relayed !== undefined ? { relayed: hyper.relayed } : {}) };
  return out;
}

/**
 * Relay only (WISP 100, "Relayed"): the transport reaches this contact only through a relay server, never
 * directly. A descriptor says so with `relayed: true`, and an Iroh descriptor with no direct address is relayed
 * too (a browser's, WISP 102). Either side being relay only makes the whole path relayed. Both sides hold both
 * descriptors after the exchange, so they agree, and the rank stays symmetric.
 */
export function relayedTransports(local: TransportDescriptors, remote: TransportDescriptors): NativeTransport[] {
  const relayOnly = (transport: NativeTransport, descriptor: unknown): boolean => {
    if (!descriptor || typeof descriptor !== "object") return false;
    const d = descriptor as { relayed?: unknown; addresses?: unknown };
    return d.relayed === true || (transport === "iroh/1" && Array.isArray(d.addresses) && d.addresses.length === 0);
  };
  return (["iroh/1", "hyperdht/1"] as const).filter(t => relayOnly(t, local[t]) || relayOnly(t, remote[t]));
}

/** Symmetric rank sum; the fixed order breaks ties deterministically. Neither
 * a remote list nor a preference can add an unavailable local adapter. A
 * relayed transport ranks after every direct one: it is where a failed direct
 * path goes, never ahead of one that works. Iroh through its relay is the
 * exception (WISP 100, revision 2026-11-08): it comes back almost at once after
 * the app was away, and a browser's Iroh is never anything else. */
export function rankTransports(local: readonly string[], remote: readonly string[], relayed: readonly string[] = []): PairedTransport[] {
  const penalty = (t: PairedTransport) => t !== "iroh/1" && relayed.includes(t) ? 1 : 0;
  return TRANSPORTS.filter(t => local.includes(t) && remote.includes(t))
    .sort((a, b) => penalty(a) - penalty(b)
      || (local.indexOf(a) + remote.indexOf(a)) - (local.indexOf(b) + remote.indexOf(b))
      || TRANSPORTS.indexOf(a) - TRANSPORTS.indexOf(b));
}

/**
 * What a chat prefers when nobody chose (Automatic): Iroh where the app has it, then WebRTC, then HyperDHT (WISP 100,
 * revision 2026-11-08). Every app puts Iroh first, so the rank sum of two apps that both run it puts it first on both
 * sides. With nothing at all, WebRTC, which the offer then leaves out.
 * With Fallback off the chat may use only that one transport, and nothing moves it off a relayed Iroh then: WebRTC
 * where the app has it, else the first transport it has (a Linux Desktop: WebKitGTK has no WebRTC), as before.
 */
export const AUTOMATIC_ORDER: readonly PairedTransport[] = ["iroh/1", "webrtc/1", "hyperdht/1"];
export function automaticTransport(available: readonly PairedTransport[], fallback = true): PairedTransport {
  if (!fallback) return available.includes("webrtc/1") ? "webrtc/1" : TRANSPORTS.find(t => available.includes(t)) ?? "webrtc/1";
  return AUTOMATIC_ORDER.find(t => available.includes(t)) ?? "webrtc/1";
}

export function transportOrder(available: readonly PairedTransport[], preferred: PairedTransport,
  fallback: boolean): PairedTransport[] {
  const rest = TRANSPORTS.filter(t => available.includes(t) && t !== preferred);
  return [...(available.includes(preferred) ? [preferred] : []), ...(fallback ? rest : [])];
}
