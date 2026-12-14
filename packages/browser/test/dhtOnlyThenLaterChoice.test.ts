import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { createIdentity, type NativeEndpoint, type NativeTransport } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import type { StoredLink } from "../src/shared/types";
// covers: transport.preference

// `stream`: `chat disconnect --hold` then `chat connect` (setDeliveryMode both ways).
it.each(["auto", "webrtc/1", "stream"] as const)("%s chosen while DHT only is still releasing the native listeners is where the chat ends", async later => {
  const row: StoredLink = { id: `dht-only-then-${later}`, profile: "paired-chat/1", createdAt: 1,
    seedB64: createIdentity().seedB64, encKeyB64: createIdentity().seedB64,
    participationSeed: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, pairedPeerKey: createIdentity().pubKeyZ32 };
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await db.putLink(row);
  vi.stubGlobal("RTCPeerConnection", vi.fn(function () { throw new Error("No handshake in this test"); }));
  // A native listener takes its time to close (Iroh's endpoint winding down): DHT only waits for it.
  let closed!: () => void, closing = false;
  const slowClose = new Promise<void>(resolve => { closed = resolve; });
  const endpoint = (transport: NativeTransport): NativeEndpoint => ({ transport, descriptor: {}, connect: async () => { throw new Error("offline"); },
    close: async () => { closing = true; await slowClose; }, onConnection: null, onDescriptor: null });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "local fixture", relays: [] }) };
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() },
    { transport, automaticWallets: false, nativeTransports: { "iroh/1": async () => endpoint("iroh/1"), "hyperdht/1": async () => endpoint("hyperdht/1") } });
  const current = () => node.getState().links.find(l => l.id === row.id)!;
  const dhtMode = () => (node as unknown as { links: Map<string, { link?: { dhtDelivery?: { mode: string } } }> }).links.get(row.id)?.link?.dhtDelivery?.mode;
  try {
    await node.start();
    node.setActiveLink({ linkId: row.id });
    await vi.waitFor(() => expect(current().availableTransports).toEqual(["webrtc/1", "iroh/1", "hyperdht/1"]));
    const first = later === "stream" ? node.setDeliveryMode({ linkId: row.id, mode: "dht" }) : node.setChatTransport({ linkId: row.id, transport: "dht" });
    await vi.waitFor(() => expect(closing).toBe(true));
    // The later choice, while DHT only still waits for the listeners to close.
    if (later === "stream") await node.setDeliveryMode({ linkId: row.id, mode: "stream" });
    else await node.setChatTransport({ linkId: row.id, transport: later });
    expect(current().deliveryMode).toBe("stream");
    closed();
    await first.catch(() => {});
    await new Promise(r => setTimeout(r, 50));
    // The later choice is where the chat is: off DHT only, here, in what it tells its contact, and in the store.
    expect(current().deliveryMode).toBe("stream");
    expect((await db.getLinks()).find(l => l.id === row.id)!.deliveryMode).toBe("stream");
    expect(dhtMode()).toBe("stream");
    await vi.waitFor(() => expect(current().availableTransports).toEqual(["webrtc/1", "iroh/1", "hyperdht/1"]));
  } finally { closed(); await node.shutdown(); await db.deleteLink(row.id); vi.unstubAllGlobals(); }
}, 5000);
