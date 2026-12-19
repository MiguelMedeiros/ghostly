import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
import { createLink, type LinkParams } from "../src/invite";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { fromBase64Url, utf8Encode } from "../src/bytes";
import { decrypt, encrypt } from "../src/crypto";
import { measureRecords, MAX_DNS_PACKET_BYTES, type GhostRecord, type SignedPacket } from "../src/pkarr";
import {
  CAPS_ISSUED_BACK_MS, CAPS_LABEL, CAPS_PUBLISH_SPACING_MS, CAPS_REFRESH_MS, CapsExchange, CapsKeys, CapsRefusedError, capsDescriptors, dialDescriptors, emptyCapsState,
  type CapsContent, type CapsState,
} from "../src/capsRecord";
import type { PairingCredentials } from "../src/pairedSession";
import { relayedTransports } from "../src/pairedTransports";
import { DiscoveryBudgetError } from "../src/transport";

// covers: chat.caps-record, chat.paired.clock-skew

const IROH = { id: "ab".repeat(32), relay: "https://euw1-1.relay.n0.iroh.iroh.link./", addresses: ["192.0.2.1:4433", "[2001:db8::1]:4433"] };
const HYPER = { publicKey: "cd".repeat(32), host: "192.0.2.7", port: 49737 };

function content(over: Partial<CapsContent> = {}): CapsContent {
  return { versions: [1], transports: ["iroh/1", "hyperdht/1", "webrtc/1"],
    capabilities: ["chat/1", "dht-text/1", "hold/1", "files/2", "payments/1", "payments-cashu/1", "payments-lightning/1"],
    extensions: ["ping/1"], descriptors: capsDescriptors({ "iroh/1": IROH, "hyperdht/1": HYPER }), name: "Ada Lovelace", ...over };
}

/** Both ends of one chat: A's and B's keys, with their participation identities. */
function pair() {
  const link = createLink();
  const a = createIdentity(), b = createIdentity();
  return { link, a, b, aKeys: new CapsKeys(link.mine, a.seedB64), bKeys: new CapsKeys(link.invite, b.seedB64) };
}
const packetOf = (keys: CapsKeys, records: GhostRecord[]): SignedPacket => ({ pubKeyZ32: keys.identity.pubKeyZ32, timestampMicros: 0n, records });

afterEach(() => vi.useRealTimers());

