import "fake-indexeddb/auto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { IdentityDisplay } from "@ghostly/core";
import { NostrSocial, effectiveNostrSettings, type NostrSocialHost } from "../src/engine/nostrSocial";
import type { NostrContactCache, NostrSocialSettings } from "../src/nostr/types";
import { nodeSocket, TestNostrRelay } from "./helpers/nostrRelay";
// covers: nostr.social.profile, nostr.social.follows, nostr.social.notes, nostr.social.no-proof, nostr.social.publish

const now = Math.floor(Date.now() / 1000);
const alice = generateSecretKey(), bob = generateSecretKey(), carol = generateSecretKey();
const A = getPublicKey(alice), B = getPublicKey(bob), C = getPublicKey(carol);

/** Bob's engine: Alice is a contact who shared a Nostr proof (unless `verified` says otherwise), Bob's own key is B. */
function bobsEngine(relay: TestNostrRelay, options: { settings?: Partial<NostrSocialSettings>; verified?: string[]; own?: string[]; online?: boolean; clock?: () => number } = {}) {
  const contacts: Record<string, Record<string, NostrContactCache>> = {};
  const displays: { linkId: string; subject: string; display: IdentityDisplay }[] = [];
  const state = { settings: { relays: [relay.url], autoLoadProfiles: false, publish: false, ...options.settings } as NostrSocialSettings, verified: options.verified ?? [A], own: options.own ?? [B], online: options.online ?? true };
  const host: NostrSocialHost = {
    settings: () => state.settings,
    online: () => state.online,
    emit: vi.fn(),
    ownSubjects: () => state.own,
    contactSubjects: linkId => linkId === "chat" ? state.verified : [],
    linkIds: () => ["chat"],
    readContacts: linkId => contacts[linkId],
    writeContacts: async (linkId, cache) => { contacts[linkId] = cache; },
    setDisplay: async (linkId, subject, display) => { displays.push({ linkId, subject, display }); },
    makeSocket: nodeSocket,
    now: options.clock,
  };
  const engine = new NostrSocial(host);
  return { engine, state, contacts, displays, host };
}

