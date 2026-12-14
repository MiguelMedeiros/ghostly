import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { didDhtDocument, didDhtKey, encodeDidDhtPacket, openDidDhtPayload, toBase64Url } from "@ghostly/core";
import { STORES, store, transact, wrap } from "../src/shared/idb";
import { DID_CLOSE_WAIT_MS, DID_REPUBLISH_MS, ProfileDid, type ProfileDidHost } from "../src/engine/did";
// covers: did.dht.profile, did.dht.public-links

// Counted, not replaced: the real encoder still runs.
vi.mock("@ghostly/core", async importOriginal => {
  const real = await importOriginal<typeof import("@ghostly/core")>();
  return { ...real, encodeDidDhtPacket: vi.fn(real.encodeDidDhtPacket) };
});

// The seed is sealed with a 600k-iteration PBKDF2 key; a cheap reversible seal keeps these tests fast.
vi.mock("../src/engine/paymentAdapters/persistence", async importOriginal => {
  const real = await importOriginal<typeof import("../src/engine/paymentAdapters/persistence")>();
  const mix = (bytes: Uint8Array, password: string) => bytes.map((b, i) => b ^ password.charCodeAt(i % password.length));
  return {
    ...real,
    sealSeed: async (seed: string, password: string) => ({ version: 1, salt: [], iv: [], ciphertext: [...mix(new TextEncoder().encode(seed), password)] }),
    unsealSeed: async (sealed: { ciphertext: number[] }, password: string) => new TextDecoder().decode(mix(new Uint8Array(sealed.ciphertext), password)),
  };
});

/** A profile with identities (id → URI when listable) and a Pkarr that records every put. */
function world() {
  const state = {
    online: true,
    fail: null as Error | null,
    /** A put that a relay keeps but answers only at the timeout: stored, then thrown. */
    keptThenFail: null as Error | null,
    identities: new Map<string, string | null>([["nostr-1", "nostr:npub1abc"], ["domain-1", "https://example.com"], ["ssh-1", null]]),
    /** id → when it expires (ms); none: never. */
    expires: new Map<string, number>(),
    puts: [] as { key: string; payload: Uint8Array }[],
    emits: 0,
  };
  const host: ProfileDidHost = {
    online: () => state.online,
    emit: () => { state.emits++; },
    listable: () => new Map([...state.identities].filter((e): e is [string, string] => !!e[1] && (state.expires.get(e[0]) ?? Infinity) > Date.now())),
    expiresAt: id => state.expires.get(id),
    proofIds: () => [...state.identities.keys()],
    publish: async (key, payload) => {
      if (state.fail) throw state.fail;
      state.puts.push({ key, payload });
      if (state.keptThenFail) throw state.keptThenFail;
    },
  };
  return { state, make: () => new ProfileDid(host) };
}

const stored = async () => wrap<Record<string, unknown> | undefined>((await store(STORES.settings, "readonly")).get("profileDid"));
const opened = (did: ProfileDid, payload: Uint8Array) => openDidDhtPayload(did.id, payload);

beforeEach(async () => {
  await transact([STORES.settings], stores => { stores[STORES.settings].delete("profileDid"); });
});
afterEach(() => { vi.useRealTimers(); });

