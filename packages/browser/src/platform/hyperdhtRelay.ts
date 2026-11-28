import { ed25519 } from "@noble/curves/ed25519.js";
import { fromBase64Url, type BoundChannel, type FrameChannel, type NativeEndpoint } from "@ghostly/core";
import { hyperdhtRelayProblem, hyperdhtRelayUrl, savedHyperdhtRelayProblem } from "../shared/hyperdhtRelay";

export { hyperdhtRelayProblem as relayUrlProblem };

/**
 * HyperDHT (WISP 103) for a browser, through a dht-relay: a server that runs the UDP half of HyperDHT and
 * talks to the browser over one WebSocket. It runs non-custodial: the browser keeps its keys, runs the
 * Noise handshake and the encrypted stream itself, and the relay moves handshake messages and ciphertext.
 * The binding (the handshake hash and both keys) is computed here, at the endpoint, as the Desktop does.
 *
 * What the relay sees: this browser's address, the HyperDHT keys it listens on and dials, and when and how
 * much it sends. Not the frames, not the keys' secrets, not the handshake hash.
 *
 * The wire is the Desktop's (native/transports/hyperdht/endpoint.mjs): the same preface, u32 length-prefixed
 * UTF-8 frames of at most 60 KiB, so a browser and a Desktop talk HyperDHT to each other.
 */

const PREFACE = "ghostly/paired-chat/1";
const MAX_FRAME = 60 * 1024;
/** The top bit of a frame's length word: the frame is a binary message, not UTF-8 text (WISP 103). */
const BINARY = 0x80000000;
const SEND_BUDGET = 120 * 1024;
const HANDSHAKE_MS = 20_000;
const RELAY_OPEN_MS = 10_000;
const LISTEN_MS = 20_000;
const MAX_CHANNELS = 2;
/**
 * Streams dialled in that have not sent the preface yet. They hold none of the MAX_CHANNELS: a new one past this many
 * drops the oldest of them, so streams that stall can never keep the contact's out.
 */
const MAX_UNPREFACED = 4;
/** The places of the streams dialled in: those whose preface came, and those still waiting for it (oldest first). */
interface DialledIn { live: Set<RelayedChannel>; unprefaced: Set<RelayedChannel> }
/**
 * How the relay client is always made: never custodial. dht-relay's default is custodial, which sends every
 * secret key to the relay so it can run the handshake and the stream itself. Nothing here takes this from
 * settings or options; test/hyperdhtRelay.test.ts fails if a secret key ever reaches the relay's wire.
 */
const NON_CUSTODIAL = Object.freeze({ custodial: false as const });

/**
 * The descriptor a browser's HyperDHT endpoint gives out: its key, that it is reached only through a relay, and
 * which one (the connection panel names its host; a Desktop dialling it ignores both).
 */
export interface RelayedHyperDescriptor { publicKey: string; relayed: true; relay: string }

/** The parts of dht-relay and its streams this adapter uses. */
interface SecretSocket {
  handshakeHash: Uint8Array | null;
  publicKey: Uint8Array;
  remotePublicKey: Uint8Array;
  opened?: Promise<boolean>;
  destroyed?: boolean;
  write(data: Uint8Array): boolean;
  destroy(error?: Error): void;
  on(event: string, listener: (...args: never[]) => void): unknown;
  once(event: string, listener: (...args: never[]) => void): unknown;
  off(event: string, listener: (...args: never[]) => void): unknown;
}
interface RelayedServer {
  listen(keyPair: KeyPair): Promise<void>;
  /** Where the relay's node listens for it, as the relay said; port 0 when the relay refused the listen. */
  address(): { port: number } | null;
  close(): Promise<void>;
  once(event: "close", listener: () => void): unknown;
}
interface RelayedNode {
  ready(): Promise<void>;
  connect(remotePublicKey: Uint8Array, options: { keyPair: KeyPair }): SecretSocket;
  createServer(options: object, onconnection: (socket: SecretSocket) => void): RelayedServer;
  destroy(): Promise<void>;
}
interface KeyPair { publicKey: Uint8Array; secretKey: Uint8Array }

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const fromHex = (text: string) => Uint8Array.from(text.match(/../g)!, byte => parseInt(byte, 16));

