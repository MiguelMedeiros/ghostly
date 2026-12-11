import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GhostLink, createIdentity, createLink, identityFromSeedB64, type PairingState } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import type { AttentionEvent } from "../src/shared/rpc";
import { FakeNativeNet, fakeDescriptor } from "./helpers/fakeNative";
vi.mock("../src/platform/engine", () => ({ engine: {} }));
// covers: chat.paired.send

/**
 * A file that arrives whole plays the chat's "downloaded" sound, from a contact whose app sends with files/2 (no files/3)
 * as from one on files/3. files/2's transfer view has no direction, and the cue asked for one: it never played.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

async function setup() {
  const net = new FakeNativeNet();
  const invitation = createLink();
  const [mine, theirs] = [createIdentity().seedB64, createIdentity().seedB64];
  const id = `files-two-cue-${crypto.randomUUID()}`;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await db.putLink({ ...invitation.mine, id, profile: "paired-chat/1", participationSeed: mine, createdAt: 1,
    pairedPeerKey: identityFromSeedB64(theirs).pubKeyZ32, peerTrust: { version: 1 },
    peerTransports: ["iroh/1"], peerFallback: true, preferredTransport: "iroh/1", transportFallback: true,
    peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "contact") } });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
  const attention: AttentionEvent[] = [];
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: (event) => { attention.push(event); } }, { transport, automaticWallets: false,
    nativeTransports: { "iroh/1": async () => net.endpoint("iroh/1", "app") } });
  let contactState: PairingState = { status: "connecting" };
  // An app that does not take files/3: its files go whole, with files/2 (it takes none).
  const contact = new GhostLink({
    params: { ...invitation.invite, profile: "paired-chat/1" }, rtcAvailable: false,
    pairing: { credentials: { seedB64: theirs, peerKey: identityFromSeedB64(mine).pubKeyZ32 }, pinPeer: async () => {} },
    native: { preferred: "iroh/1", fallback: true, peerTransports: ["iroh/1"], peerFallback: true, peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "app") } },
    transport, createPeerConnection: () => { throw new Error("No WebRTC here"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    events: { onPairingState: state => { contactState = state; }, onMessage: () => {}, onFileIncoming: () => null },
  });
  contact.registerEndpoint(net.endpoint("iroh/1", "contact"));
  cleanup.push(async () => { await contact.stop(false); await node.shutdown(); await db.deleteLink(id); });
  await node.start();
  node.setActiveLink({ linkId: id });
  const view = () => node.getState().links.find(l => l.id === id)!;
  await vi.waitFor(() => expect(view().availableTransports).toHaveLength(1));
  void contact.connect(5_000).catch(() => {});
  await vi.waitFor(() => expect([view().pairing?.status, contactState.status]).toEqual(["ready", "ready"]));
  await vi.waitFor(() => expect(contact.supportsFiles).toBe(true));
  return { id, node, contact, attention };
}

describe("a file a files/2 contact sends", () => {
  it("arrived whole, plays the chat's downloaded sound once", async () => {
    const t = await setup();
    expect(t.contact.supportsLargeFiles).toBe(false);
    const wireId = "W".repeat(22);
    await t.contact.sendFile({ id: wireId, name: "notes.txt", size: 10, mime: "text/plain", timestamp: Date.now() - 1_000 },
      (async function* () { yield new TextEncoder().encode("0123456789"); })());
    const message = await vi.waitFor(async () => {
      const found = (await db.getMessages(t.id)).find(m => m.wireId === wireId && m.file);
      expect(found).toBeDefined();
      return found!;
    });
    await vi.waitFor(() => expect(t.node.getState().transfers[message.file!.id]?.state ?? "done").toBe("done"));
    await vi.waitFor(() => expect(t.attention.filter(e => e.cue === "downloaded")).toEqual([
      expect.objectContaining({ type: "cue", cue: "downloaded", linkId: t.id }),
    ]));
  });
});
