import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { createIdentity, createLink, createRelayPayload, DhtDelivery, parseRelayPayload, RelayTransport } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { wireReply } from "../src/engine/nodeTypes";
// covers: chat.waiting, chat.paired.delete-message

/*
 * A DHT-only chat whose relays refused a text: it waits (`waiting`), with Cancel sending on its ⋮. The relays take
 * requests again and the outbox's retry of it begins: it reads the row, marks it `sending`, and hands what it read to
 * the link. A Cancel sending (or a Delete for everyone) fired anywhere in that retry deleted the row here and the
 * text went all the same: gone here, read there. Now it either never goes, or, once it was handed to the link, its
 * removal goes after it. Never gone here and kept by the contact.
 */

/**
 * Two relays sharing one store of packets: each takes PUTs or refuses them; reads always answer, after `slowReads` ms
 * when set (a public relay takes 3 to 5 s to say a key holds nothing). `onPut` runs as a PUT is taken, `onGet` as a read comes.
 */
function fakeRelays() {
  const packets = new Map<string, Uint8Array>();
  let refusing = false, slowReads = 0;
  const hooks: { onPut?: () => void; onGet?: () => void } = {};
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = new URL(String(input)).pathname.slice(1);
    if (init?.method !== "PUT") {
      hooks.onGet?.();
      if (slowReads) await new Promise((resolve) => setTimeout(resolve, slowReads));
      return packets.has(key) ? new Response(packets.get(key)! as BodyInit) : new Response(null, { status: 404 });
    }
    if (refusing) return new Response(null, { status: 403 });
    hooks.onPut?.();
    packets.set(key, new Uint8Array(init.body as Uint8Array));
    return new Response(null, { status: 204 });
  }) as typeof globalThis.fetch;
  return { packets, fetch, hooks, refuse: (on: boolean) => { refusing = on; }, slow: (ms: number) => { slowReads = ms; } };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function chat(timeoutMs = 200) {
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  vi.stubGlobal("RTCPeerConnection", undefined);
  const relays = fakeRelays();
  const transport = new RelayTransport({ relays: ["https://a.test", "https://b.test"], fetch: relays.fetch, timeoutMs, requestsPerMinute: Infinity, log: () => {} });
  const native = vi.fn();
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() },
    { transport, automaticWallets: false, nativeTransports: { "iroh/1": native, "hyperdht/1": native } });
  const invitation = createLink();
  await node.start();
  const { linkId } = await node.ensureLink({ ...invitation.mine, profile: "paired-chat/1", deliveryMode: "dht" });
  node.setActiveLink({ linkId });
  cleanup.push(async () => { await node.shutdown(); await db.deleteLink(linkId); });
  const received: string[] = [];
  /** The contact, reading the relays' store directly: it gets what a relay took, and nothing else. */
  const contact = new DhtDelivery({ params: invitation.invite, mode: "dht", credentials: { seedB64: createIdentity().seedB64 }, pollMs: 100,
    transport: {
      publish: async (identity, records) => { relays.packets.set(identity.pubKeyZ32, createRelayPayload(identity, records)); },
      resolve: async (key) => relays.packets.has(key) ? parseRelayPayload(key, relays.packets.get(key)!) : null,
      describe: () => ({ protocol: "fixture", relays: [] }),
    },
    save: async () => {}, pin: async () => {}, message: async (m) => { received.push(m.text); }, receipt: async () => {}, changed: () => {} });
  cleanup.push(() => contact.stop());
  const row = async (id: string) => (await db.getMessages(linkId)).find((m) => m.id === id);
  const send = async (text: string, timestamp: number) => {
    const { error, messageId } = await node.sendMessage({ linkId, text, timestamp });
    expect(error).toBeNull();
    return messageId!;
  };
  const got = (text: string) => received.includes(text);
  const deleted = async (id: string) => !!(await db.getLinks()).find((l) => l.id === linkId)?.deletedIds?.includes(id);
  return { node, linkId, relays, contact, received, row, send, got, deleted };
}

/** Each text written after the cancelled one, and the contact reading it: what was going to go has gone by then. */
async function settled(t: Awaited<ReturnType<typeof chat>>, text: string) {
  await vi.waitFor(() => expect(t.received).toContain(text), { timeout: 30_000, interval: 200 });
}

/** A waiting text and one behind it; `fire` runs at the moment named, on the outbox's retry of the first once the relays take requests. */
async function race(when: "before-mark" | "after-mark" | "handed", fire: (t: Awaited<ReturnType<typeof chat>>, id: string) => void) {
  const t = await chat();
  t.relays.refuse(true);
  const now = Date.now();
  const first = await t.send("cancel me", now);
  expect((await t.row(first))?.delivery).toBe("waiting");
  await t.send("after it", now + 1);
  let fired = false, marked = false;
  const original = db.updateDelivery.bind(db);
  vi.spyOn(db, "updateDelivery").mockImplementation(async (linkId, id, delivery, ...rest) => {
    if (fired || id !== first || delivery !== "sending") return original(linkId, id, delivery, ...rest);
    if (when === "before-mark") { fired = true; fire(t, first); return original(linkId, id, delivery, ...rest); }
    await original(linkId, id, delivery, ...rest);
    if (when === "after-mark") { fired = true; fire(t, first); } else marked = true;
  });
  // The first PUT once its row says `sending`: the text is in the link's hands, on its way to the relay.
  t.relays.hooks.onPut = () => { if (when === "handed" && marked && !fired) { fired = true; fire(t, first); } };
  t.relays.refuse(false);
  await t.contact.start();
  await settled(t, "after it");
  expect(fired).toBe(true);
  return { t, first };
}