/** HyperDHT's key pair for a seed: libsodium's layout (the seed, then the public key). */
export function hyperKeyPair(seed: Uint8Array): KeyPair {
  if (seed.length !== 32) throw new Error("Invalid HyperDHT seed");
  const publicKey = ed25519.getPublicKey(seed);
  const secretKey = new Uint8Array(64);
  secretKey.set(seed); secretKey.set(publicKey, 32);
  return { publicKey, secretKey };
}

/**
 * One WebSocket per relay for the whole app, shared by every chat's endpoint (each listens on its own
 * key). It closes when the last endpoint does. When the relay goes away, every endpoint on it says it is
 * unavailable, and the next one to start opens a new connection.
 */
interface RelayClient {
  node: RelayedNode;
  endpoints: Set<{ unavailable(): void }>;
  gone: boolean;
}
const clients = new Map<string, Promise<RelayClient>>();

async function relayClient(url: string, createSocket: (url: string) => WebSocket): Promise<RelayClient> {
  const existing = clients.get(url);
  if (existing) {
    const client = await existing.catch(() => null);
    if (client && !client.gone) return client;
    if (clients.get(url) === existing) clients.delete(url);
  }
  const opening = (async () => {
    const [{ default: RelayedDHT }, { default: WebSocketStream }] = await Promise.all([
      // @ts-expect-error dht-relay ships no types: RelayedNode and SecretSocket above describe what this uses.
      import("@hyperswarm/dht-relay"),
      // @ts-expect-error The same package's WebSocket stream, untyped too.
      import("@hyperswarm/dht-relay/ws"),
    ]);
    const socket = createSocket(url);
    socket.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error("The HyperDHT relay did not answer")); }, RELAY_OPEN_MS);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Could not reach the HyperDHT relay")); }, { once: true });
      socket.addEventListener("close", () => { clearTimeout(timer); reject(new Error("The HyperDHT relay closed the connection")); }, { once: true });
    });
    // Non-custodial: the relay is told public keys only, never a secret key (dht-relay's default sends them).
    // The node's own key is never used to listen or dial: a random one says nothing about this app.
    const node = new RelayedDHT(new WebSocketStream(true, socket), { ...NON_CUSTODIAL, keyPair: hyperKeyPair(crypto.getRandomValues(new Uint8Array(32))) }) as RelayedNode;
    const client: RelayClient = { node, endpoints: new Set(), gone: false };
    socket.addEventListener("close", () => {
      client.gone = true;
      if (clients.get(url) === opening) clients.delete(url);
      for (const endpoint of [...client.endpoints]) endpoint.unavailable();
    });
    return client;
  })();
  clients.set(url, opening);
  opening.catch(() => { if (clients.get(url) === opening) clients.delete(url); });
  return opening;
}

/**
 * dht-relay 0.4.3's server waits for the relay connection to close (to close itself) and never stops waiting once it has
 * closed, so every listener ever opened on the connection, closed or refused, stayed in memory with its chat's endpoint
 * until the connection went. The relay forgets its own side the same way (infra/services/hyperdht-relay `Servers`).
 */
function forgetServer(server: RelayedServer): void {
  const internal = server as unknown as { _protocol?: { _stream?: { off(event: string, listener: () => void): unknown } }; _onStreamClose?: () => void };
  if (internal._onStreamClose) internal._protocol?._stream?.off("close", internal._onStreamClose);
}

/** The parts of dht-relay 0.4.3's own `Stream` (the one under each SecretStream) that `forgetStream` reads. */
interface RelayStreamInternals {
  noiseStream?: unknown;
  _onStreamClose: () => void;
  _protocol: { _stream: { off(event: string, listener: () => void): unknown } };
}
function relayStreamInternals(value: unknown): RelayStreamInternals | null {
  const stream = value as Partial<RelayStreamInternals> | null;
  return typeof stream?._onStreamClose === "function" && typeof stream._protocol?._stream?.off === "function" ? stream as RelayStreamInternals : null;
}