describe("capability record: keys, seal and signature", () => {
  it("each side publishes under its own derived key, which is where the other side reads", () => {
    const { aKeys, bKeys } = pair();
    expect(aKeys.peerAddress).toBe(bKeys.identity.pubKeyZ32);
    expect(bKeys.peerAddress).toBe(aKeys.identity.pubKeyZ32);
    expect(aKeys.identity.pubKeyZ32).not.toBe(bKeys.identity.pubKeyZ32);
  });

  it("round-trips before the pin (invite key) and after it (participation keys)", () => {
    const { a, b, link, aKeys, bKeys } = pair();
    const before = aKeys.seal(content(), 1);
    expect(bKeys.open(packetOf(aKeys, before.records))).toMatchObject({ rev: 1, author: a.pubKeyZ32, name: "Ada Lovelace" });
    const after = aKeys.seal(content(), 2, b.pubKeyZ32);
    expect(bKeys.open(packetOf(aKeys, after.records), { pinned: a.pubKeyZ32 })).toMatchObject({ rev: 2, author: a.pubKeyZ32 });
    // Someone holding only the invite (or a reader that pinned another key) cannot open a post-pin record.
    const outsider = new CapsKeys(pair().link.invite, createIdentity().seedB64);
    expect(() => outsider.open(packetOf(aKeys, after.records))).toThrow(CapsRefusedError);
    const copied = new CapsKeys(link.invite, createIdentity().seedB64);
    expect(() => copied.open(packetOf(aKeys, after.records), { pinned: a.pubKeyZ32 })).toThrow(expect.objectContaining({ reason: "sealed" }));
  });

  it("carries no network address: only the Iroh id and relay, and the HyperDHT key", () => {
    const { aKeys, bKeys } = pair();
    const record = bKeys.open(packetOf(aKeys, aKeys.seal(content(), 1).records));
    expect(JSON.stringify(record)).not.toMatch(/192\.0\.2|2001:db8|\b49737\b/);
    expect(dialDescriptors(record.descriptors)).toEqual({ "iroh/1": { id: IROH.id, relay: IROH.relay, addresses: [], relayed: true }, "hyperdht/1": { publicKey: HYPER.publicKey } });
  });

  it("keeps the relay a browser's Iroh or HyperDHT is reached through, and refuses a relay that is not a URL", () => {
    const { aKeys, bKeys } = pair();
    // A browser's endpoints as #225 and #231 describe them: relay only.
    const browser = capsDescriptors({ "iroh/1": { id: IROH.id, relay: "https://relay.example/", addresses: [], relayed: true }, "hyperdht/1": { publicKey: HYPER.publicKey, relayed: true, relay: "wss://hyper.example/relay" } });
    const record = bKeys.open(packetOf(aKeys, aKeys.seal(content({ descriptors: browser }), 1).records));
    const dial = dialDescriptors(record.descriptors);
    expect(dial).toEqual({ "iroh/1": { id: IROH.id, relay: "https://relay.example/", addresses: [], relayed: true }, "hyperdht/1": { publicKey: HYPER.publicKey, relay: "wss://hyper.example/relay", relayed: true } });
    // Ranked as relayed: after direct paths, before the DHT floor.
    expect(relayedTransports({}, dial)).toEqual(["iroh/1", "hyperdht/1"]);
    expect(capsDescriptors({ "hyperdht/1": { publicKey: HYPER.publicKey, relay: "javascript:alert(1)" } })).toEqual({ "hyperdht/1": { publicKey: expect.any(String) } });
    // Plain HTTP only on this machine's loopback, as a test relay is; anywhere else a relay is TLS.
    expect(capsDescriptors({ "iroh/1": { id: IROH.id, relay: "http://127.0.0.1:47085" } })["iroh/1"]).toMatchObject({ relay: "http://127.0.0.1:47085" });
    expect(capsDescriptors({ "iroh/1": { id: IROH.id, relay: "http://relay.example/" } })["iroh/1"]).not.toHaveProperty("relay");
    expect(capsDescriptors({ "iroh/1": { id: IROH.id, relay: "http://127.0.0.1.example/" } })["iroh/1"]).not.toHaveProperty("relay");
  });

  it("never seals or keeps a relay with a login, a query or a fragment, and keeps the rest of the record", () => {
    const { aKeys, bKeys } = pair();
    for (const relay of ["wss://alice:hunter2@relay.example/", "wss://relay.example/?token=s3cr3t", "wss://relay.example/#s3cr3t"]) {
      expect(capsDescriptors({ "hyperdht/1": { publicKey: HYPER.publicKey, relayed: true, relay } })["hyperdht/1"]).not.toHaveProperty("relay");
      // As an older app sealed it: that descriptor is dropped, the record and its Iroh are read.
      const iroh = capsDescriptors({ "iroh/1": IROH })["iroh/1"]!;
      const older = { "iroh/1": iroh, "hyperdht/1": { publicKey: capsDescriptors({ "hyperdht/1": HYPER })["hyperdht/1"]!.publicKey, relay } };
      const record = bKeys.open(packetOf(aKeys, aKeys.seal(content({ descriptors: older }), 1).records));
      expect(record.descriptors).toEqual({ "iroh/1": iroh });
      expect(JSON.stringify(record)).not.toMatch(/hunter2|s3cr3t/);
    }
  });

  it("fits 1,000 bytes; past it drops the name, then the extensions, and fails rather than cut capabilities", () => {
    const { aKeys } = pair();
    const full = aKeys.seal(content({ name: "n".repeat(64) }), 1, createIdentity().pubKeyZ32);
    expect(measureRecords(aKeys.identity.pubKeyZ32, full.records)).toBeLessThanOrEqual(MAX_DNS_PACKET_BYTES);
    expect(full.dropped).toEqual([]);
    const many = (n: number) => Array.from({ length: n }, (_, i) => `capability-${i}/1`);
    const seal = (n: number) => aKeys.seal(content({ name: "n".repeat(64), capabilities: many(n), extensions: many(3) }), 1);
    let n = 1;
    while (!seal(n).dropped.length) n++;
    expect(seal(n).dropped, "the name goes first").toEqual(["name"]);
    while (seal(n).dropped.length < 2) n++;
    expect(seal(n).dropped, "then the extensions").toEqual(["name", "extensions"]);
    expect(seal(n).records[0].value.length).toBeGreaterThan(0);
    expect(() => aKeys.seal(content({ capabilities: many(32) }), 1)).toThrow(expect.objectContaining({ reason: "size" }));
  });

  it("refuses a record under the wrong key, over budget, or malformed", () => {
    const { link, aKeys, bKeys } = pair();
    const { records } = aKeys.seal(content(), 1);
    expect(() => bKeys.open({ ...packetOf(aKeys, records), pubKeyZ32: createIdentity().pubKeyZ32 })).toThrow(expect.objectContaining({ reason: "address" }));
    expect(() => bKeys.open(packetOf(aKeys, [...records, { label: "_pad", value: "x".repeat(900) }]))).toThrow(expect.objectContaining({ reason: "size" }));
    const small = aKeys.seal(content({ name: "", descriptors: {}, capabilities: ["chat/1"] }), 1).records;
    expect(() => bKeys.open(packetOf(aKeys, [...small, small[0]]))).toThrow(expect.objectContaining({ reason: "format" }));
    expect(() => bKeys.open(packetOf(aKeys, [{ label: CAPS_LABEL, value: encrypt("{", inviteKeyOf(link.mine)) }]))).toThrow(expect.objectContaining({ reason: "format" }));
  });

  it("refuses a forgery: another key under the chat's address, a tampered body, a signature for the other direction", () => {
    const { a, link, aKeys, bKeys } = pair();
    // Someone else holding the invite signs with its own participation key: fine before the pin (the first
    // contact pins it), a security refusal once A is pinned.
    const mallory = new CapsKeys(link.mine, createIdentity().seedB64);
    const forged = packetOf(aKeys, mallory.seal(content(), 9).records);
    expect(bKeys.open(forged).author).not.toBe(a.pubKeyZ32);
    expect(() => bKeys.open(forged, { pinned: a.pubKeyZ32 })).toThrow(expect.objectContaining({ reason: "author" }));
    expect(() => bKeys.open(forged, { expected: a.pubKeyZ32 })).toThrow(expect.objectContaining({ reason: "author" }));
    // A's own record, re-sealed with a changed body: the signature no longer verifies.
    const genuine = JSON.parse(decryptInvite(link.mine, aKeys.seal(content(), 1).records[0].value));
    genuine[0][9] = "Mallory";
    expect(() => bKeys.open(packetOf(aKeys, [{ label: CAPS_LABEL, value: encrypt(JSON.stringify(genuine), inviteKeyOf(link.mine)) }])))
      .toThrow(expect.objectContaining({ reason: "signature" }));
    // B's record (signed B→A) replayed under A's address does not verify as A→B.
    const reflected = JSON.parse(decryptInvite(link.invite, bKeys.seal(content(), 1).records[0].value));
    expect(() => bKeys.open(packetOf(aKeys, [{ label: CAPS_LABEL, value: encrypt(JSON.stringify(reflected), inviteKeyOf(link.mine)) }])))
      .toThrow(expect.objectContaining({ reason: expect.stringMatching(/signature|author/) }));
  });

  it("refuses a record whose rev goes backwards, whatever the two clocks say", () => {
    const { aKeys, bKeys } = pair();
    const old = aKeys.seal(content(), 3);
    expect(() => bKeys.open(packetOf(aKeys, old.records), { minRev: 4 })).toThrow(expect.objectContaining({ reason: "rev" }));
    expect(bKeys.open(packetOf(aKeys, old.records), { minRev: 3 }).rev).toBe(3);
    // An older record replayed with a date that looks new is still the older record: `rev` says so, not the date.
    const replayed = aKeys.seal(content(), 3, undefined, Date.now() + 60 * 60_000);
    expect(() => bKeys.open(packetOf(aKeys, replayed.records), { minRev: 4 })).toThrow(expect.objectContaining({ reason: "rev" }));
  });

  it.each([
    ["two minutes ahead", 2 * 60_000], ["ten minutes ahead", 10 * 60_000], ["an hour ahead", 60 * 60_000],
    ["two minutes behind", -2 * 60_000], ["an hour behind", -60 * 60_000],
  ])("takes the record of a contact whose clock is %s (it was refused, silently, past one minute ahead)", (_, skew) => {
    const { aKeys, bKeys } = pair();
    const theirNow = Date.now() + skew;
    const record = bKeys.open(packetOf(aKeys, aKeys.seal(content(), 1, undefined, theirNow).records));
    expect(record).toMatchObject({ rev: 1, transports: content().transports, name: "Ada Lovelace" });
    expect(record.issued).toBe(theirNow - CAPS_ISSUED_BACK_MS);
  });

  it("is dated back by its author, so an app up to 1.0.2 (a record over a minute ahead of its clock is refused) takes one from a clock minutes ahead", () => {
    const { aKeys, bKeys } = pair();
    // The 1.0.2 reader's rule, kept here as it was: `issued > now + 60_000` is refused.
    const takenBy102 = (skew: number) => bKeys.open(packetOf(aKeys, aKeys.seal(content(), 1, undefined, Date.now() + skew).records)).issued <= Date.now() + 60_000;
    expect(takenBy102(0)).toBe(true);
    expect(takenBy102(2 * 60_000)).toBe(true);
    expect(takenBy102(10 * 60_000)).toBe(true);
    // What stays refused by them: a clock further ahead than the record is dated back, plus their minute.
    expect(takenBy102(CAPS_ISSUED_BACK_MS + 61_000)).toBe(false);
    expect(takenBy102(60 * 60_000)).toBe(false);
  });

  it("carries the chat's choice as a trailing element, and none on Automatic (WISP 100, a choice made while not live)", () => {
    const { link, aKeys, bKeys } = pair();
    const chosen = aKeys.seal(content({ choice: "iroh/1" }), 1).records;
    expect(bKeys.open(packetOf(aKeys, chosen)).choice).toBe("iroh/1");
    // The body grows by one element, which a reader from before (10 to 16 elements, the rest ignored) still opens.
    const body = JSON.parse(decryptInvite(link.mine, chosen[0].value))[0];
    expect(body).toHaveLength(11);
    expect(body[10]).toBe("iroh/1");
    // Automatic: the record is the one it was before the element existed.
    const automatic = aKeys.seal(content(), 2).records;
    expect(JSON.parse(decryptInvite(link.mine, automatic[0].value))[0]).toHaveLength(10);
    expect(bKeys.open(packetOf(aKeys, automatic))).not.toHaveProperty("choice");
  });

  it("cleans the contact's name as a nickname from any other source", () => {
    const { aKeys, bKeys } = pair();
    const named = (name: string) => bKeys.open(packetOf(aKeys, aKeys.seal(content({ name }), 1).records)).name;
    expect(named("Bank\u202eknab\u0085\u200b\nX\u0007")).toBe("BankknabX");
    expect(named("  Ada\u2066 Lovelace\u2069 "), "trimmed").toBe("Ada Lovelace");
    expect(named("\u{1f468}\u200d\u{1f469}"), "an emoji's zero-width joiner stays").toBe("\u{1f468}\u200d\u{1f469}");
    expect(named("\u202e\u200b\n"), "nothing visible left: no name shared").toBe("");
  });

  it("refuses out-of-bounds fields and the DHT listed as a transport", () => {
    const { aKeys, bKeys } = pair();
    const bad: Partial<CapsContent>[] = [
      { transports: ["dht/1"] }, { versions: [0] }, { capabilities: ["Not An Id"] }, { name: "é".repeat(33) },
      { versions: Array(9).fill(1) }, { descriptors: { "iroh/1": { id: "short" } } }, { choice: "dht/1" }, { choice: "Not An Id" },
    ];
    for (const over of bad)
      expect(() => bKeys.open(packetOf(aKeys, aKeys.seal(content({ ...over, extensions: [] }), 1).records)), JSON.stringify(over))
        .toThrow(expect.objectContaining({ reason: "format" }));
  });
});