describe("the profile's did:dht", () => {
  it("has a key of its own, made once and kept sealed", async () => {
    const { make } = world();
    const did = make();
    await did.load();
    expect(did.id).toMatch(/^did:dht:[a-z0-9]{52}$/);
    expect(() => didDhtKey(did.id)).not.toThrow();

    const again = make();
    await again.load();
    expect(again.id).toBe(did.id);
    const record = await stored();
    expect(record).toMatchObject({ listed: [], seed: { sealed: { version: 1 } } });
    expect(JSON.stringify(record)).not.toContain("seedB64");
  });

  it("publishes the identity key alone by default: no service, no alsoKnownAs", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    await did.publishNow();
    expect(state.puts).toHaveLength(1);
    expect(state.puts[0].key).toBe(didDhtKey(did.id).z32);
    const { document, seq } = opened(did, state.puts[0].payload);
    expect(document).toEqual(didDhtDocument(didDhtKey(did.id).publicKey));
    // did:dht sequence numbers are seconds.
    expect(Math.abs(Number(seq) - Date.now() / 1000)).toBeLessThan(5);
    expect(did.view()).toMatchObject({ id: did.id, listed: [], alsoKnownAs: [], upToDate: true, published: { versionId: String(seq) } });
  });

  it("encodes the document once across engine states, and again when what it lists changes", async () => {
    const { state } = world();
    const listable = vi.fn(() => new Map([...state.identities].filter((e): e is [string, string] => !!e[1])));
    const did = new ProfileDid({ online: () => true, emit: () => {}, listable, proofIds: () => [...state.identities.keys()], publish: async () => {} });
    await did.load();
    await did.publishNow();
    const encoded = vi.mocked(encodeDidDhtPacket);
    encoded.mockClear();
    for (let i = 0; i < 100; i++) expect(did.view()?.upToDate).toBe(true);
    expect(encoded.mock.calls.length).toBeLessThanOrEqual(1);

    await did.setListed({ id: "nostr-1", listed: true });
    encoded.mockClear(); listable.mockClear();
    for (let i = 0; i < 100; i++) expect(did.view()).toMatchObject({ alsoKnownAs: ["nostr:npub1abc"], upToDate: false });
    expect(encoded.mock.calls.length).toBeLessThanOrEqual(1);
    expect(listable).toHaveBeenCalledTimes(100);

    // The proof expires: its URI leaves the document with no call to the DID, and the view says so at once.
    state.identities.delete("nostr-1");
    await did.publishNow();
    expect(did.view()).toMatchObject({ alsoKnownAs: [], upToDate: true });
  });

  it("ends with a newer packet reading deactivated when the profile's data is cleared, and only if it was ever published", async () => {
    const { make, state } = world();
    const never = make();
    await never.load();
    await never.deactivate();
    expect(state.puts, "nothing to take back").toHaveLength(0);

    const did = make();
    await did.load();
    await did.publishNow();
    const before = opened(did, state.puts[0].payload).seq;
    await did.deactivate();
    expect(state.puts).toHaveLength(2);
    expect(state.puts[1].key).toBe(didDhtKey(did.id).z32);
    const ended = opened(did, state.puts[1].payload);
    expect(ended.deactivated).toBe(true);
    expect(ended.seq > before).toBe(true);
  });

  it("puts the same signed packet again while the document is unchanged, across a restart too", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    await did.publishNow();
    await did.publishNow();
    const restarted = make();
    await restarted.load();
    await restarted.publishNow();
    expect(state.puts).toHaveLength(3);
    expect(toBase64Url(state.puts[1].payload)).toBe(toBase64Url(state.puts[0].payload));
    expect(toBase64Url(state.puts[2].payload)).toBe(toBase64Url(state.puts[0].payload));
  });

  it("lists only the identities the person chooses, in order, and takes them out again", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    await did.publishNow();
    await did.setListed({ id: "domain-1", listed: true });
    await did.setListed({ id: "nostr-1", listed: true });
    await did.publishNow();
    const listed = opened(did, state.puts.at(-1)!.payload);
    expect(listed.document.alsoKnownAs).toEqual(["https://example.com", "nostr:npub1abc"]);
    expect(listed.seq).toBeGreaterThan(opened(did, state.puts[0].payload).seq);
    expect(did.view()).toMatchObject({ listed: ["domain-1", "nostr-1"], alsoKnownAs: ["https://example.com", "nostr:npub1abc"], upToDate: true });

    await did.setListed({ id: "domain-1", listed: false });
    expect(did.view()?.upToDate).toBe(false);
    await did.publishNow();
    expect(opened(did, state.puts.at(-1)!.payload).document.alsoKnownAs).toEqual(["nostr:npub1abc"]);
  });

  it("refuses an identity it cannot list, and one more than the packet holds", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    await expect(did.setListed({ id: "ssh-1", listed: true })).rejects.toThrow("cannot be listed");
    await expect(did.setListed({ id: "nope", listed: true })).rejects.toThrow("cannot be listed");
    for (let i = 0; i < 30; i++) state.identities.set(`domain-${i}`, `https://identity-number-${i}.example.com`);
    let refused: Error | undefined;
    for (let i = 0; i < 30 && !refused; i++) await did.setListed({ id: `domain-${i}`, listed: true }).catch((e: Error) => { refused = e; });
    expect(refused?.message).toMatch(/no room for another identity/);
    expect(did.view()!.listed.length).toBeGreaterThan(10);
  });

  it("drops an identity that was removed, and leaves out one that expired", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    await did.setListed({ id: "domain-1", listed: true });
    await did.setListed({ id: "nostr-1", listed: true });
    await did.publishNow();

    // Expired (no longer listable): still chosen, not in the document.
    state.identities.set("nostr-1", null);
    expect(did.view()).toMatchObject({ listed: ["domain-1", "nostr-1"], alsoKnownAs: ["https://example.com"], upToDate: false });
    // Removed from the profile: forgotten.
    state.identities.delete("domain-1");
    did.changed();
    await vi.waitFor(async () => expect((await stored())?.listed).toEqual(["nostr-1"]));
    await did.publishNow();
    expect(opened(did, state.puts.at(-1)!.payload).document.alsoKnownAs).toBeUndefined();
  });

  it("publishes nothing offline, and says why a publish failed", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    state.online = false;
    await did.publishNow();
    expect(state.puts).toHaveLength(0);
    expect(did.view()?.published).toBeUndefined();

    state.online = true;
    state.fail = new Error("Publish failed on every relay");
    await did.publishNow();
    expect(did.view()).toMatchObject({ error: "Publish failed on every relay", upToDate: false });
    state.fail = null;
    await did.publishNow();
    expect(did.view()?.error).toBeUndefined();
  });

  it("signs a document taken back after a publish that failed but was kept past that publish, across a restart too", async () => {
    for (const restart of [false, true]) {
      await transact([STORES.settings], stores => { stores[STORES.settings].delete("profileDid"); });
      const { make, state } = world();
      let did = make();
      await did.load();
      await did.publishNow();
      const first = opened(did, state.puts[0].payload).seq;

      // Listed: a relay keeps the packet but the publish times out, so it is never saved as published.
      await did.setListed({ id: "domain-1", listed: true });
      state.keptThenFail = new Error("timed out");
      await did.publishNow();
      state.keptThenFail = null;
      const kept = opened(did, state.puts.at(-1)!.payload);
      expect(kept.document.alsoKnownAs).toEqual(["https://example.com"]);
      expect(kept.seq).toBeGreaterThan(first);

      if (restart) { did.stop(); did = make(); await did.load(); }
      // Taken out again: the document is the first one, but the first packet is older than the one kept.
      await did.setListed({ id: "domain-1", listed: false });
      await did.publishNow();
      await did.publishNow();
      for (const put of state.puts.slice(-2)) {
        const out = opened(did, put.payload);
        expect(out.document.alsoKnownAs, `restart: ${restart}`).toBeUndefined();
        expect(out.seq, `restart: ${restart}`).toBeGreaterThan(kept.seq);
      }
      expect(did.view()).toMatchObject({ alsoKnownAs: [], upToDate: true });
      did.stop();
    }
  });

  it("publishes soon after start, again every hour, and shortly after a change", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { make, state } = world();
    const did = make();
    await did.load();
    did.start();
    await vi.advanceTimersByTimeAsync(20_000);
    // A newly signed packet goes out once its seq is saved: that transaction ends on a real task, not a faked timer.
    await vi.waitFor(() => expect(state.puts).toHaveLength(1));
    // The hour counts from the publish's record being saved: its transaction ends on a real task, not a faked timer.
    await vi.waitFor(() => expect(did.view()?.published).toBeDefined());
    await vi.advanceTimersByTimeAsync(DID_REPUBLISH_MS);
    expect(state.puts).toHaveLength(2);
    await did.setListed({ id: "domain-1", listed: true });
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => expect(state.puts).toHaveLength(3));
    expect(opened(did, state.puts[2].payload).document.alsoKnownAs).toEqual(["https://example.com"]);
    did.stop();
    await vi.advanceTimersByTimeAsync(2 * DID_REPUBLISH_MS);
    expect(state.puts).toHaveLength(3);
  });

  it("takes a listed identity out of the published document when it expires, not at the next hourly put", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { make, state } = world();
    state.expires.set("nostr-1", Date.now() + 60_000);
    const did = make();
    await did.load();
    did.start();
    await did.setListed({ id: "nostr-1", listed: true });
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(state.puts).toHaveLength(1));
    expect(opened(did, state.puts[0].payload).document.alsoKnownAs).toEqual(["nostr:npub1abc"]);
    await vi.waitFor(() => expect(did.view()?.upToDate).toBe(true));

    // Nothing emits as it expires: the DID itself notices.
    await vi.advanceTimersByTimeAsync(45_000);
    await vi.waitFor(() => expect(state.puts).toHaveLength(2));
    expect(opened(did, state.puts[1].payload).document.alsoKnownAs).toBeUndefined();
    await vi.waitFor(() => expect(did.view()).toMatchObject({ listed: ["nostr-1"], alsoKnownAs: [], upToDate: true }));
    did.stop();
  });

  it("publishes a listing changed within its last 2 s when it closes, as a CLI one-shot ends; nothing when none changed", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    did.start();
    await did.publishNow();
    await did.setListed({ id: "domain-1", listed: true });
    await did.close();
    expect(state.puts).toHaveLength(2);
    expect(opened(did, state.puts[1].payload).document.alsoKnownAs).toEqual(["https://example.com"]);

    // The next run (a one-shot `identity remove` of the listed proof): the proof leaves the document before it ends.
    const removing = make();
    await removing.load();
    removing.start();
    state.identities.delete("domain-1");
    removing.changed();
    await removing.close();
    expect(state.puts).toHaveLength(3);
    expect(opened(removing, state.puts[2].payload).document.alsoKnownAs).toBeUndefined();
    await vi.waitFor(async () => expect((await stored())?.listed).toEqual([]));

    // A run that changed nothing puts nothing on the relays as it ends, even with an expired proof's document not out.
    const idle = make();
    await idle.load();
    idle.start();
    state.identities.set("nostr-1", null);
    idle.changed();
    await idle.close();
    expect(state.puts).toHaveLength(3);
  });

  it("keeps every switch flipped while another change is being saved: a second switch, a publish landing, a removed proof dropped", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    await Promise.all([did.setListed({ id: "nostr-1", listed: true }), did.setListed({ id: "domain-1", listed: true })]);
    expect(did.view()?.listed).toEqual(["nostr-1", "domain-1"]);
    await did.setListed({ id: "nostr-1", listed: false });

    // The relay answers while the switch's save is on its way: the publish's save keeps the switch.
    const host = (did as unknown as { host: ProfileDidHost }).host;
    const put = host.publish;
    let land!: () => void;
    host.publish = (key, payload) => new Promise<void>(resolve => { land = () => { state.puts.push({ key, payload }); resolve(); }; });
    const publishing = did.publishNow();
    await vi.waitFor(() => expect(land).toBeDefined());
    host.publish = put;
    const flipped = did.setListed({ id: "nostr-1", listed: true });
    land();
    await Promise.all([publishing, flipped]);
    expect(did.view()?.listed).toEqual(["domain-1", "nostr-1"]);
    await did.publishNow();
    expect(opened(did, state.puts.at(-1)!.payload).document.alsoKnownAs).toEqual(["https://example.com", "nostr:npub1abc"]);

    // A proof removed while a switch is being saved: the removed one leaves, the switch stays.
    state.identities.set("ssh-2", "https://github.com/octocat");
    const removed = did.setListed({ id: "ssh-2", listed: true });
    state.identities.delete("domain-1");
    did.changed();
    await removed;
    await did.close();
    expect(did.view()?.listed).toEqual(["nostr-1", "ssh-2"]);
    expect((await stored())?.listed).toEqual(["nostr-1", "ssh-2"]);
  });

  it("closes once a listing changed during a publish on its way is out too, not with the older document last", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    did.start();
    const host = (did as unknown as { host: ProfileDidHost }).host;
    // A slow background publish (the network back, the 2 s timer) of the document before the change.
    let land!: () => void;
    host.publish = (key, payload) => new Promise<void>(resolve => { land = () => { state.puts.push({ key, payload }); resolve(); }; });
    void did.publishNow();
    await new Promise(r => setTimeout(r, 20));
    host.publish = async (key, payload) => { await new Promise(r => setTimeout(r, 50)); state.puts.push({ key, payload }); };
    await did.setListed({ id: "nostr-1", listed: true });
    const closed = did.close();
    await new Promise(r => setTimeout(r, 20));
    land();
    await closed;
    expect(state.puts).toHaveLength(2);
    expect(opened(did, state.puts[0].payload).document.alsoKnownAs).toBeUndefined();
    expect(opened(did, state.puts[1].payload).document.alsoKnownAs).toEqual(["nostr:npub1abc"]);
    // Nothing goes after the close.
    await new Promise(r => setTimeout(r, 100));
    expect(state.puts).toHaveLength(2);
  });

  it("closes at once with nothing due, even with a publish on its way that never lands; a due one at its own pace", async () => {
    const { make, state } = world();
    const did = make();
    await did.load();
    did.start();
    const host = (did as unknown as { host: ProfileDidHost }).host;
    const publish = host.publish;
    host.publish = () => new Promise<void>(() => {});
    void did.publishNow();
    await new Promise(r => setTimeout(r, 20));
    let started = performance.now();
    await did.close();
    expect(performance.now() - started).toBeLessThan(1_000);

    host.publish = publish;
    const next = make();
    await next.load();
    next.start();
    await next.setListed({ id: "domain-1", listed: true });
    started = performance.now();
    await next.close();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(state.puts).toHaveLength(1);
    expect(opened(next, state.puts[0].payload).document.alsoKnownAs).toEqual(["https://example.com"]);
  });

  it("closes within its bound when the publishes never land, and does not throw when one fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { make, state } = world();
    const did = make();
    await did.load();
    did.start();
    const host = (did as unknown as { host: ProfileDidHost }).host;
    const publish = host.publish;
    host.publish = () => new Promise<void>(() => {});
    void did.publishNow();
    await vi.advanceTimersByTimeAsync(10);
    await did.setListed({ id: "nostr-1", listed: true });
    let ended = false;
    const closed = did.close().then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(DID_CLOSE_WAIT_MS - 1);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closed;
    expect(ended).toBe(true);
    vi.useRealTimers();
    host.publish = publish;

    // The listing is still due in the next run, whose publish fails: the close ends all the same, the error said.
    const next = make();
    await next.load();
    next.start();
    await next.setListed({ id: "domain-1", listed: true });
    state.fail = new Error("relays down");
    await expect(next.close()).resolves.toBeUndefined();
    expect(next.view()?.error).toBe("relays down");
    expect(state.puts).toHaveLength(0);
  });

  it("tries a failed publish again after a few minutes, not an hour", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { make, state } = world();
    state.fail = new Error("offline");
    const did = make();
    await did.load();
    did.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(did.view()?.error).toBe("offline"));
    state.fail = null;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => expect(state.puts).toHaveLength(1));
    did.stop();
  });

  it("tries a publish that failed as the network came back again after a few minutes, not at the next hourly one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { make, state } = world();
    state.online = false;
    const did = make();
    await did.load();
    did.start();
    await did.setListed({ id: "nostr-1", listed: true });
    // The timer's run offline publishes nothing and waits an hour.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state.puts).toHaveLength(0);

    // The network comes back (the engine publishes at once) and the relays refuse that one.
    state.online = true;
    state.fail = new Error("relay down");
    await did.publishNow().catch(() => {});
    expect(did.view()?.error).toBe("relay down");
    state.fail = null;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => expect(state.puts).toHaveLength(1));
    expect(opened(did, state.puts[0].payload).document.alsoKnownAs).toEqual(["nostr:npub1abc"]);
    await vi.waitFor(() => expect(did.view()).toMatchObject({ upToDate: true }));
    expect(did.view()?.error).toBeUndefined();
    did.stop();
  });

  it("keeps a change made while a publish was on its way due in 2 s, not an hour", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state } = world();
    let release = () => {};
    const puts: Uint8Array[] = [];
    const did = new ProfileDid({
      online: () => true, emit: () => {}, proofIds: () => [...state.identities.keys()],
      listable: () => new Map([...state.identities].filter((e): e is [string, string] => !!e[1])),
      publish: async (_key, payload) => { puts.push(payload); if (puts.length === 1) await new Promise<void>(resolve => { release = resolve; }); },
    });
    await did.load();
    did.start();
    const first = did.publishNow();
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    await did.setListed({ id: "domain-1", listed: true });
    release();
    await first;
    await vi.waitFor(() => expect(did.view()?.published).toBeDefined());
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    expect(opened(did, puts[1]).document.alsoKnownAs).toEqual(["https://example.com"]);
    did.stop();
  });
});
