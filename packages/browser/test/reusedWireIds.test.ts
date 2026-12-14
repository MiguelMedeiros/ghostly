import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GhostLink, createIdentity, createLink, identityFromSeedB64, type PairingState } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { fileStore } from "../src/shared/idb";
import { fileBytes } from "../src/shared/fileBytes";
import type { HoldHost } from "../src/engine/hold";
import { FakeNativeNet, fakeDescriptor } from "./helpers/fakeNative";
vi.mock("../src/platform/engine", () => ({ engine: {} }));
// covers: chat.paired.send

/**
 * A 1:1 chat's pins, quotes and reactions name a message by its wire id, which both sides know, and look for the
 * contact's row under it first. A message of the contact's under the wire id of one of mine is never stored: whatever
 * names that id keeps showing mine.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

async function setup() {
  const net = new FakeNativeNet();
  const invitation = createLink();
  const [mine, theirs] = [createIdentity().seedB64, createIdentity().seedB64];
  const id = `reused-ids-${crypto.randomUUID()}`;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await db.putLink({ ...invitation.mine, id, profile: "paired-chat/1", participationSeed: mine, createdAt: 1,
    pairedPeerKey: identityFromSeedB64(theirs).pubKeyZ32, peerTrust: { version: 1 },
    peerTransports: ["iroh/1"], peerFallback: true, preferredTransport: "iroh/1", transportFallback: true,
    peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "contact") } });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() }, { transport, automaticWallets: false,
    nativeTransports: { "iroh/1": async () => net.endpoint("iroh/1", "app") } });
  let contactState: PairingState = { status: "connecting" };
  const frames: Record<string, unknown>[] = [];
  const contact = new GhostLink({
    params: { ...invitation.invite, profile: "paired-chat/1" }, rtcAvailable: false, largeFilesSupport: true,
    pairing: { credentials: { seedB64: theirs, peerKey: identityFromSeedB64(mine).pubKeyZ32 }, pinPeer: async () => {} },
    native: { preferred: "iroh/1", fallback: true, peerTransports: ["iroh/1"], peerFallback: true, peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "app") } },
    transport, createPeerConnection: () => { throw new Error("No WebRTC here"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    events: { onPairingState: state => { contactState = state; }, onMessage: () => {}, onFilesFrame: frame => { frames.push(frame); } },
  });
  contact.registerEndpoint(net.endpoint("iroh/1", "contact"));
  cleanup.push(async () => { await contact.stop(false); await node.shutdown(); await db.deleteLink(id); });
  await node.start();
  node.setActiveLink({ linkId: id });
  const view = () => node.getState().links.find(l => l.id === id)!;
  await vi.waitFor(() => expect(view().availableTransports).toHaveLength(1));
  void contact.connect(5_000).catch(() => {});
  await vi.waitFor(() => expect([view().pairing?.status, contactState.status]).toEqual(["ready", "ready"]));
  const messages = () => db.getMessages(id);
  /** Waits for a text the contact sent after the frames under test: those came before it, on the same session. */
  const after = async (text: string) => vi.waitFor(async () => expect((await messages()).find(m => m.text === text)).toBeDefined());
  const hold = (node as unknown as { hold: { host: HoldHost } }).hold.host;
  return { id, node, contact, hold, messages, after, frames };
}