describe("capability record: publishing and reading", () => {
  function exchange() {
    const packets = new Map<string, SignedPacket>();
    const transport = {
      publish: vi.fn(async (identity: { pubKeyZ32: string }, records: GhostRecord[]) => { packets.set(identity.pubKeyZ32, { pubKeyZ32: identity.pubKeyZ32, timestampMicros: 0n, records }); }),
      resolve: vi.fn(async (key: string) => packets.get(key) ?? null),
      describe: () => ({ protocol: "memory", relays: [] }),
    };
    return { packets, transport };
  }

  it("publishes at first start, again only when the content changes, when pinned, or an hour later", async () => {
    vi.useFakeTimers();
    const { link } = pair(), { transport } = exchange();
    let name = "Ada";
    const credentials: PairingCredentials = { seedB64: createIdentity().seedB64 };
    let saved: CapsState = emptyCapsState();
    const caps = new CapsExchange({ params: link.mine, credentials, transport, local: () => content({ name }), save: async s => { saved = s; } });
    caps.start(); await vi.advanceTimersByTimeAsync(0);
    expect(transport.publish).toHaveBeenCalledTimes(1);
    expect(saved.rev).toBe(1);
    await caps.update();
    expect(transport.publish, "nothing changed").toHaveBeenCalledTimes(1);
    name = "Ada L."; await caps.update();
    expect(transport.publish, "a change right after a publication waits for the spacing").toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS);
    expect(transport.publish).toHaveBeenCalledTimes(2);
    expect(saved.rev).toBe(2);
    credentials.peerKey = createIdentity().pubKeyZ32; await caps.update();
    expect(transport.publish, "sealed anew for the pinned contact").toHaveBeenCalledTimes(3);
    expect(saved.rev, "the same content keeps its revision").toBe(2);
    await vi.advanceTimersByTimeAsync(CAPS_REFRESH_MS + 1_000);
    expect(transport.publish, "hourly").toHaveBeenCalledTimes(4);
    expect((transport.publish.mock.lastCall as unknown[])[2]).toEqual({ background: true });
    await caps.stop();
    // An app start within the hour, with the same content: nothing goes out.
    const again = new CapsExchange({ params: link.mine, credentials, transport, local: () => content({ name }), state: saved, save: async s => { saved = s; } });
    again.start(); await vi.advanceTimersByTimeAsync(0);
    expect(transport.publish).toHaveBeenCalledTimes(4);
    await again.stop();
  });

  it("started late (once the chat's endpoints are up), reads a revision named meanwhile; stopped first, never starts", async () => {
    // Bug hunt r7a: the engine starts a saved contact's exchange once its native endpoints are up, not in the burst of a
    // restart. An envelope may name a newer record of the contact's before that; a chat may stop before it.
    vi.useFakeTimers();
    const { link } = pair(), { transport } = exchange();
    const credentials: PairingCredentials = { seedB64: createIdentity().seedB64, peerKey: createIdentity().pubKeyZ32 };
    const theirs = new CapsExchange({ params: link.invite, credentials: { seedB64: createIdentity().seedB64 }, transport, local: () => content({ name: "Bo" }), save: async () => {} });
    theirs.start(); await vi.advanceTimersByTimeAsync(0);
    const mine = new CapsExchange({ params: link.mine, credentials, transport, local: () => content(), save: async () => {},
      state: { ...emptyCapsState(), peer: { ...content(), rev: 0, issued: 0, author: "x", extensions: [] } } });
    mine.peerRev(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.resolve, "nothing while waiting to start").not.toHaveBeenCalled();
    mine.start(); await vi.advanceTimersByTimeAsync(0);
    expect(transport.resolve).toHaveBeenCalledTimes(1);
    await mine.stop(); await theirs.stop();
    const stopped = new CapsExchange({ params: link.mine, credentials, transport, local: () => content(), save: async () => {} });
    await stopped.stop();
    const before = transport.publish.mock.calls.length;
    stopped.start(); await vi.advanceTimersByTimeAsync(CAPS_REFRESH_MS);
    expect(transport.publish.mock.calls.length, "a start after its chat stopped does nothing").toBe(before);
  });

  it("says when a new revision went out (an envelope names it), not when the same content is sealed again", async () => {
    vi.useFakeTimers();
    const { link } = pair(), { transport } = exchange();
    let name = "Ada";
    const credentials: PairingCredentials = { seedB64: createIdentity().seedB64 };
    const published: number[] = [];
    const caps = new CapsExchange({ params: link.mine, credentials, transport, local: () => content({ name }), save: async () => {}, published: rev => published.push(rev) });
    caps.start(); await vi.advanceTimersByTimeAsync(0);
    expect(published).toEqual([1]);
    name = "Ada L."; await caps.update(); await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS);
    expect(published).toEqual([1, 2]);
    credentials.peerKey = createIdentity().pubKeyZ32; await caps.update();
    await vi.advanceTimersByTimeAsync(CAPS_REFRESH_MS + 1_000);
    expect(transport.publish, "sealed for the pin, then hourly").toHaveBeenCalledTimes(4);
    expect(published, "the same revision: nothing new to announce").toEqual([1, 2]);
    await caps.stop();
  });

  it("a change the relays' budget held back is not lost: it goes when the budget frees, under the same revision, and is announced then", async () => {
    vi.useFakeTimers();
    const { link } = pair(), { transport } = exchange();
    let name = "Ada", saved: CapsState = emptyCapsState();
    const published: number[] = [];
    const caps = new CapsExchange({ params: link.mine, credentials: { seedB64: createIdentity().seedB64 }, transport, local: () => content({ name }),
      save: async s => { saved = s; }, published: rev => published.push(rev) });
    caps.start(); await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS);
    expect(published).toEqual([1]);
    transport.publish.mockRejectedValueOnce(new DiscoveryBudgetError(15_000));
    name = "Ada L."; await caps.update().catch(() => {});
    expect(transport.publish).toHaveBeenCalledTimes(2);
    expect(saved, "saved before it went out, and not out").toMatchObject({ rev: 2, publishedAt: undefined });
    expect(published).toEqual([1]);
    // Not an hour later (the digest was saved before the publication): when the budget frees a request.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(transport.publish).toHaveBeenCalledTimes(3);
    expect(saved.rev, "the revision it was saved under").toBe(2);
    expect(saved.publishedAt).toBeDefined();
    expect(published).toEqual([1, 2]);
    await caps.stop();
  });

  it("seals and saves no record the relays' budget would refuse, and saves a revision not out yet only once however often it is tried", async () => {
    vi.useFakeTimers();
    const { link } = pair(), { transport } = exchange();
    // As `RelayTransport`: `publish` refuses what `publishHeld` says it would, after the record was sealed for it.
    let spent = true;
    const publish = transport.publish.getMockImplementation()!;
    transport.publish.mockImplementation(async (identity, records) => { if (spent) throw new DiscoveryBudgetError(30_000); await publish(identity, records); });
    const publishHeld = vi.fn(() => (spent ? new DiscoveryBudgetError(30_000) : null));
    const saves: CapsState[] = [];
    const caps = new CapsExchange({ params: link.mine, credentials: { seedB64: createIdentity().seedB64 }, transport: { ...transport, publishHeld },
      local: () => content(), save: async s => { saves.push(s); } });
    caps.start(); await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect.soft(transport.publish.mock.calls.length, "a record sealed for each refusal").toBe(0);
    expect.soft(saves.length, "the row saved for each refusal").toBe(0);

    // Where the check before cannot tell (a relay that refused it all the same): the row as it is, not again.
    publishHeld.mockReturnValue(null);
    const tried = transport.publish.mock.calls.length, saved = saves.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(transport.publish.mock.calls.length - tried).toBeGreaterThanOrEqual(9);
    expect.soft(saves.length - saved, "the same row saved again for each try").toBeLessThanOrEqual(1);

    spent = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(saves.at(-1)).toMatchObject({ rev: 1, publishedAt: expect.any(Number) });
    expect(saves.slice(0, -1).every(s => s.rev === 1 && s.publishedAt === undefined)).toBe(true);
    await caps.stop();
  });

  it("a first publication that fails at start is tried again a minute later", async () => {
    vi.useFakeTimers();
    const { link } = pair(), { transport } = exchange();
    transport.publish.mockRejectedValueOnce(new Error("Publish failed on every relay"));
    const caps = new CapsExchange({ params: link.mine, credentials: { seedB64: createIdentity().seedB64 }, transport, local: () => content(), save: async () => {} });
    caps.start(); await vi.advanceTimersByTimeAsync(0);
    expect(transport.publish).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.publish).toHaveBeenCalledTimes(2);
    await caps.stop();
  });

  it("reads the contact's record at pairing and on a newer revision, keeps the last good one, reports a forged one", async () => {
    vi.useFakeTimers();
    const { link, a, b } = pair(), { transport } = exchange();
    const aCreds: PairingCredentials = { seedB64: a.seedB64, peerKey: b.pubKeyZ32 }, bCreds: PairingCredentials = { seedB64: b.seedB64, peerKey: a.pubKeyZ32 };
    let aName = "Ada";
    const aSide = new CapsExchange({ params: link.mine, credentials: aCreds, transport, local: () => content({ name: aName }), save: async () => {} });
    const changed = vi.fn(), refused = vi.fn();
    const bSide = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => content({ name: "Bob" }), save: async () => {}, changed, refused });
    aSide.start(); await vi.advanceTimersByTimeAsync(0);
    bSide.start(); await vi.advanceTimersByTimeAsync(0);
    expect(bSide.peer).toMatchObject({ rev: 1, name: "Ada", author: a.pubKeyZ32 });
    expect(changed).toHaveBeenCalledTimes(1);
    const reads = transport.resolve.mock.calls.length;
    bSide.peerRev(1); await vi.advanceTimersByTimeAsync(0);
    expect(transport.resolve.mock.calls.length, "the known revision is not read again").toBe(reads);
    aName = "Ada L."; await aSide.update();
    await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS);
    bSide.peerRev(2); await vi.advanceTimersByTimeAsync(0);
    expect(bSide.peer).toMatchObject({ rev: 2, name: "Ada L." });
    // A copied invite publishes a record under A's address, signed by another key: refused, the last good one stays.
    const mallory = new CapsKeys(link.mine, createIdentity().seedB64);
    await transport.publish(mallory.identity, mallory.seal(content({ name: "Mallory" }), 50).records);
    // Named a moment after the last read: read once the spacing is up, not at once.
    const read = transport.resolve.mock.calls.length;
    bSide.peerRev(50); await vi.advanceTimersByTimeAsync(0);
    expect(transport.resolve.mock.calls.length).toBe(read);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(bSide.peer).toMatchObject({ rev: 2, name: "Ada L." });
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ reason: "author" }));
    await aSide.stop(); await bSide.stop();
  });

  it("reads again when the record read is older than the revision an envelope named, a few times at most", async () => {
    // A DHT read directly (Desktop, CLI: relay reads off) hands back the copy it already knows and looks the key up
    // behind it, and the lookup that answers first may predate the publication. One read per named revision left the
    // contact on the old record, with no Iroh or HyperDHT descriptors to dial, until an envelope minutes away.
    vi.useFakeTimers();
    const { link, a, b } = pair(), { packets, transport } = exchange();
    const aCreds: PairingCredentials = { seedB64: a.seedB64, peerKey: b.pubKeyZ32 }, bCreds: PairingCredentials = { seedB64: b.seedB64, peerKey: a.pubKeyZ32 };
    let aName = "Ada", stale: SignedPacket | undefined, staleReads = 0;
    // The DHT as a direct reader sees it: the copy it had, for the next `staleReads` reads after a publication.
    transport.publish.mockImplementation(async (identity: { pubKeyZ32: string }, records: GhostRecord[]) => {
      stale = packets.get(identity.pubKeyZ32);
      packets.set(identity.pubKeyZ32, { pubKeyZ32: identity.pubKeyZ32, timestampMicros: 0n, records });
    });
    transport.resolve.mockImplementation(async (key: string) => {
      if (stale?.pubKeyZ32 === key && staleReads > 0) { staleReads--; return stale; }
      return packets.get(key) ?? null;
    });
    const aSide = new CapsExchange({ params: link.mine, credentials: aCreds, transport, local: () => content({ name: aName }), save: async () => {} });
    const changed = vi.fn();
    const bSide = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => content({ name: "Bob" }), save: async () => {}, changed });
    aSide.start(); await vi.advanceTimersByTimeAsync(0);
    bSide.start(); await vi.advanceTimersByTimeAsync(0);
    expect(bSide.peer).toMatchObject({ rev: 1, name: "Ada" });

    aName = "Ada L."; await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS); await aSide.update();
    staleReads = 2;
    const reads = () => transport.resolve.mock.calls.filter(([key]) => key === a.pubKeyZ32 || key === aSide.address).length;
    const before = reads();
    bSide.peerRev(2); await vi.advanceTimersByTimeAsync(0);
    expect(bSide.peer, "the first read found the old copy").toMatchObject({ rev: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bSide.peer, "read again until the named revision came").toMatchObject({ rev: 2, name: "Ada L." });
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ rev: 2 }));
    const settled = reads();
    expect(settled - before).toBe(3);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads(), "nothing more once it has it").toBe(settled);

    // A revision named that never shows up: a few reads, then the next envelope's word.
    aName = "Ada Lovelace"; await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS); await aSide.update();
    staleReads = Infinity;
    bSide.peerRev(3); await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(bSide.peer).toMatchObject({ rev: 2 });
    expect(reads() - settled, "one read and five more").toBe(6);
    await aSide.stop(); await bSide.stop();
  });

  it("a native endpoint that came up after the record went out: published at once, and the contact reads it without an envelope", async () => {
    // Two Desktops (no WebRTC) pairing on the DHT: A's first record lists Iroh and HyperDHT with no descriptor yet (its
    // endpoints were starting), B reads it once, and neither could dial the other. The revision with the descriptors
    // waited 30 s for the spacing, and B read the record again only when an envelope named it.
    vi.useFakeTimers();
    const { link, a, b } = pair(), { transport } = exchange();
    const aCreds: PairingCredentials = { seedB64: a.seedB64, peerKey: b.pubKeyZ32 }, bCreds: PairingCredentials = { seedB64: b.seedB64, peerKey: a.pubKeyZ32 };
    let aContent = content({ descriptors: {} });
    const bContent = content();
    const published: number[] = [];
    const aSide = new CapsExchange({ params: link.mine, credentials: aCreds, transport, local: () => aContent, save: async () => {}, published: rev => published.push(rev) });
    const changed = vi.fn();
    const bSide = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => bContent, save: async () => {}, changed });
    aSide.start(); await vi.advanceTimersByTimeAsync(0);
    bSide.start(); await vi.advanceTimersByTimeAsync(0);
    expect(bSide.peer).toMatchObject({ rev: 1, descriptors: {} });

    // A's endpoints are up three seconds later: out at once, not 30 s on.
    await vi.advanceTimersByTimeAsync(3_000);
    aContent = content();
    await aSide.update();
    expect(published).toEqual([1, 2]);
    // B hears of it from no envelope: its next read of the record, seconds on, has the descriptors.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bSide.peer).toMatchObject({ rev: 2, descriptors: { "iroh/1": expect.anything(), "hyperdht/1": expect.anything() } });
    expect(changed).toHaveBeenCalledTimes(2);

    // Any other change right after still waits for the spacing.
    aContent = content({ name: "Ada L." });
    await aSide.update();
    expect(published).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS);
    expect(published).toEqual([1, 2, 3]);
    await aSide.stop(); await bSide.stop();
  });

  it("a contact's native transport listed without a descriptor is read again a few times, only by a side that runs it", async () => {
    vi.useFakeTimers();
    const { link, a, b } = pair(), { transport } = exchange();
    const aCreds: PairingCredentials = { seedB64: a.seedB64, peerKey: b.pubKeyZ32 }, bCreds: PairingCredentials = { seedB64: b.seedB64, peerKey: a.pubKeyZ32 };
    const aSide = new CapsExchange({ params: link.mine, credentials: aCreds, transport, local: () => content({ descriptors: {} }), save: async () => {} });
    aSide.start(); await vi.advanceTimersByTimeAsync(0);
    const reads = () => transport.resolve.mock.calls.filter(([key]) => key === aSide.address).length;
    // A browser with no native endpoint of its own: nothing to dial with, no reason to read again.
    const web = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => content({ transports: ["webrtc/1"], descriptors: {} }), save: async () => {} });
    web.start(); await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads()).toBe(1);
    await web.stop();
    // A Desktop: five reads more (three in its first 7 s), then it waits for an envelope.
    const desktop = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => content(), save: async () => {} });
    desktop.start(); await vi.advanceTimersByTimeAsync(10 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(1 + 1 + 5);
    await desktop.stop();
    // A Desktop whose own endpoints come up after it read the record: it reads again from then on.
    let mine = content({ descriptors: {} });
    const late = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => mine, save: async () => {} });
    late.start(); await vi.advanceTimersByTimeAsync(60_000);
    expect(reads()).toBe(7 + 1);
    mine = content(); await late.update(); await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads()).toBe(8 + 5);
    await late.stop(); await aSide.stop();
  });

  it("a contact's record with no descriptor yet is read again within seconds: its next revision has them", async () => {
    // Two Desktops DHT direct with Iroh's relay out of reach: each first record lists Iroh and HyperDHT with no descriptor
    // (the endpoints were starting), the next one, a second or two on, has them. Read again 5 s and then 20 s after, the
    // pair went live 11 to 28 s after the chats opened; now it is 1, 3 and 7 s.
    vi.useFakeTimers();
    const { link, a, b } = pair(), { transport } = exchange();
    const aCreds: PairingCredentials = { seedB64: a.seedB64, peerKey: b.pubKeyZ32 }, bCreds: PairingCredentials = { seedB64: b.seedB64, peerKey: a.pubKeyZ32 };
    let aContent = content({ descriptors: {} });
    const aSide = new CapsExchange({ params: link.mine, credentials: aCreds, transport, local: () => aContent, save: async () => {} });
    const bSide = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => content(), save: async () => {} });
    aSide.start(); await vi.advanceTimersByTimeAsync(0);
    bSide.start(); await vi.advanceTimersByTimeAsync(0);
    expect(bSide.peer).toMatchObject({ rev: 1, descriptors: {} });
    await vi.advanceTimersByTimeAsync(1_500);
    aContent = content(); await aSide.update();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(bSide.peer, "3.5 s after its first read").toMatchObject({ rev: 2, descriptors: { "iroh/1": expect.anything(), "hyperdht/1": expect.anything() } });
    await aSide.stop(); await bSide.stop();
  });

  it("reads the contact's record as soon as it is asked for, not after this side's own record's put ends", async () => {
    // Bug hunt dht-direct-pairing: on the Mainline DHT a put takes 1.15-2.3 s; a read of the contact's record (another
    // key) queued behind it held the first dial back by a put or two on each side. Here a put takes 2.2 s, a read 0.3 s.
    vi.useFakeTimers();
    const { link, a, b } = pair();
    const packets = new Map<string, SignedPacket>(), reads: number[] = [];
    const transport = {
      publish: vi.fn(async (identity: { pubKeyZ32: string }, records: GhostRecord[]) => {
        await new Promise(r => setTimeout(r, 2_200));
        packets.set(identity.pubKeyZ32, { pubKeyZ32: identity.pubKeyZ32, timestampMicros: 0n, records });
      }),
      resolve: vi.fn(async (key: string) => { reads.push(Date.now()); await new Promise(r => setTimeout(r, 300)); return packets.get(key) ?? null; }),
      describe: () => ({ protocol: "memory", relays: [] }),
    };
    // The inviter's record is out already (it went as the invite was made).
    const inviter = new CapsKeys(link.mine, a.seedB64);
    packets.set(inviter.identity.pubKeyZ32, packetOf(inviter, inviter.seal(content({ name: "Ada" }), 1).records));
    // The joiner starts with nobody pinned: its record goes out at once.
    const credentials: PairingCredentials = { seedB64: b.seedB64 }, changed = vi.fn();
    let saved: CapsState = emptyCapsState();
    const caps = new CapsExchange({ params: link.invite, credentials, transport, local: () => content({ name: "Bob" }), save: async s => { saved = s; }, changed });
    const t0 = Date.now();
    caps.start(); await vi.advanceTimersByTimeAsync(100);
    expect(transport.publish).toHaveBeenCalledTimes(1);
    // It pins the inviter, whose envelope names revision 1 of its record, and seals its own anew for it.
    credentials.peerKey = a.pubKeyZ32;
    void caps.update(); caps.peerRev(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(reads.map(t => t - t0), "the read starts at the ask").toEqual([100]);
    expect(changed, "the inviter's record is known 0.3 s later").toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(transport.publish, "the reseal for the pin still goes out").toHaveBeenCalledTimes(2);
    expect(saved, "both saves kept: the contact's record and this side's publication").toMatchObject({ rev: 1, sealedFor: a.pubKeyZ32, publishedAt: expect.any(Number), peer: { rev: 1, name: "Ada" } });
    await caps.stop();
  });

  it("a revision an envelope names is a hint: a few background reads a minute however high it goes, a real one still read in seconds", async () => {
    // A contact's envelope every 4 s (a DHT-only chat's pace) naming a revision never published: one read per envelope,
    // and the read-again chain started over for each higher number, made 15 reads a minute (the same number named) or
    // 45 (a higher one each time), on the budget of the chats on screen.
    vi.useFakeTimers();
    for (const naming of ["fixed", "rising"] as const) {
      const { link, a, b } = pair(), { transport } = exchange();
      const aCreds: PairingCredentials = { seedB64: a.seedB64, peerKey: b.pubKeyZ32 }, bCreds: PairingCredentials = { seedB64: b.seedB64, peerKey: a.pubKeyZ32 };
      let aName = "Ada";
      const aSide = new CapsExchange({ params: link.mine, credentials: aCreds, transport, local: () => content({ name: aName }), save: async () => {} });
      const bSide = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => content({ name: "Bob" }), save: async () => {} });
      aSide.start(); await vi.advanceTimersByTimeAsync(0);
      bSide.start(); await vi.advanceTimersByTimeAsync(60_000);
      expect(bSide.peer).toMatchObject({ rev: 1 });
      const calls = () => transport.resolve.mock.calls.filter(([key]) => key === aSide.address);
      const before = calls().length;
      let named = 2;
      for (let t = 0; t < 10 * 60_000; t += 4_000) {
        bSide.peerRev(naming === "rising" ? named++ : named);
        await vi.advanceTimersByTimeAsync(4_000);
      }
      const hinted = calls().slice(before);
      // One read per spacing (15 s), and the read-again chain once: 40 + 6 in ten minutes at most. Only that first chase
      // is on the chats' budget; every other read is upkeep.
      expect(hinted.length, `${naming}: reads in 10 min`).toBeLessThanOrEqual(46);
      expect(hinted.filter(call => !((call as unknown[])[1] as { background?: boolean } | undefined)?.background).length, `${naming}: on the chats' budget`).toBeLessThanOrEqual(6);

      // The contact really publishes: read within the spacing, and the read-again chain is there for it again.
      aName = "Ada L."; await aSide.update();
      const out = aSide.rev;
      bSide.peerRev(out);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(bSide.peer, `${naming}: a real revision is read`).toMatchObject({ rev: out, name: "Ada L." });
      await aSide.stop(); await bSide.stop();
    }
  });

  it("a revision named after the read-again chain ran out is still read, while a link signals and the relays hold background reads", async () => {
    // Two browsers with WebRTC blocked, B's Iroh not running: B's record lists Iroh with no descriptor, so A spends its
    // read-again chain on it at pairing. B's Iroh starts later and its envelope names the record with the descriptor,
    // which is not out yet. Read as background upkeep, with no chain left, A got the old copy (the relays answer a held
    // background read with what they know) and never read again: the chat never went live on Iroh.
    vi.useFakeTimers();
    const { link, a, b } = pair(), { packets, transport } = exchange();
    const aCreds: PairingCredentials = { seedB64: a.seedB64, peerKey: b.pubKeyZ32 }, bCreds: PairingCredentials = { seedB64: b.seedB64, peerKey: a.pubKeyZ32 };
    let bContent = content({ descriptors: {} }), signaling = false, stale: SignedPacket | undefined, staleReads = 0;
    transport.publish.mockImplementation(async (identity: { pubKeyZ32: string }, records: GhostRecord[]) => {
      stale = packets.get(identity.pubKeyZ32);
      packets.set(identity.pubKeyZ32, { pubKeyZ32: identity.pubKeyZ32, timestampMicros: 0n, records });
    });
    transport.resolve.mockImplementation(async (key: string, options?: { background?: boolean }) => {
      if (stale?.pubKeyZ32 === key && (staleReads > 0 || (signaling && options?.background))) { staleReads = Math.max(0, staleReads - 1); return stale; }
      return packets.get(key) ?? null;
    });
    const bSide = new CapsExchange({ params: link.invite, credentials: bCreds, transport, local: () => bContent, save: async () => {} });
    const aSide = new CapsExchange({ params: link.mine, credentials: aCreds, transport, local: () => content(), save: async () => {} });
    bSide.start(); await vi.advanceTimersByTimeAsync(0);
    aSide.start(); await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(aSide.peer).toMatchObject({ rev: 1, descriptors: {} });

    signaling = true;
    bContent = content(); await bSide.update();
    staleReads = 1;
    aSide.peerRev(bSide.rev);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(aSide.peer, "B's descriptors, within the spacing and a read again").toMatchObject({ rev: 2, descriptors: { "iroh/1": expect.anything(), "hyperdht/1": expect.anything() } });
    await aSide.stop(); await bSide.stop();
  });

  it("merges reads asked for close together", async () => {
    vi.useFakeTimers();
    const { link, a, b } = pair(), { transport } = exchange();
    const side = new CapsExchange({ params: link.invite, credentials: { seedB64: b.seedB64, peerKey: a.pubKeyZ32 }, transport, local: () => content(), save: async () => {} });
    side.start(); await vi.advanceTimersByTimeAsync(0);
    const reads = transport.resolve.mock.calls.length;
    side.refresh(); side.refresh(); side.refresh();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(transport.resolve.mock.calls.length - reads).toBe(1);
    await side.stop();
  });
});

/** The invite-derived key both sides of a link derive the same way. */
function inviteKeyOf(params: LinkParams): Uint8Array {
  const from = identityFromSeedB64(params.seedB64).pubKeyZ32;
  const context = JSON.stringify(["ghostly-caps/1", [from, params.peerPubKeyZ32].sort()]);
  return hkdf(sha256, fromBase64Url(params.encKeyB64), utf8Encode(context), utf8Encode("envelope"), 32);
}
const decryptInvite = (params: LinkParams, value: string) => decrypt(value, inviteKeyOf(params));