for (const when of ["before-mark", "after-mark"] as const) {
  it(`Cancel sending ${when === "before-mark" ? "as the retry marks the waiting text sending" : "just after the retry marked it sending"}: the contact never gets it`, async () => {
    let answer: { everyone: boolean } | undefined;
    const { t, first } = await race(when, (c, id) => { answer = c.node.deleteMessage({ linkId: c.linkId, messageId: id }); });
    // It says it was only forgotten here: the CLI's `message delete` answers `everyone` from it.
    expect(answer).toEqual({ everyone: false });
    // A little longer: a send that was going to go has gone by now.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(t.got("cancel me")).toBe(false);
    expect(await t.row(first)).toBeUndefined();
    expect(await t.deleted(first)).toBe(true);
    expect(t.node.removalPending({ linkId: t.linkId, messageId: first })).toBe(false);
  }, 60_000);
}

it("Cancel sending once the retry handed the text to the link: it may be out, so it is deleted for everyone", async () => {
  let answer: { everyone: boolean } | undefined;
  const { t, first } = await race("handed", (c, id) => { answer = c.node.deleteMessage({ linkId: c.linkId, messageId: id }); });
  // It says so, where it said nothing and the CLI answered `everyone: false`, "the contact keeps theirs".
  expect(answer).toEqual({ everyone: true });
  // The relay took it: the contact may have read it there before the floor dropped it (a newer envelope without it
  // took its place). Its removal is on its way (WISP 400: said once the chat is live, as any Delete for everyone's),
  // where it used to be gone here with nothing left to take it back.
  await vi.waitFor(() => expect(t.node.removalPending({ linkId: t.linkId, messageId: first })).toBe(true), { timeout: 5_000, interval: 100 });
  expect(await t.row(first)).toBeUndefined();
  expect(await t.deleted(first)).toBe(true);
}, 60_000);

it("Cancel sending on a waiting text a waiting reply quotes: the reply goes without its line", async () => {
  const t = await chat();
  t.relays.refuse(true);
  const now = Date.now();
  const first = await t.send("cancel me", now);
  const sent = await t.node.sendMessage({ linkId: t.linkId, text: "about it", timestamp: now + 1, replyTo: first });
  expect(sent.error).toBeNull();
  const reply = sent.messageId!;
  expect((await t.row(reply))?.delivery).toBe("waiting");
  expect((await t.row(reply))?.replyTo?.snippet).toBe("cancel me");
  expect(t.node.deleteMessage({ linkId: t.linkId, messageId: first })).toEqual({ everyone: false });
  await vi.waitFor(async () => expect(await t.row(first)).toBeUndefined(), { timeout: 5_000, interval: 20 });
  // Its quote says a message was deleted, as Delete for everyone leaves it: no line of a text the contact never got.
  expect((await t.row(reply))?.replyTo).toMatchObject({ snippet: "", messageId: first });
  // The outbox sends the reply as its row reads when it goes: over the live link its quote carries no line.
  expect(JSON.stringify(wireReply((await t.row(reply))!))).not.toContain("cancel me");
  t.relays.refuse(false);
  await t.contact.start();
  await settled(t, "about it");
  expect(t.got("cancel me")).toBe(false);
}, 60_000);

it("Delete for everyone on a waiting text, as the retry marks it sending: never sent, or its removal goes after it", async () => {
  const { t, first } = await race("before-mark", (c, id) => { void c.node.removeMessage({ linkId: c.linkId, messageId: id }); });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  // Either the retry was stopped before the hand-off, or it went and its removal is on its way: never kept unknown.
  const pending = t.node.removalPending({ linkId: t.linkId, messageId: first });
  expect(pending).toBe(t.got("cancel me"));
  expect(await t.row(first)).toBeUndefined();
}, 60_000);

it("Delete for everyone on a text awaiting its receipt on the floor: its row goes at once, not after the floor's read in flight", async () => {
  const t = await chat(10_000);
  const id = await t.send("delete me", Date.now());
  await vi.waitFor(async () => expect((await t.row(id))?.delivery).toBe("sent"), { timeout: 5_000, interval: 50 });
  const wireId = (await t.row(id))!.wireId!;
  const floor = (t.node as unknown as { links: Map<string, { link?: { dhtHolds(id: string): boolean } }> }).links.get(t.linkId)!.link!;
  expect(floor.dhtHolds(wireId)).toBe(true);
  // The away contact's mailbox is read as a public relay answers it, slowly; the delete comes as such a read begins.
  t.relays.slow(3_000);
  await new Promise<void>((resolve) => { t.relays.hooks.onGet = resolve; });
  t.relays.hooks.onGet = undefined;
  const asked = Date.now();
  const removing = t.node.removeMessage({ linkId: t.linkId, messageId: id });
  await vi.waitFor(async () => expect(await t.row(id)).toBeUndefined(), { timeout: 10_000, interval: 20 });
  // It waited for that read (3 s here, up to the relays' 10 s timeout), the bubble left in the chat meanwhile.
  expect(Date.now() - asked).toBeLessThan(1_000);
  expect(await removing).toEqual({ error: null });
  // Answered once the floor no longer holds it, as `message delete --purge` needs.
  expect(floor.dhtHolds(wireId)).toBe(false);
  t.relays.slow(0);
}, 60_000);
