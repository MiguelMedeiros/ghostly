import "fake-indexeddb/auto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, expect, it, vi } from "vitest";
import { GhostLink, createIdentity, createLink, type BoundChannel, type NativeEndpoint, type PairingState } from "@ghostly/core";
import { db } from "../src/engine/db";
import { createIrohWebEndpoint, type IrohWasm } from "../src/platform/irohWeb";
import { IROH_PEER, nativePeer } from "./helpers/nativePeer";
// covers-gated: transport.iroh-web

/**
 * Iroh in the browser build (wasm, relay only) against itself and against the
 * Desktop's native Iroh, through a real `iroh-relay`. Paired sessions run the
 * whole core handshake: the pin and the binding check see the TLS exporter the
 * wasm computed. Runs when GHOSTLY_IROH_RELAY_URL is set (the e2e infra's relay: `npm run e2e:infra:use` writes it to .env.e2e).
 */
const RELAY = process.env.GHOSTLY_IROH_RELAY_URL;
const NATIVE = IROH_PEER;

const loadNode = async (): Promise<IrohWasm> => {
  const module = await import("@ghostly/iroh-web");
  const wasm = createRequire(import.meta.url).resolve("@ghostly/iroh-web/wasm");
  module.initSync({ module: readFileSync(wasm) });
  return module as unknown as IrohWasm;
};
const seed = (n: number) => Buffer.alloc(32, n).toString("base64url");
const opened: NativeEndpoint[] = [];
afterAll(async () => { await Promise.all(opened.map(endpoint => endpoint.close())); });