/**
 * The same as `forgetServer`, for every relayed stream, dialled or dialled in: dht-relay 0.4.3's `Stream` waits for the
 * relay connection to close (to close itself) and never stops waiting, so each one ever opened on the connection, with
 * its SecretStream and buffers (about 7 KB), stayed in memory until the connection went. Once the stream has closed,
 * that wait goes. An incoming stream's `Stream` is its SecretStream's `rawStream`; a dialled one gets it only when the
 * dial opens, so it is found where `connect` just put it (the node's `_connecting`, by its `noiseStream`). A dht-relay
 * of another shape leaves everything as it was (test/hyperdhtRelayStreams.test.ts fails then).
 */
function forgetStream(socket: SecretSocket, node: RelayedNode): void {
  let stream = relayStreamInternals((socket as { rawStream?: unknown }).rawStream);
  const connecting = (node as { _connecting?: unknown })._connecting;
  if (!stream && connecting instanceof Map) {
    for (const candidate of connecting.values()) {
      if ((candidate as { noiseStream?: unknown } | null)?.noiseStream === socket) {
        stream = relayStreamInternals(candidate);
        forgetHandshakes(candidate as object, socket, node);
        break;
      }
    }
  }
  if (!stream) return;
  const found = stream;
  socket.once("close", () => { found._protocol._stream.off("close", found._onStreamClose); });
}

/** The parts of dht-relay 0.4.3's node that `forgetHandshakes` reads. */
interface RelayNodeInternals {
  _connecting: Map<unknown, unknown>;
  _handshakes: Map<unknown, unknown>;
  _protocol: { on(event: "noiseSend", listener: (message: { isInitiator?: unknown; id?: unknown; remoteStreamAlias?: unknown } | null) => void): unknown };
}
function relayNodeInternals(value: unknown): RelayNodeInternals | null {
  const node = value as Partial<RelayNodeInternals> | null;
  return node?._connecting instanceof Map && node._handshakes instanceof Map && typeof node._protocol?.on === "function" ? node as RelayNodeInternals : null;
}
/** The relay nodes `forgetHandshakes` watches, and each dial's handshakes as its node made them (by its dht-relay `Stream`). */
const watchedNodes = new WeakSet<object>();
const dialHandshakes = new WeakMap<object, Map<unknown, unknown>>();

/**
 * dht-relay 0.4.3's node keeps each dial's Noise handshake (about 1.9 KB) in its `_handshakes` and removes it only when
 * the dial opens: every dial that failed after its noise step (a contact's Desktop that has just quit, a peer that
 * refuses) left one there until the relay connection went. Entries are keyed by the relay's handshake id, and another
 * dial to the same key may be under way, so only this dial's own are taken: the node makes one when the relay's
 * `noiseSend` names the dial's `Stream`, and each is recorded then, and deleted once the dial opens or closes if the
 * node still holds that same object. A dht-relay of another shape leaves everything as it was
 * (test/hyperdhtRelayHandshakes.test.ts fails then).
 */
function forgetHandshakes(stream: object, socket: SecretSocket, node: RelayedNode): void {
  const internals = relayNodeInternals(node);
  const opened = stream as { once?: unknown };
  if (!internals || typeof opened.once !== "function") return;
  if (!watchedNodes.has(internals)) {
    watchedNodes.add(internals);
    // Added after the node's own listener, so it runs once the node has made the dial's handshake.
    internals._protocol.on("noiseSend", message => {
      if (!message?.isInitiator) return;
      const dial = internals._connecting.get(message.remoteStreamAlias);
      const handshake = internals._handshakes.get(message.id);
      if (dial && handshake) dialHandshakes.get(dial)?.set(message.id, handshake);
    });
  }
  const kept = new Map<unknown, unknown>();
  dialHandshakes.set(stream, kept);
  const forget = () => {
    dialHandshakes.delete(stream);
    for (const [id, handshake] of kept) if (internals._handshakes.get(id) === handshake) internals._handshakes.delete(id);
    kept.clear();
  };
  // The `Stream` opens only after the node has read (and removed) the handshake it opened with.
  (opened.once as (event: string, listener: () => void) => unknown).call(stream, "open", forget);
  socket.once("close", forget);
}

