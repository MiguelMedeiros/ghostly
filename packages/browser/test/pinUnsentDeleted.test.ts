// covers: chat.pins, chat.pins.wire, chat.paired.delete-message
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeNativeNet, fakeDescriptor } from "./helpers/fakeNative";

/*
 * A pin of my text that never left, deleted before it went (deleted for everyone, or Cancel sending), never reaches
 * the contact: two real engines, each its own module copy and fake-indexeddb database, paired over FakeNativeNet. The
 * contact is away and no relay takes the text, so it waits; once it comes back, neither side shows a pin, after
 * restarts too. A pin of a text that did leave still goes, and an unpin after it.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

type S = "A" | "B";
type Mod = {
  GhostlyNode: typeof import("../src/engine/node").GhostlyNode;
  db: typeof import("../src/engine/db").db;
  core: typeof import("@ghostly/core");
};
type Node = InstanceType<Mod["GhostlyNode"]>;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function loadCopy(dbName: string): Promise<Mod> {
  vi.resetModules();
  const idb = await import("../src/shared/idb");
  idb.setDatabaseName(dbName);
  const { GhostlyNode } = await import("../src/engine/node");
  const { db } = await import("../src/engine/db");
  const core = await import("@ghostly/core");
  return { GhostlyNode, db, core };
}

let copies: Record<S, Mod> | undefined;
let worldN = 0;
const closing: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closing.splice(0)) await close(); });

/** Alice (A) and Bob (B) paired on a fresh chat; `relaysDown` makes every relay publication fail. */
async function world() {
  copies ??= { A: await loadCopy(`pin-unsent-A-${Date.now()}`), B: await loadCopy(`pin-unsent-B-${Date.now()}`) };
  const net = new FakeNativeNet();
  net.latencyMs = 1;
  const core = copies.A.core, invitation = core.createLink();
  const seeds = { A: core.createIdentity().seedB64, B: core.createIdentity().seedB64 };
  const linkId = `pin-unsent-${++worldN}`;
  const relays = { down: false };
  const transport = { publish: async () => { if (relays.down) throw new Error("relays down"); }, resolve: async () => null, describe: () => ({ protocol: "in-process", relays: [] }) };
  const endpoints = { A: `a-${linkId}`, B: `b-${linkId}` };
  const other = (s: S): S => (s === "A" ? "B" : "A");
  const nodes = {} as Record<S, Node>;
  const make = (s: S) => {
    nodes[s] = new copies![s].GhostlyNode({ onState: () => {}, onMessages: () => {}, onCallSignal: () => {}, onAttention: () => {} } as never, {
      transport, automaticWallets: false, nativeTransports: { "iroh/1": async () => {
        const end = net.endpoint("iroh/1", endpoints[s]), connect = end.connect.bind(end);
        // The contact's endpoint may not be up yet (the engines start a few ms apart): tried again for a moment.
        end.connect = async (d: unknown) => { for (let i = 0; ; i++) { try { return await connect(d as never); } catch (e) { if (i > 100 || !/unavailable/.test(String(e))) throw e; await sleep(20); } } };
        return end;
      } } } as never);
  };
  for (const s of ["A", "B"] as S[]) {
    const mod = copies[s];
    for (const link of await mod.db.getLinks()) await mod.db.deleteLink(link.id);
    await mod.db.putSettings({ online: true, nick: s, relays: [], iceServers: [], mints: [], mintsInitialized: true } as never);
    await mod.db.putLink({ ...(s === "A" ? invitation.mine : invitation.invite), id: linkId, profile: "paired-chat/1", participationSeed: seeds[s], createdAt: 1,
      pairedPeerKey: mod.core.identityFromSeedB64(seeds[other(s)]).pubKeyZ32, peerTrust: { version: 1 },
      peerTransports: ["iroh/1"], peerFallback: true, preferredTransport: "iroh/1", transportFallback: true,
      peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", endpoints[other(s)]) } } as never);
    make(s);
    await nodes[s].start();
  }
  const up = { A: true, B: true };
  closing.push(async () => { for (const s of ["A", "B"] as S[]) if (up[s]) await nodes[s].shutdown().catch(() => {}); });
  const view = (s: S) => nodes[s].getState().links.find(l => l.id === linkId);
  const stored = (s: S) => nodes[s].links.get(linkId)!.stored;
  const until = async (what: string, test: () => boolean | Promise<boolean>, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await test()) return; await sleep(10); }
    throw new Error(`timed out waiting for ${what}`);
  };
  const ready = () => until("both sides live with pins", () => {
    if (view("A")?.pairing?.status !== "ready" || view("B")?.pairing?.status !== "ready") return false;
    const a = nodes.A.links.get(linkId)?.link, b = nodes.B.links.get(linkId)?.link;
    return !!(a?.supportsPins && b?.supportsPins && a.supportsEdits && b.supportsEdits);
  });
  return {
    linkId, nodes, view, stored, until, ready,
    /** Bob's app stops and no relay takes anything: what Alice sends waits. */
    away: async () => { relays.down = true; up.B = false; await nodes.B.shutdown(); },
    back: async () => { relays.down = false; make("B"); up.B = true; await nodes.B.start(); await ready(); },
    reboot: async (s: S) => { await nodes[s].shutdown(); make(s); await nodes[s].start(); },
    restart: async (s: S) => { await nodes[s].shutdown(); make(s); await nodes[s].start(); await ready(); },
    /** Alice's text, once its delivery is `want`. */
    send: async (text: string, want: "waiting" | "delivered") => {
      const sent = await nodes.A.sendMessage({ linkId, text });
      expect(sent.error).toBeNull();
      await until(`a ${want} text`, async () => (await nodes.A.getMessage(linkId, sent.messageId!))?.delivery === want);
      return sent.messageId!;
    },
    /** Every pin Alice said reached Bob, and was confirmed. */
    pinSaid: () => until("Alice's pin confirmed", () => !stored("A").pinOut),
  };
}