async function pair(endpoints: [NativeEndpoint, NativeEndpoint], name: string, files = false) {
  const invitation = createLink();
  const params = [invitation.mine, invitation.invite];
  const identities = [createIdentity(), createIdentity()];
  const states: PairingState[] = [{ status: "connecting" }, { status: "connecting" }];
  const received: string[][] = [[], []];
  const links: GhostLink[] = [];
  for (let i = 0; i < 2; i++) {
    const id = `${name}-${i}`;
    await db.putLink({ ...params[i], id, profile: "paired-chat/1", participationSeed: identities[i].seedB64, createdAt: 1 });
    links[i] = new GhostLink({ params: { ...params[i], profile: "paired-chat/1" }, rtcAvailable: false,
      pairing: { credentials: { seedB64: identities[i].seedB64 }, pinPeer: (key, signed) => db.pinPeer(id, key, signed) },
      native: { preferred: "iroh/1", fallback: false, peerDescriptors: { "iroh/1": endpoints[1 - i].descriptor }, peerTransports: ["iroh/1"] },
      transport: { publish: vi.fn(), resolve: async () => null, describe: () => ({ protocol: "unused local test discovery", relays: [] }) },
      ...(files ? { largeFilesSupport: true, binaryFilesSupport: true } : {}),
      createPeerConnection: () => { throw new Error("WebRTC must not be used"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
      events: {
        onPairingState: state => { states[i] = state; },
        onMessage: async message => { received[i].push(message.text); },
      },
    });
    links[i].registerEndpoint(endpoints[i]);
  }
  return { links, states, received };
}

it.skipIf(!RELAY)("two browsers pair and chat over Iroh through a relay, with the same binding on both sides", async () => {
  const web = await Promise.all([41, 42].map(n => createIrohWebEndpoint(seed(n), { relays: [RELAY!], load: loadNode })));
  opened.push(...web);
  expect(web.map(e => (e.descriptor as { addresses: string[] }).addresses)).toEqual([[], []]);
  const { links, states, received } = await pair([web[0], web[1]], "iroh-web");
  try {
    const started = Date.now();
    await links[0].connect(15000);
    await vi.waitFor(() => expect(states.map(s => s.status)).toEqual(["ready", "ready"]), { timeout: 15000 });
    console.info(`web-web paired over the relay in ${Date.now() - started} ms`);
    expect(states.every(s => s.transport === "iroh/1")).toBe(true);
    expect(states[0].code).toBe(states[1].code);
    expect(await links[0].sendMessage("hello from a browser over Iroh")).toBeNull();
    await vi.waitFor(() => expect(received[1]).toEqual(["hello from a browser over Iroh"]));
    // A frame close to the 60 KiB transport budget crosses whole.
    expect(await links[1].sendMessage("x".repeat(16 * 1024 - 1))).toBeNull();
    await vi.waitFor(() => expect(received[0][0]).toHaveLength(16 * 1024 - 1));
  } finally {
    await Promise.all(links.map(link => link.stop(false)));
  }
}, 40000);

it.skipIf(!RELAY)("two browsers send binary messages over Iroh beside text, and agree files/4 on it", async () => {
  const web = await Promise.all([48, 49].map(n => createIrohWebEndpoint(seed(n), { relays: [RELAY!], load: loadNode })));
  opened.push(...web);
  const accepted = new Promise<BoundChannel>(resolve => { web[1].onConnection = resolve; });
  const [{ channel: dialled }, { channel: listening }] = await Promise.all([web[0].connect(web[1].descriptor), accepted]);
  expect(dialled.binary && listening.binary).toBe(true);
  const frames: (string | Uint8Array)[] = [];
  listening.onMessage = data => frames.push(data);
  // A whole frame's budget of bytes, every value a byte can take, between two text frames (one not ASCII).
  const bytes = Uint8Array.from({ length: 60 * 1024 }, (_, i) => (i * 7) % 256);
  dialled.send("before");
  dialled.send(bytes);
  dialled.send("after: ç👻");
  await vi.waitFor(() => expect(frames).toHaveLength(3));
  expect(frames[0]).toBe("before");
  expect(frames[1]).toBeInstanceOf(Uint8Array);
  expect(Buffer.from(frames[1] as Uint8Array).equals(Buffer.from(bytes))).toBe(true);
  expect(frames[2]).toBe("after: ç👻");
  dialled.close();

  // Over a paired session, both offer files/4: a file's chunks go as their bytes, not as base64url text.
  const { links, states } = await pair([web[0], web[1]], "iroh-web-files", true);
  try {
    await links[0].connect(15000);
    await vi.waitFor(() => expect(states.map(s => s.status)).toEqual(["ready", "ready"]), { timeout: 15000 });
    await vi.waitFor(() => expect(links.map(link => link.supportsBinaryFiles)).toEqual([true, true]));
  } finally {
    await Promise.all(links.map(link => link.stop(false)));
  }
}, 40000);

it("sends bytes as a binary message and hands one received over as bytes", async () => {
  const sent: [string, string | Uint8Array][] = [];
  let deliver!: (data: string | Uint8Array) => void;
  const inbox: (string | Uint8Array)[] = [Uint8Array.of(1, 2, 3), "text"];
  const conn = {
    binding: () => ({ transport: "iroh/1" as const, context: "00", identities: ["a", "b"] as [string, string] }),
    send: async (text: string) => { sent.push(["text", text]); },
    sendBinary: async (bytes: Uint8Array) => { sent.push(["binary", bytes]); },
    recv: () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise<string | Uint8Array>(resolve => { deliver = resolve; }),
    rtt: () => -1, close() {}, free() {},
  };
  const relay = "http://127.0.0.1:47085/";
  const load = async (): Promise<IrohWasm> => ({ IrohNode: { start: async () => ({
    address: () => ({ id: "c".repeat(64), relay, addresses: [] }), connect: async () => conn,
    accept: () => new Promise<undefined>(() => {}), close: async () => {}, free() {},
  }) } });
  const endpoint = await createIrohWebEndpoint(seed(50), { relays: [relay], load });
  opened.push(endpoint);
  const { channel } = await endpoint.connect({ id: "d".repeat(64), relay, addresses: [] });
  expect(channel.binary).toBe(true);
  const received: (string | Uint8Array)[] = [];
  channel.onMessage = data => received.push(data);
  channel.send(Uint8Array.of(9, 8));
  channel.send("hi");
  expect(channel.bufferedAmount).toBe(4);
  await channel.drained();
  expect(sent).toEqual([["binary", Uint8Array.of(9, 8)], ["text", "hi"]]);
  await vi.waitFor(() => expect(received).toEqual([Uint8Array.of(1, 2, 3), "text"]));
  deliver(Uint8Array.of(4));
  await vi.waitFor(() => expect(received).toHaveLength(3));
  expect(received[2]).toEqual(Uint8Array.of(4));
});

/**
 * Iroh compares relay URLs as text, so one server spelled two ways (n0's hosts with and without the trailing dot of
 * a fully qualified name) counts as two relays: the dialler opens a second connection to the server it is already
 * homed on. Here the same loopback relay is spelled `localhost` and `localhost.`; both are one relay to the endpoint.
 */
it.skipIf(!RELAY || !/\/\/(localhost|127\.0\.0\.1)[:/]/.test(RELAY ?? ""))("pairs when the two sides spell the same relay differently", async () => {
  const plain = RELAY!.replace("127.0.0.1", "localhost"), dotted = plain.replace("localhost", "localhost.");
  const web = await Promise.all([[48, plain], [49, dotted]].map(([n, relay]) => createIrohWebEndpoint(seed(n as number), { relays: [relay as string], load: loadNode })));
  opened.push(...web);
  const relays = web.map(e => (e.descriptor as { relay: string }).relay);
  expect(relays[0]).toBe(relays[1]);
  const { links, states, received } = await pair([web[0], web[1]], "iroh-web-spelling");
  try {
    const started = Date.now();
    await links[0].connect(15000);
    await vi.waitFor(() => expect(states.map(s => s.status)).toEqual(["ready", "ready"]), { timeout: 15000 });
    console.info(`paired across two spellings of one relay in ${Date.now() - started} ms`);
    expect(await links[0].sendMessage("one relay, two spellings")).toBeNull();
    await vi.waitFor(() => expect(received[1]).toEqual(["one relay, two spellings"]));
  } finally {
    await Promise.all(links.map(link => link.stop(false)));
  }
}, 40000);

it.skipIf(!RELAY || !existsSync(NATIVE))("a browser and the Desktop's native Iroh pair through the same relay, either side dialling", async () => {
  for (const dialler of [0, 1]) {
    // A stopped link closes its endpoints: each direction gets fresh ones.
    const [webEndpoint, native] = await Promise.all([
      createIrohWebEndpoint(seed(43 + dialler), { relays: [RELAY!], load: loadNode }),
      nativePeer(NATIVE, 53 + dialler, { relays: [RELAY!] }),
    ]);
    expect((native.descriptor as { relay: string }).relay).toMatch(/^http/);
    const { links, states, received } = await pair([webEndpoint, native], `iroh-web-native-${dialler}`);
    try {
      await links[dialler].connect(15000);
      await vi.waitFor(() => expect(states.map(s => s.status)).toEqual(["ready", "ready"]), { timeout: 15000 });
      expect(states.every(s => s.transport === "iroh/1")).toBe(true);
      expect(await links[0].sendMessage(`web to desktop ${dialler}`)).toBeNull();
      expect(await links[1].sendMessage(`desktop to web ${dialler}`)).toBeNull();
      await vi.waitFor(() => expect(received).toEqual([[`desktop to web ${dialler}`], [`web to desktop ${dialler}`]]));
    } finally {
      await Promise.all(links.map(link => link.stop(false)));
    }
  }
}, 60000);

it.skipIf(!RELAY)("refuses a contact with no relay and a seed of the wrong size", async () => {
  const endpoint = await createIrohWebEndpoint(seed(47), { relays: [RELAY!], load: loadNode });
  opened.push(endpoint);
  await expect(endpoint.connect({ id: "a".repeat(64), relay: null, addresses: ["127.0.0.1:1"] })).rejects.toThrow(/no Iroh relay|Invalid Iroh endpoint ID/);
  await expect(createIrohWebEndpoint(Buffer.alloc(16).toString("base64url"), { relays: [RELAY!], load: loadNode })).rejects.toThrow("Invalid transport seed");
});