function release(url: string, client: RelayClient, endpoint: { unavailable(): void }): void {
  client.endpoints.delete(endpoint);
  if (client.endpoints.size || client.gone) return;
  client.gone = true;
  void clients.get(url)?.then(current => { if (current === client) clients.delete(url); }).catch(() => {});
  void client.node.destroy().catch(() => {});
}

/** One authenticated stream as a frame channel, with a bounded queue before the session installs its reader. */
class RelayedChannel implements FrameChannel {
  private reader: FrameChannel["onMessage"] = null;
  private buffered: (string | Uint8Array)[] = [];
  private closed = false;
  private pendingBytes = 0;
  /** It carries binary messages (WISP 100 § Text and binary messages), as the Desktop's own HyperDHT does. */
  readonly binary = true;
  onClose: FrameChannel["onClose"] = null;
  constructor(private readonly socket: SecretSocket) {
    socket.on("drain", () => { this.pendingBytes = 0; });
  }
  get bufferedAmount(): number { return this.pendingBytes; }
  readonly sendBudget = SEND_BUDGET;
  get onMessage() { return this.reader; }
  set onMessage(reader: FrameChannel["onMessage"]) {
    this.reader = reader;
    if (reader) for (const text of this.buffered.splice(0)) reader(text);
  }
  receive(text: string | Uint8Array): boolean {
    if (this.closed) return true;
    if (this.reader) this.reader(text);
    else if (this.buffered.length < 64) this.buffered.push(text);
    else return false;
    return true;
  }
  send(data: string | Uint8Array): void {
    if (this.closed || !data.length) throw new Error("Native channel is closed or exceeds its frame budget");
    const binary = typeof data !== "string";
    const payload = binary ? data : new TextEncoder().encode(data);
    if (payload.length > MAX_FRAME || this.pendingBytes + payload.length > SEND_BUDGET) throw new Error("Native channel is closed or exceeds its frame budget");
    // The stream takes every write; past its high-water mark it says so until it drains.
    if (!writeFrame(this.socket, payload, binary) || this.pendingBytes) this.pendingBytes += payload.length + 4;
  }
  drained(): Promise<void> {
    if (!this.pendingBytes) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => { this.socket.off("close", gone); resolve(); };
      const gone = () => { this.socket.off("drain", done); reject(new Error("Native channel closed")); };
      this.socket.once("drain", done); this.socket.once("close", gone);
    });
  }
  closedByPeer(): void {
    if (this.closed) return;
    this.closed = true; this.buffered = [];
    this.onClose?.();
  }
  close(): void {
    if (this.closed) return;
    this.socket.destroy();
    this.closedByPeer();
  }
}

function writeFrame(socket: SecretSocket, payload: Uint8Array, binary = false): boolean {
  const frame = new Uint8Array(4 + payload.length);
  new DataView(frame.buffer).setUint32(0, (binary ? BINARY : 0) + payload.length);
  frame.set(payload, 4);
  return socket.write(frame);
}

/**
 * Waits for the peer's preface on an authenticated stream (sending ours as soon as the handshake is
 * done), then hands the channel over with the binding the stream itself gives. A frame of the wrong size,
 * bytes that are not UTF-8 or another protocol close the stream.
 *
 * `dialledIn`: the stream was dialled in, and takes one of its MAX_CHANNELS only once its preface came. This side's own
 * dials are not counted: one always goes out.
 */