describe("a contact's message under the wire id of one of mine", () => {
  it("is not stored, live or held, and a quote of that id still shows mine", async () => {
    const t = await setup();
    const [live, held, file] = ["a".repeat(22), "b".repeat(22), "f".repeat(22)];
    for (const [wireId, at] of [[live, 1], [held, 2], [file, 3]] as const)
      await db.putMessage({ linkId: t.id, id: `me_${wireId}`, wireId, text: `mine ${wireId[0]}`, sender: "me", timestamp: 1_790_000_000_000 + at, via: "datalink" });
    expect(await t.contact.sendMessage("theirs a", 1_790_000_000_010, live)).toBeNull();
    await t.hold.receiveText(t.id, { id: held, text: "theirs b", timestamp: 1_790_000_000_011 });
    // A held file's bytes are refused before they land: no file of theirs is kept with no message.
    const refused = await t.hold.receiveFile(t.id, { wireId: file, name: "f.txt", size: 2, mime: "text/plain", timestamp: 1_790_000_000_012 }, new Uint8Array([1, 2]), "00");
    expect(await t.contact.sendMessage("done", 1_790_000_000_013, "d".repeat(22), undefined, { i: live, s: "theirs a", f: "sender" })).toBeNull();
    await t.after("done");
    const rows = await t.messages();
    expect(rows.map(m => m.id).filter(id => id.startsWith("peer_"))).toEqual([`peer_${"d".repeat(22)}`]);
    expect(rows.find(m => m.text === "done")?.replyTo).toMatchObject({ messageId: `me_${live}`, from: "me", snippet: "mine a" });
    expect(refused).not.toBeNull();
    expect((await fileStore.listForLink(t.id)).filter(f => f.direction === "in")).toEqual([]);
  });

  it("offered as a file over the open session, is refused, and a quote of that id still shows mine", async () => {
    const t = await setup();
    const mine = "c".repeat(22);
    await db.putMessage({ linkId: t.id, id: `me_${mine}`, wireId: mine, text: "mine c", sender: "me", timestamp: 1_790_000_000_001, via: "datalink" });
    expect(t.contact.sendFilesFrame({ t: "pf-offer", id: mine, name: "theirs.txt", mime: "text/plain", size: 2, ts: 1_790_000_000_010 })).toBe(true);
    expect(await t.contact.sendMessage("done", 1_790_000_000_011, "e".repeat(22), undefined, { i: mine, s: "mine c", f: "recipient" })).toBeNull();
    await t.after("done");
    const rows = await t.messages();
    expect(rows.map(m => m.id).filter(id => id.startsWith("peer_"))).toEqual([`peer_${"e".repeat(22)}`]);
    expect(rows.find(m => m.text === "done")?.replyTo).toMatchObject({ messageId: `me_${mine}`, from: "me", snippet: "mine c" });
    await vi.waitFor(() => expect(t.frames.find(f => f.t === "pf-refuse" && f.id === mine)).toBeDefined());
    expect((await fileStore.listForLink(t.id)).filter(f => f.direction === "in")).toEqual([]);
  });
});

describe("a contact's held file under the wire id of a message of theirs", () => {
  it("is refused before its bytes land, as an offer under that id is", async () => {
    const t = await setup();
    const text = "t".repeat(22);
    expect(await t.contact.sendMessage("theirs t", 1_790_000_000_010, text)).toBeNull();
    await t.after("theirs t");
    const refused = await t.hold.receiveFile(t.id, { wireId: text, name: "f.txt", size: 2, mime: "text/plain", timestamp: 1_790_000_000_011 }, new Uint8Array([1, 2]), "00");
    expect(refused).not.toBeNull();
    expect((await t.messages()).filter(m => m.id === `peer_${text}`).map(m => m.text)).toEqual(["theirs t"]);
    expect((await fileStore.listForLink(t.id)).filter(f => f.direction === "in")).toEqual([]);
  });
});