type World = Awaited<ReturnType<typeof world>>;
const shownPin = (w: World, s: S) => w.view(s)?.pin?.id || null;

/** Neither side shows a pin; so after restarting Bob, then Alice. */
async function noPinAnywhere(w: World) {
  await w.pinSaid();
  expect(shownPin(w, "A")).toBeNull();
  expect(shownPin(w, "B")).toBeNull();
  await w.restart("B");
  await w.restart("A");
  await w.pinSaid();
  expect(shownPin(w, "A")).toBeNull();
  expect(shownPin(w, "B")).toBeNull();
  expect(await w.nodes.A.pinMessage({ linkId: w.linkId, remove: true })).toEqual({ error: "Nothing is pinned in this chat" });
}

describe("a pin of my text deleted before it left", () => {
  it("deleted for everyone: the pin never reaches the contact, after a restart before they come back too", async () => {
    const w = await world();
    await w.ready();
    await w.away();
    const id = await w.send("never left", "waiting");
    expect((await w.nodes.A.pinMessage({ linkId: w.linkId, messageId: id })).error).toBeNull();
    expect(w.stored("A").pinOut?.id).toBeTruthy();
    expect(await w.nodes.A.removeMessage({ linkId: w.linkId, messageId: id })).toEqual({ error: null });
    await w.until("Alice's pin gone", () => !shownPin(w, "A"));
    // Alice restarts before Bob comes back: what she keeps to say names no message.
    await w.reboot("A");
    expect(w.stored("A").pinOut?.id ?? "").toBe("");
    expect(shownPin(w, "A")).toBeNull();
    await w.back();
    await noPinAnywhere(w);
  }, 90_000);

  it("Cancel sending (a delete here of the waiting text): Alice shows no pin either", async () => {
    const w = await world();
    await w.ready();
    await w.away();
    const id = await w.send("cancelled", "waiting");
    expect((await w.nodes.A.pinMessage({ linkId: w.linkId, messageId: id })).error).toBeNull();
    expect(w.nodes.A.deleteMessage({ linkId: w.linkId, messageId: id })).toEqual({ everyone: false });
    await w.until("Alice's pin gone", () => !shownPin(w, "A"));
    expect(w.stored("A").pinOut?.id ?? "").toBe("");
    await w.back();
    await noPinAnywhere(w);
  }, 90_000);

  it("a pin it replaced goes on the contact's side too, as it would had the pin gone before the text's removal", async () => {
    const w = await world();
    await w.ready();
    const first = await w.send("pinned first", "delivered");
    expect((await w.nodes.A.pinMessage({ linkId: w.linkId, messageId: first })).error).toBeNull();
    await w.pinSaid();
    await w.until("Bob shows the first pin", () => !!shownPin(w, "B"));
    await w.away();
    const id = await w.send("never left", "waiting");
    expect((await w.nodes.A.pinMessage({ linkId: w.linkId, messageId: id })).error).toBeNull();
    expect(await w.nodes.A.removeMessage({ linkId: w.linkId, messageId: id })).toEqual({ error: null });
    await w.back();
    await noPinAnywhere(w);
  }, 90_000);

  it("control: a pin of a text that left goes, though the text is deleted here, and an unpin after it", async () => {
    const w = await world();
    await w.ready();
    const id = await w.send("left first", "delivered");
    const ref = (await w.nodes.A.getMessage(w.linkId, id))!.wireId!;
    await w.away();
    expect((await w.nodes.A.pinMessage({ linkId: w.linkId, messageId: id })).error).toBeNull();
    expect(w.nodes.A.deleteMessage({ linkId: w.linkId, messageId: id })).toEqual({ everyone: false });
    await w.until("Alice's row gone", async () => !(await w.nodes.A.getMessage(w.linkId, id)));
    expect(w.stored("A").pinOut?.id).toBe(ref);
    await w.back();
    await w.pinSaid();
    await w.until("Bob shows the pin", () => shownPin(w, "B") === ref);
    expect(w.view("B")?.pin?.messageId).toBe(`peer_${ref}`);
    expect(w.view("B")?.pin?.by).toBe("peer");
    expect((await w.nodes.A.pinMessage({ linkId: w.linkId, remove: true })).error).toBeNull();
    await w.pinSaid();
    await w.until("Bob shows no pin", () => !shownPin(w, "B"));
  }, 90_000);
});