function attach(socket: SecretSocket, channels: Set<RelayedChannel>, dialledIn?: DialledIn): Promise<BoundChannel> {
  if (dialledIn && dialledIn.live.size >= MAX_CHANNELS) { socket.destroy(); return Promise.reject(new Error("Native connection limit reached")); }
  if (dialledIn && dialledIn.unprefaced.size >= MAX_UNPREFACED) {
    const [oldest] = dialledIn.unprefaced;
    dialledIn.unprefaced.delete(oldest); oldest.close();
  }
  const channel = new RelayedChannel(socket);
  channels.add(channel); dialledIn?.unprefaced.add(channel);
  return new Promise<BoundChannel>((resolve, reject) => {
    /** The partial frame's parts as they came (copies), their bytes, and how many it needs before it is read on. */
    let parts: Uint8Array[] = [], partBytes = 0, need = 4;
    let prefaced = false;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const timer = setTimeout(() => socket.destroy(new Error("HyperDHT handshake timed out")), HANDSHAKE_MS);
    const fail = (error: Error) => { socket.destroy(error); };
    socket.on("error", (error: Error) => reject(error));
    socket.on("close", () => {
      clearTimeout(timer); channels.delete(channel); dialledIn?.live.delete(channel); dialledIn?.unprefaced.delete(channel);
      reject(new Error("Native channel closed"));
      channel.closedByPeer();
    });
    const opened = () => {
      if (socket.handshakeHash?.length !== 64 || socket.publicKey?.length !== 32 || socket.remotePublicKey?.length !== 32) {
        fail(new Error("Noise session binding unavailable")); return;
      }
      writeFrame(socket, new TextEncoder().encode(PREFACE));
    };
    if (socket.opened) void socket.opened.then(ok => { if (ok) opened(); else reject(new Error("Noise handshake failed")); });
    else socket.once("open", opened);
    socket.on("data", (chunk: Uint8Array) => {
      // Frames are read by offset and only the partial one left is kept, as on the Desktop: copying the rest of the
      // buffer per frame made a burst of tiny frames cost quadratic time. A frame in many small records likewise: its
      // parts are kept as they come and joined once there are as many bytes as it needs (4, then all of it).
      let joined = chunk;
      if (parts.length || chunk.length < need) {
        parts.push(new Uint8Array(chunk)); partBytes += chunk.length;
        if (partBytes < need) return;
        joined = new Uint8Array(partBytes);
        let at = 0;
        for (const part of parts) { joined.set(part, at); at += part.length; }
        parts = []; partBytes = 0;
      }
      need = 4;
      let offset = 0;
      while (joined.length - offset >= 4) {
        const word = new DataView(joined.buffer, joined.byteOffset + offset, 4).getUint32(0);
        const binary = word >= BINARY, length = word % BINARY;
        // A binary frame before the preface is another protocol.
        if (length === 0 || length > MAX_FRAME || (binary && !prefaced)) { fail(new Error("Invalid frame length")); return; }
        if (joined.length - offset < 4 + length) { need = 4 + length; break; }
        const payload = joined.subarray(offset + 4, offset + 4 + length);
        offset += 4 + length;
        if (binary) {
          if (!channel.receive(new Uint8Array(payload))) { fail(new Error("Receive queue exceeded")); return; }
          continue;
        }
        let text: string;
        try { text = decoder.decode(payload); }
        catch { fail(new Error("Invalid UTF-8 frame")); return; }
        if (!prefaced) {
          if (text !== PREFACE) { fail(new Error("Unexpected application protocol")); return; }
          prefaced = true; clearTimeout(timer);
          if (dialledIn) {
            dialledIn.unprefaced.delete(channel);
            if (dialledIn.live.size >= MAX_CHANNELS) { fail(new Error("Native connection limit reached")); return; }
            dialledIn.live.add(channel);
          }
          resolve({ channel, binding: { transport: "hyperdht/1", context: hex(socket.handshakeHash!),
            identities: [hex(socket.publicKey), hex(socket.remotePublicKey)].sort() as [string, string] } });
        } else if (!channel.receive(text)) { fail(new Error("Receive queue exceeded")); return; }
      }
      if (offset < joined.length) { parts = [new Uint8Array(joined.subarray(offset))]; partBytes = parts[0].length; }
    });
  });
}

export interface RelayedHyperOptions {
  /** How to open the WebSocket (tests pass Node's `ws`). Default: the browser's. */
  createSocket?: (url: string) => WebSocket;
}