describe("a contact's held file deleted for everyone while its bytes are written", () => {
  it("leaves no record or bytes behind once its row is refused", async () => {
    const t = await setup();
    const wireId = "w".repeat(22);
    const chatOps = (t.node as unknown as { chatOps: { receiveEdit(linkId: string, edit: { id: string; e: number; ts: number; m: string; rm?: true }): Promise<boolean> } }).chatOps;
    const put = fileStore.put.bind(fileStore);
    let staged = "";
    const spy = vi.spyOn(fileStore, "put").mockImplementation(async (file) => {
      if (file.wireId === wireId) { staged = file.id; await chatOps.receiveEdit(t.id, { id: wireId, e: 1, ts: 1_790_000_000_012, m: "", rm: true }); }
      return put(file);
    });
    cleanup.push(async () => spy.mockRestore());
    expect(await t.hold.receiveFile(t.id, { wireId, name: "f.txt", size: 2, mime: "text/plain", timestamp: 1_790_000_000_011 }, new Uint8Array([1, 2]), "00")).toBeNull();
    expect((await t.messages()).filter(m => m.id === `peer_${wireId}`)).toEqual([]);
    expect((await fileStore.listForLink(t.id)).filter(f => f.direction === "in")).toEqual([]);
    expect(staged).not.toBe("");
    expect(await (await fileBytes()).size(staged)).toBeNull();
    expect((t.node as unknown as { links: Map<string, { files: { receivedBytes: number } }> }).links.get(t.id)!.files.receivedBytes).toBe(0);
  });
});

describe("a contact's text under the wire id of a held file of theirs, while the file's bytes are written", () => {
  it("keeps the text, and leaves no record or bytes of the file behind", async () => {
    const t = await setup();
    const wireId = "r".repeat(22);
    const put = fileStore.put.bind(fileStore);
    let staged = "";
    const spy = vi.spyOn(fileStore, "put").mockImplementation(async (file) => {
      if (file.wireId === wireId) { staged = file.id; expect(await t.contact.sendMessage("racing text", 1_790_000_000_012, wireId)).toBeNull(); await t.after("racing text"); }
      return put(file);
    });
    cleanup.push(async () => spy.mockRestore());
    expect(await t.hold.receiveFile(t.id, { wireId, name: "f.txt", size: 2, mime: "text/plain", timestamp: 1_790_000_000_011 }, new Uint8Array([1, 2]), "00")).toBeNull();
    expect((await t.messages()).filter(m => m.id === `peer_${wireId}`).map(m => [m.text, m.file])).toEqual([["racing text", undefined]]);
    expect((await fileStore.listForLink(t.id)).filter(f => f.direction === "in")).toEqual([]);
    expect(staged).not.toBe("");
    expect(await (await fileBytes()).size(staged)).toBeNull();
    expect((t.node as unknown as { links: Map<string, { files: { receivedBytes: number } }> }).links.get(t.id)!.files.receivedBytes).toBe(0);
  });
});

describe("a contact's held file deleted for everyone once its row is written", () => {
  it("gives its bytes back once", async () => {
    const t = await setup();
    const wireId = "d".repeat(22);
    const node = t.node as unknown as { links: Map<string, { files: { receivedBytes: number } }>; storage: { getMessage(linkId: string, id: string): Promise<{ file?: unknown } | undefined> };
      chatOps: { receiveEdit(linkId: string, edit: { id: string; e: number; ts: number; m: string; rm?: true }): Promise<boolean> } };
    const before = node.links.get(t.id)!.files.receivedBytes;
    const read = node.storage.getMessage.bind(node.storage);
    let fired = false;
    const spy = vi.spyOn(node.storage, "getMessage").mockImplementation(async (linkId, id) => {
      const row = await read(linkId, id);
      // The removal lands on the read after its row was written, before that read answers.
      if (!fired && id === `peer_${wireId}` && row?.file) { fired = true; await node.chatOps.receiveEdit(t.id, { id: wireId, e: 1, ts: 1_790_000_000_012, m: "", rm: true }); return read(linkId, id); }
      return row;
    });
    cleanup.push(async () => spy.mockRestore());
    expect(await t.hold.receiveFile(t.id, { wireId, name: "f.txt", size: 2, mime: "text/plain", timestamp: 1_790_000_000_011 }, new Uint8Array([1, 2]), "00")).toBeNull();
    expect(fired).toBe(true);
    expect(node.links.get(t.id)!.files.receivedBytes).toBe(before);
    expect((await t.messages()).filter(m => m.id === `peer_${wireId}`)).toEqual([]);
    expect((await fileStore.listForLink(t.id)).filter(f => f.direction === "in")).toEqual([]);
  });
});