describe("the Nostr social layer in the engine", () => {
  const relay = new TestNostrRelay();
  // Alice's profile names a picture on a public image host: answered here, so no test waits on the outside network.
  const pictures = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 404 }));
  beforeAll(async () => {
    vi.stubGlobal("fetch", pictures);
    await relay.listen();
    relay.add({ kind: 0, tags: [], content: JSON.stringify({ name: "alice", display_name: "Alice", about: "hi", picture: "https://image.nostr.build/alice.png", nip05: "alice@example.com" }), created_at: now - 100 }, alice);
    relay.add({ kind: 3, tags: [["p", B], ["p", C]], content: "", created_at: now - 90 }, alice);
    for (let i = 0; i < 25; i++) relay.add({ kind: 1, tags: i === 3 ? [["p", C]] : [], content: i === 5 ? "buy at the casino" : `note ${i}`, created_at: now - 1000 + i }, alice);
    relay.add({ kind: 3, tags: [["p", A], ["p", C]], content: "", created_at: now - 80 }, bob);
    relay.add({ kind: 10000, tags: [["word", "casino"], ["p", C]], content: "", created_at: now - 70 }, bob);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await relay.close();
  });

  it("defaults: the public relays, nothing automatic, no publication", () => {
    expect(effectiveNostrSettings(undefined)).toEqual({ relays: ["wss://relay.damus.io", "wss://nos.lol"], autoLoadProfiles: false, publish: false });
    expect(effectiveNostrSettings({ relays: ["not a relay"], autoLoadProfiles: true, publish: true }).relays).toEqual(["wss://relay.damus.io", "wss://nos.lol"]);
  });

  it("loads nothing for a key the contact did not prove, and nothing while offline", async () => {
    const { engine } = bobsEngine(relay, { verified: [] });
    await engine.load();
    expect(engine.linkView("chat")).toBeUndefined();
    const before = relay.requests.length;
    await expect(engine.loadContact({ linkId: "chat", subject: A, what: "profile" })).rejects.toThrow(/not shared a verified Nostr identity/);
    expect(relay.requests.length).toBe(before);
    const offline = bobsEngine(relay, { online: false });
    await expect(offline.engine.loadContact({ linkId: "chat", subject: A, what: "profile" })).rejects.toThrow(/Offline/);
    expect(relay.requests.length).toBe(before);
  });

  it("profile on request: cached with source and time, the received proof gets the name, stale after a day", async () => {
    const clock = { t: Date.now() };
    const { engine, contacts, displays } = bobsEngine(relay, { clock: () => clock.t });
    await engine.load();
    expect(engine.linkView("chat")).toEqual([{ subject: A, npub: expect.stringMatching(/^npub1/) }]);
    await engine.loadContact({ linkId: "chat", subject: A, what: "profile" });
    const view = engine.linkView("chat")![0];
    expect(view.profile).toMatchObject({ found: true, stale: false, relays: [relay.url], profile: { name: "Alice", handle: "alice", about: "hi", nip05: "alice@example.com", hasPicture: true } });
    expect(pictures).toHaveBeenCalledWith("https://image.nostr.build/alice.png", expect.objectContaining({ credentials: "omit" }));
    expect(view.profile!.profile!.avatar).toBeUndefined(); // the picture host had nothing: the name stays usable
    expect(contacts.chat[A].profile!.profile!.picture).toBe("https://image.nostr.build/alice.png");
    expect(displays).toEqual([{ linkId: "chat", subject: A, display: { name: "Alice", source: "Nostr profile (kind 0, signed by this key, self-described)", fetchedAt: expect.any(Number) } }]);
    clock.t += 25 * 3600_000;
    expect(engine.linkView("chat")![0].profile!.stale).toBe(true);
  });

  it("follows: count and direction hints only once the person's own list is loaded", async () => {
    const { engine } = bobsEngine(relay);
    await engine.load();
    await engine.loadContact({ linkId: "chat", subject: A, what: "follows" });
    let view = engine.linkView("chat")![0];
    expect(view.follows).toMatchObject({ count: 2, eventAt: now - 90, stale: false });
    expect(view.follows!.hints).toBeUndefined();
    await engine.loadOwn({ subject: B });
    const own = engine.state().own[0];
    expect(own).toMatchObject({ subject: B, follows: { count: 2 }, mute: { words: 1, pubkeys: 1, hasPrivate: false }, profile: { found: false } });
    expect(engine.ownFollowList({ subject: B })).toEqual([A, C]);
    view = engine.linkView("chat")![0];
    expect(view.follows!.hints).toEqual({ followsYou: true, youFollow: true, mutual: 1, myKey: B, myFollowsAt: expect.any(Number) });
  });

  it("notes: newest first, paginated, bounded, hidden by the person's own mute list", async () => {
    // Not loaded from storage: the previous test saved Bob's mute list there, and this one loads it on purpose below.
    const { engine } = bobsEngine(relay);
    await engine.loadContact({ linkId: "chat", subject: A, what: "notes" });
    const shown = () => engine.contactNotes({ linkId: "chat", subject: A });
    let view = engine.linkView("chat")![0];
    expect(view.notes!.count).toBe(20);
    expect(shown().length).toBe(20);
    expect(shown()[0].content).toBe("note 24");
    expect(view.notes!.more).toBe(true);
    expect(view.notes!.hidden).toBe(0);
    await engine.loadContact({ linkId: "chat", subject: A, what: "notes", more: true });
    view = engine.linkView("chat")![0];
    expect(view.notes!.count).toBe(25);
    expect(shown().length).toBe(25);
    expect(view.notes!.more).toBe(false);
    expect(relay.requests.at(-1)).toMatchObject({ kinds: [1], authors: [A], limit: 20, until: now - 1000 + 5 - 1 });
    await engine.loadOwn({ subject: B });
    view = engine.linkView("chat")![0];
    expect(view.notes!.count).toBe(23);
    expect(shown().length).toBe(23);
    expect(view.notes!.hidden).toBe(2);
    expect(shown().some(n => n.content.includes("casino"))).toBe(false);
    expect(view.notes!.authorMuted).toBe(false);
    await engine.forgetContact({ linkId: "chat", subject: A });
    expect(engine.linkView("chat")![0].notes).toBeUndefined();
    expect(shown()).toEqual([]);
  });

  it("what a key that is no longer verified had loaded is dropped; auto-load fetches only when the setting says so", async () => {
    const { engine, state, contacts } = bobsEngine(relay);
    await engine.load();
    await engine.loadContact({ linkId: "chat", subject: A, what: "profile" });
    state.verified = [];
    await engine.ledgerChanged("chat");
    expect(contacts.chat).toEqual({});
    const before = relay.requests.length;
    state.verified = [A];
    await engine.ledgerChanged("chat");
    expect(relay.requests.length).toBe(before);
    expect(contacts.chat[A]).toBeUndefined();
    state.settings.autoLoadProfiles = true;
    await engine.ledgerChanged("chat");
    expect(relay.requests.length).toBe(before + 1);
    expect(contacts.chat[A].profile!.profile!.name).toBe("Alice");
    await engine.ledgerChanged("chat");
    expect(relay.requests.length).toBe(before + 1); // fresh: not asked again
  });

  it("a profile loaded before the device clock was set back is stale, and auto-load fetches it again at once", async () => {
    const clock = { t: Date.now() };
    const { engine, contacts } = bobsEngine(relay, { settings: { autoLoadProfiles: true }, clock: () => clock.t });
    await engine.ledgerChanged("chat");
    const before = relay.requests.length;
    const loadedAt = contacts.chat[A].profile!.fetchedAt;
    // The clock ran a day ahead and was set right: the cached profile reads as loaded tomorrow.
    clock.t -= 24 * 3600_000;
    expect(engine.linkView("chat")![0].profile!.stale).toBe(true);
    await engine.ledgerChanged("chat");
    expect(relay.requests.length).toBe(before + 1);
    expect(contacts.chat[A].profile!.fetchedAt).toBeLessThan(loadedAt);
    await engine.ledgerChanged("chat");
    expect(relay.requests.length).toBe(before + 1); // fresh on the clock as it is now: not asked again
  });

  it("publication is off by default, then a draft is confirmed and signed outside and checked against exactly what was drafted", async () => {
    const { engine, state } = bobsEngine(relay);
    await engine.load();
    await expect(engine.draft({ subject: B, action: "note", content: "hi" })).rejects.toThrow(/Publishing on Nostr is off/);
    state.settings.publish = true;
    await expect(engine.draft({ subject: A, action: "note", content: "hi" })).rejects.toThrow(/No Nostr identity with this key/);
    const draft = await engine.draft({ subject: B, action: "note", content: " hello nostr " });
    expect(draft).toMatchObject({ subject: B, template: { kind: 1, tags: [], content: "hello nostr" }, summary: "Post a note", relays: [relay.url] });
    expect(draft.notice).toMatch(/public on Nostr/);
    expect(draft.notice).toContain(relay.url);
    // Signed by another key, or changed by the signer: refused, nothing sent.
    const published = relay.published.length;
    await expect(engine.publish({ draftId: draft.draftId, event: finalizeEvent(draft.template, alice) })).rejects.toThrow(/different key/);
    await expect(engine.publish({ draftId: draft.draftId, event: finalizeEvent({ ...draft.template, content: "changed" }, bob) })).rejects.toThrow(/changed the event/);
    await expect(engine.publish({ draftId: "nope", event: finalizeEvent(draft.template, bob) })).rejects.toThrow(/too old/);
    expect(relay.published.length).toBe(published);
    const result = await engine.publish({ draftId: draft.draftId, event: finalizeEvent(draft.template, bob) });
    expect(result).toEqual({ accepted: [relay.url], rejected: [] });
    expect(relay.published.at(-1)).toMatchObject({ kind: 1, pubkey: B, content: "hello nostr" });
    // A draft is used once.
    await expect(engine.publish({ draftId: draft.draftId, event: finalizeEvent(draft.template, bob) })).rejects.toThrow(/too old/);
  });

  it("follow and unfollow rebuild the current list from the relays so nothing else is dropped; the profile update keeps unknown fields", async () => {
    const { engine, state } = bobsEngine(relay, { settings: { publish: true } });
    await engine.load();
    await expect(engine.draft({ subject: B, action: "follow", target: A })).rejects.toThrow(/Already followed/);
    await expect(engine.draft({ subject: B, action: "follow", target: B })).rejects.toThrow(/your own key/);
    const draft = await engine.draft({ subject: B, action: "unfollow", target: C });
    expect(draft.template).toMatchObject({ kind: 3, tags: [["p", A]] });
    expect(draft.summary).toMatch(/^Unfollow npub1/);
    await engine.publish({ draftId: draft.draftId, event: finalizeEvent(draft.template, bob) });
    expect(engine.state().own[0].follows!.count).toBe(1);
    expect(engine.ownFollowList({ subject: B })).toEqual([A]);
    const again = await engine.draft({ subject: B, action: "follow", target: C });
    expect(again.template.tags).toEqual([["p", A], ["p", C]]);
    relay.add({ kind: 0, tags: [], content: JSON.stringify({ name: "bob", lud16: "bob@wallet.example" }), created_at: now - 50 }, bob);
    const profile = await engine.draft({ subject: B, action: "profile", fields: { displayName: "Bob", about: "hello" } });
    expect(JSON.parse(profile.template.content)).toEqual({ name: "bob", lud16: "bob@wallet.example", display_name: "Bob", about: "hello" });
    await engine.publish({ draftId: profile.draftId, event: finalizeEvent(profile.template, bob) });
    expect(engine.state().own[0].profile!.profile).toMatchObject({ name: "Bob", handle: "bob", about: "hello" });
    // Without a relay answering, a replaceable event is never rebuilt blind.
    state.settings.relays = ["ws://127.0.0.1:1"];
    await expect(engine.draft({ subject: B, action: "follow", target: A })).rejects.toThrow(/No relay answered/);
  });

  it("a relay that refuses everything makes the publication fail with its reason", async () => {
    const bad = new TestNostrRelay();
    await bad.listen();
    bad.behaviour = { rejectPublish: "blocked: pow" };
    try {
      const { engine } = bobsEngine(bad, { settings: { publish: true } });
      await engine.load();
      const draft = await engine.draft({ subject: B, action: "note", content: "x" });
      await expect(engine.publish({ draftId: draft.draftId, event: finalizeEvent(draft.template, bob) })).rejects.toThrow(/blocked: pow/);
    } finally { await bad.close(); }
  });
});