/**
 * A chat's HyperDHT endpoint through the relay at `url`: it listens on the key of `seedB64` (the chat's
 * own transport seed, as on the Desktop) and dials a contact's descriptor. Fails, and so is not offered,
 * when the relay cannot be reached or does not let it listen.
 *
 * dht-relay 0.4.3 has no message for a refused listen (the relay's node refuses a key it already listens on, for
 * another client or an old connection of this one), and its client drops a `closed` for a server that has not had
 * `listening`. So the relay answers a refusal with `listening` at no address (port 0), then `closed`: that fails here
 * at once. A relay that answers nothing leaves the listen to LISTEN_MS. A server the relay closes later says the
 * endpoint is unavailable, as when the whole connection goes.
 */
export async function createRelayedHyperEndpoint(seedB64: string, url: string, options: RelayedHyperOptions = {}): Promise<NativeEndpoint> {
  // The relay as saved: one saved before Settings checked its host is tried, as before.
  const problem = savedHyperdhtRelayProblem(url);
  if (problem) throw new Error(problem);
  const keyPair = hyperKeyPair(fromBase64Url(seedB64));
  const client = await relayClient(url, options.createSocket ?? (address => new WebSocket(address)));
  const channels = new Set<RelayedChannel>();
  const dialledIn: DialledIn = { live: new Set(), unprefaced: new Set() };
  let stopped = false;
  let handler: NativeEndpoint["onConnection"] = null;
  const waiting: BoundChannel[] = [];
  let endpoint: NativeEndpoint | null = null;
  // Fails the listen below when the relay connection closes while it waits.
  let relayClosed: (() => void) | null = null;
  const member = {
    unavailable() {
      if (client.gone) relayClosed?.();
      if (stopped) return;
      stopped = true;
      for (const channel of channels) channel.close();
      endpoint?.onUnavailable?.();
    },
  };
  client.endpoints.add(member);
  const server = client.node.createServer({}, socket => {
    forgetStream(socket, client.node);
    void attach(socket, channels, dialledIn).then(bound => {
      if (stopped) bound.channel.close();
      else if (handler) handler(bound);
      else if (waiting.length < MAX_CHANNELS) waiting.push(bound);
      else bound.channel.close();
    }).catch(() => {});
  });
  let serverClosed = false;
  server.once("close", () => { serverClosed = true; forgetServer(server); member.unavailable(); });
  // Neither wait outlasts the listen: one on `client.closed` stayed there, holding this endpoint, closed or refused, for as
  // long as the relay connection stayed open.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      server.listen(keyPair),
      new Promise((_, reject) => {
        relayClosed = () => reject(new Error("The HyperDHT relay closed the connection"));
        if (client.gone) relayClosed();
        timer = setTimeout(() => reject(new Error("The HyperDHT relay did not let this chat listen")), LISTEN_MS);
      }),
    ]);
    if (client.gone) throw new Error("The HyperDHT relay closed the connection");
    if (serverClosed || !server.address()?.port) throw new Error("The HyperDHT relay did not let this chat listen");
  } catch (error) {
    stopped = true;
    void server.close().catch(() => {});
    release(url, client, member);
    throw error;
  } finally {
    clearTimeout(timer);
    relayClosed = null;
  }
  const descriptor: RelayedHyperDescriptor = { publicKey: hex(keyPair.publicKey), relayed: true, relay: hyperdhtRelayUrl(url) };
  endpoint = {
    transport: "hyperdht/1", descriptor, onDescriptor: null, onUnavailable: null,
    get onConnection() { return handler; },
    set onConnection(value) { handler = value; if (value) for (const bound of waiting.splice(0)) value(bound); },
    async connect(address) {
      const publicKey = (address as { publicKey?: unknown } | null)?.publicKey;
      if (stopped || typeof publicKey !== "string" || !/^[a-f0-9]{64}$/.test(publicKey)) throw new Error("Invalid HyperDHT endpoint");
      const socket = client.node.connect(fromHex(publicKey), { keyPair });
      forgetStream(socket, client.node);
      return attach(socket, channels);
    },
    async close() {
      stopped = true;
      for (const channel of channels) channel.close();
      waiting.length = 0;
      await server.close().catch(() => {});
      release(url, client, member);
    },
  };
  return endpoint;
}