// covers: chat.cards.nostr
describe("a key or note a message names (nostrLookup)", () => {
  const relay = new TestNostrRelay();
  const dave = generateSecretKey(), D = getPublicKey(dave);
  let noteId = "", mutedId = "";
  beforeAll(async () => {
    await relay.listen();
    relay.add({ kind: 0, tags: [], content: JSON.stringify({ name: "dave", display_name: "Dave", about: "not a contact" }), created_at: now - 100 }, dave);
    noteId = relay.add({ kind: 1, tags: [], content: "hello from a stranger", created_at: now - 50 }, dave).id;
    mutedId = relay.add({ kind: 1, tags: [], content: "the casino is open", created_at: now - 40 }, dave).id;
    relay.add({ kind: 10000, tags: [["word", "casino"]], content: "", created_at: now - 30 }, bob);
  });
  afterAll(() => relay.close());

  it("reads any key's profile from the person's relays, without a proof, and stores nothing", async () => {
    const { engine, contacts } = bobsEngine(relay, { verified: [] });
    await engine.load();
    const result = await engine.lookup({ type: "profile", pubkey: D });
    expect(result).toMatchObject({ found: true, relays: [relay.url], profile: { name: "Dave", handle: "dave", about: "not a contact", hasPicture: false } });
    expect(relay.requests.at(-1)).toMatchObject({ kinds: [0], authors: [D] });
    expect(contacts).toEqual({});
    expect(await engine.lookup({ type: "profile", pubkey: C })).toMatchObject({ found: false });
  });

  it("reads a note by id (and author, when the code names one); a wrong author is not it", async () => {
    const { engine } = bobsEngine(relay);
    await engine.load();
    expect(await engine.lookup({ type: "note", id: noteId })).toMatchObject({ found: true, note: { id: noteId, author: D, content: "hello from a stranger", reply: false } });
    expect(relay.requests.at(-1)).toMatchObject({ kinds: [1], ids: [noteId] });
    expect(await engine.lookup({ type: "note", id: noteId, author: A })).toMatchObject({ found: false });
  });

  it("hides a note the person's mute list hides", async () => {
    const { engine } = bobsEngine(relay);
    await engine.load();
    await engine.loadOwn({ subject: B });
    expect(await engine.lookup({ type: "note", id: mutedId })).toMatchObject({ found: true, note: { muted: true, content: "" } });
  });

  it("refuses offline, and anything that is not a key or an event id, before asking a relay", async () => {
    const before = relay.requests.length;
    const offline = bobsEngine(relay, { online: false });
    await expect(offline.engine.lookup({ type: "profile", pubkey: D })).rejects.toThrow(/Offline/);
    const { engine } = bobsEngine(relay);
    await expect(engine.lookup({ type: "profile", pubkey: "npub1nope" })).rejects.toThrow(/not a Nostr public key/);
    await expect(engine.lookup({ type: "note", id: "x".repeat(64) })).rejects.toThrow(/not a Nostr note/);
    expect(relay.requests.length).toBe(before);
  });
});
