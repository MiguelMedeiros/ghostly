import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  ATPROTO_PROOF_COLLECTION, atprotoProofRecord, createIdentity, DEFAULT_RELAYS, DiscoveryBudgetError, domainWellKnownFile, emptyIdentityLedger, IdentityCheckUnavailable, identityFromSeed, identityRevocationValue, identityStatement, IDENTITY_REVOCATION_LABEL,
  newIdentityBinding, RelayTransport, type IdentityDisplay, type IdentityLedger, type VerifiedIdentity,
} from "@ghostly/core";
import { STORES, clearProfileStores, store, transact, wrap } from "../src/shared/idb";
import { IdentityProofs, type IdentityLinkHost } from "../src/engine/identities";
import { fakeKey, fakeKeySign, fakeKeySubject } from "../src/proofs/testing";
import type { ExternalToolSigner, IdentityProofProvider } from "../src/proofs/contract";
import { domain } from "../src/proofs/providers/domain";
import { sshGithub, type SshEvidence } from "../src/proofs/providers/ssh";
import { sshTestKey } from "./helpers/sshKeygen";
import { createAtprotoIdentityProvider } from "../src/proofs/providers/atproto";
import { clearDomainCache } from "../src/proofs/domain";
import { answerDoh, queryFromUrl, type Zone } from "./helpers/dohZone";
import { testAtprotoNetwork } from "./helpers/atprotoNetwork";
import { signNostr } from "./helpers/nostrSign";
// covers: proofs.revoke, proofs.expiry, proofs.recheck, proofs.binding, profiles.public

// The proof-key seed is sealed with a 600k-iteration PBKDF2 key (identityEngine.test.ts checks that);
// here a cheap reversible seal keeps the tests fast. It still round-trips through storage.
vi.mock("../src/engine/paymentAdapters/persistence", async importOriginal => {
  const real = await importOriginal<typeof import("../src/engine/paymentAdapters/persistence")>();
  const mix = (bytes: Uint8Array, password: string) => bytes.map((b, i) => b ^ password.charCodeAt(i % password.length));
  return {
    ...real,
    sealSeed: async (seed: string, password: string) => ({ version: 1, salt: [], iv: [], ciphertext: [...mix(new TextEncoder().encode(seed), password)] }),
    unsealSeed: async (sealed: { ciphertext: number[] }, password: string) => new TextDecoder().decode(mix(new Uint8Array(sealed.ciphertext), password)),
  };
});

/**
 * Identity proofs in the engine beyond sharing (test/identityEngine.test.ts): drafts and limits, what
 * happens offline, revocations that outlive a restart and expire, rechecks, the public profile lookup,
 * and what the chat view shows once the contact's key changed.
 */

type Me = "a" | "b";
function pair() {
  const keys = { a: createIdentity().pubKeyZ32, b: createIdentity().pubKeyZ32 };
  const ledgers: Record<Me, IdentityLedger> = { a: emptyIdentityLedger(), b: emptyIdentityLedger() };
  const state = { connected: true, online: true, theirs: {} as Partial<Record<Me, string>>, providers: { a: [fakeKey], b: [fakeKey] } as Record<Me, IdentityProofProvider[]>,
    /** Chats deleted on that side: gone from its list, with their ledger. */
    deleted: {} as Partial<Record<Me, boolean>>,
    /** Settings → Hide my IP from contacts, on that side. */
    relayOnly: {} as Partial<Record<Me, boolean>>,
    /** No Pkarr relay answers: a lookup throws. */
    relaysDown: false };
  const pkarr = new Map<string, { label: string; value: string }[]>();
  const resolved: string[] = [];
  const engines = {} as Record<Me, IdentityProofs>;
  const host = (me: Me): IdentityLinkHost => {
    const them: Me = me === "a" ? "b" : "a";
    return {
      // Only "chat" is a paired chat.
      ledger: linkId => linkId === "chat" && !state.deleted[me] ? ledgers[me] : undefined,
      updateLedger: async (_id, change) => (ledgers[me] = change(structuredClone(ledgers[me]))),
      channel: linkId => linkId === "chat" && state.connected ? {
        scope: () => ({ subject: keys[me], audience: keys[them], context: "c".repeat(64), session: "s".repeat(64) }),
        send: frame => queueMicrotask(() => void engines[them].frame("chat", structuredClone(frame) as Record<string, unknown>)),
      } : undefined,
      keys: () => ({ mine: keys[me], theirs: state.theirs[me] ?? keys[them] }),
      linkIds: () => state.deleted[me] ? ["plain"] : ["chat", "plain"], online: () => state.online, emit: vi.fn(),
      relayOnly: () => !!state.relayOnly[me],
      publish: async (seed, records) => { pkarr.set(identityFromSeed(seed).pubKeyZ32, records); },
      resolve: async key => { resolved.push(key); if (state.relaysDown) throw new Error("No relay answered"); return pkarr.get(key) ?? null; },
    };
  };
  const make = (me: Me) => new IdentityProofs(host(me), () => state.providers[me]);
  engines.a = make("a"); engines.b = make("b");
  return { engines, ledgers, state, pkarr, resolved, make, host };
}

/** The lookup under way is written in parts beside the single record earlier versions kept (and still read). */
const ROUND_PARTS = () => IDBKeyRange.bound("identityRevocationsRound:", "identityRevocationsRound:\uffff");
async function clearStorage() {
  await transact([STORES.settings], stores => {
    for (const key of ["identityProofs", "identityRevocations", "identityRevocationsCheckedAt", "identityRevocationsRound", "identityWithdrawnLookups"]) stores[STORES.settings].delete(key);
    stores[STORES.settings].delete(ROUND_PARTS());
  });
}
const stored = async <T,>(key: string) => wrap<T | undefined>((await store(STORES.settings, "readonly")).get(key));
type StoredRound = { startedAt: number; done: string[] };
/** The lookup under way as stored: the single record, the parts, and every proof they hold. */
async function storedRound() {
  const s = await store(STORES.settings, "readonly");
  const [whole, keys, parts] = await Promise.all([
    wrap<StoredRound | undefined>(s.get("identityRevocationsRound")), wrap(s.getAllKeys(ROUND_PARTS())), wrap<StoredRound[]>(s.getAll(ROUND_PARTS())),
  ]);
  return { whole, keys, parts, done: new Set([...(whole?.done ?? []), ...parts.flatMap(p => p.done)]) };
}

async function prove(engine: IdentityProofs, validityDays?: number) {
  const { draftId, binding } = engine.begin({ provider: "fake-key", subject: fakeKeySubject(), validityDays });
  const view = await engine.complete({ draftId, evidence: fakeKeySign(identityStatement(binding)) });
  return { id: view.id, binding };
}
/** A proves an identity and shares it with B, who verifies it. */
async function shared() {
  const p = pair();
  await clearStorage();
  await p.engines.a.load(); await p.engines.b.load();
  const proof = await prove(p.engines.a);
  await p.engines.a.share({ linkId: "chat", id: proof.id });
  await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === proof.id)?.status).toBe("verified"));
  return { ...p, ...proof };
}

/** A contact's proof received (fake-key, 30 days) and verified, last checked at `checkedAt` (s). */
function received(checkedAt: number) {
  const { binding } = newIdentityBinding({ provider: "fake-key", subject: fakeKeySubject(), validitySeconds: 30 * 86_400 });
  return { id: identityStatement(binding).id, binding, evidence: { sig: "A".repeat(86) }, verified: { provider: "fake-key", subject: binding.subject } as VerifiedIdentity,
    presenter: "p", audience: "a", context: "c".repeat(64), verifiedAt: checkedAt, checkedAt, status: "verified" as const };
}
/** A host for many chats, none connected: their ledgers only. */
function ledgerHost(ledgers: Map<string, IdentityLedger>): Omit<IdentityLinkHost, "resolve"> {
  return { ledger: id => ledgers.get(id), updateLedger: async (id, change) => { ledgers.set(id, change(structuredClone(ledgers.get(id)!))); return ledgers.get(id)!; },
    // The contact's key and this side's, as `received` records them.
    channel: () => undefined, keys: () => ({ mine: "a", theirs: "p" }), linkIds: () => [...ledgers.keys()], online: () => true, emit: () => {}, publish: async () => {} };
}

afterEach(() => { vi.useRealTimers(); });

describe("adding a proof: drafts and limits", () => {
  it("a draft is used once, dropped when cancelled or too old, and only four wait at once", async () => {
    const { engines } = pair();
    await clearStorage(); await engines.a.load();
    const first = engines.a.begin({ provider: "fake-key", subject: fakeKeySubject() });
    for (let i = 0; i < 4; i++) engines.a.begin({ provider: "fake-key", subject: fakeKeySubject() });
    await expect(engines.a.complete({ draftId: first.draftId, evidence: fakeKeySign(identityStatement(first.binding)) })).rejects.toThrow(/started too long ago/);

    const cancelled = engines.a.begin({ provider: "fake-key", subject: fakeKeySubject() });
    engines.a.cancel({ draftId: cancelled.draftId });
    await expect(engines.a.complete({ draftId: cancelled.draftId, evidence: fakeKeySign(identityStatement(cancelled.binding)) })).rejects.toThrow(/started too long ago/);

    vi.useFakeTimers({ toFake: ["Date"] });
    const old = engines.a.begin({ provider: "fake-key", subject: fakeKeySubject() });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    engines.a.begin({ provider: "fake-key", subject: fakeKeySubject() });
    await expect(engines.a.complete({ draftId: old.draftId, evidence: fakeKeySign(identityStatement(old.binding)) })).rejects.toThrow(/started too long ago/);
    expect(engines.a.views()).toEqual([]);
  });

  /**
   * A check takes up to 30 s (a domain's DNS, a provider's server), and Identities → Add → "Close without saving?" cancels
   * the draft meanwhile: the check went on and saved the proof anyway, its proof key sealed after the cancel zeroed it.
   */
  it("a draft cancelled while its evidence is being checked saves nothing", async () => {
    const { engines, state } = pair();
    await clearStorage(); await engines.a.load();
    let checked!: () => void;
    const gate = new Promise<void>(resolve => { checked = resolve; });
    state.providers.a = [{ ...fakeKey, verify: async (statement, evidence, ctx) => { await gate; return fakeKey.verify(statement, evidence, ctx); } }];
    const { draftId, binding } = engines.a.begin({ provider: "fake-key", subject: fakeKeySubject() });
    const completing = engines.a.complete({ draftId, evidence: fakeKeySign(identityStatement(binding)) });
    await Promise.resolve();
    engines.a.cancel({ draftId });
    checked();
    await expect(completing).rejects.toThrow(/started too long ago/);
    expect(engines.a.views()).toEqual([]);
    expect(await stored("identityProofs")).toBeUndefined();
  });

  /**
   * A daemon's `identity add` (or another window's Add) still checking when "Clear all data" comes: the check went on,
   * and its save wrote every proof the cleared profile had, with its sealed key, back under `identityProofs`.
   */
  it("a proof whose check ends after Clear all data saves nothing into the cleared profile", async () => {
    const { engines, state, make } = await shared();
    let checked!: () => void;
    const gate = new Promise<void>(resolve => { checked = resolve; });
    state.providers.a = [{ ...fakeKey, verify: async (statement, evidence, ctx) => { await gate; return fakeKey.verify(statement, evidence, ctx); } }];
    const { draftId, binding } = engines.a.begin({ provider: "fake-key", subject: fakeKeySubject() });
    const completing = engines.a.complete({ draftId, evidence: fakeKeySign(identityStatement(binding)) }).then(() => "saved", () => "refused");
    await engines.a.revokeAll();
    await clearProfileStores();
    checked();
    const outcome = await completing;
    expect((await stored<{ binding: unknown }[]>("identityProofs"))?.length, "the cleared profile has no proofs").toBeUndefined();
    expect(outcome).toBe("refused");
    const next = make("a");
    await next.load();
    expect(next.views()).toEqual([]);
  });

  it("a profile holds at most 32 proofs", async () => {
    const { engines, make } = pair();
    await clearStorage(); await engines.a.load();
    await prove(engines.a);
    const one = (await stored<unknown[]>("identityProofs"))![0];
    await transact([STORES.settings], stores => { stores[STORES.settings].put(Array.from({ length: 32 }, () => one), "identityProofs"); });
    const full = make("a");
    await full.load();
    await expect(prove(full)).rejects.toThrow(/Remove an identity first/);
    expect(full.views()).toHaveLength(32);
  });

  /**
   * Each change saved the list as it stood before the one still being written: two proofs completed at once kept one,
   * and a proof removed while another completed came back, its revocation gone from the profile.
   */
  it("keeps every change made at once: two proofs completed, one removed while another completes", async () => {
    const { engines, ledgers, make } = await shared();
    const draft = () => { const { draftId, binding } = engines.a.begin({ provider: "fake-key", subject: fakeKeySubject() }); return { draftId, evidence: fakeKeySign(identityStatement(binding)) }; };
    const removed = engines.a.views()[0].id;
    expect(ledgers.a.shared.map(s => s.id)).toEqual([removed]);

    const [, added] = await Promise.all([engines.a.remove({ id: removed }), engines.a.complete(draft())]);
    const [two, three] = await Promise.all([engines.a.complete(draft()), engines.a.complete(draft())]);
    const ids = [added.id, two.id, three.id].sort();
    expect(engines.a.views().map(v => v.id).sort()).toEqual(ids);
    expect((await stored<{ binding: unknown }[]>("identityProofs"))!.map(p => identityStatement(p.binding as never).id).sort()).toEqual(ids);
    expect((await stored<{ id: string }[]>("identityRevocations"))!.map(r => r.id)).toEqual([removed]);

    const again = make("a");
    await again.load();
    expect(again.views().map(v => v.id).sort()).toEqual(ids);
  });
});

describe("removing a proof and its revocation", () => {
  it("clearing the profile's data revokes every proof ever shared, once, and none that never left the device", async () => {
    const { engines, pkarr, binding } = await shared();
    const kept = await prove(engines.a);
    pkarr.clear();
    await engines.a.revokeAll();
    expect([...pkarr.keys()], "the shared proof's key, not the other").toHaveLength(1);
    const records = [...pkarr.values()][0];
    expect(records[0].label).toBe("_ghostly-revoked");
    expect(records[0].value).toContain(`id=${identityStatement(binding).id}`);
    expect(records.some((r) => r.value.includes(kept.id))).toBe(false);
  });

  /** The chat went with its ledger, so no chat listed the proof as shared: nothing was revoked and the contact kept it verified. */
  it("a proof shared in a chat deleted since is still revoked when removed, after a restart too, and at Clear all data", async () => {
    const { engines, state, pkarr, make, id, binding } = await shared();
    state.deleted.a = true;
    engines.a.forget("chat");
    // A new run: what the proof went through is only in storage.
    const again = make("a");
    await again.load();
    await again.remove({ id });
    await vi.waitFor(() => expect(pkarr.get(binding.key)?.[0]).toMatchObject({ label: "_ghostly-revoked", value: expect.stringContaining(id) }));
    expect(await stored<{ id: string }[]>("identityRevocations")).toEqual([expect.objectContaining({ id })]);
    await engines.b.checkRevocations();
    expect(engines.b.linkView("chat", true)!.received[0].status).toBe("revoked");

    const other = await prove(again);
    state.deleted.a = false;
    await again.share({ linkId: "chat", id: other.id });
    state.deleted.a = true;
    pkarr.clear();
    await again.revokeAll();
    expect([...pkarr.keys()].sort()).toEqual([binding.key, other.binding.key].sort());
  });

  /**
   * Remove withdraws the proof chat by chat: a chat deleted between its ledger's read and its write threw "Paired chat
   * unavailable", and the Remove stopped there. The chats after it kept it verified, the proof stayed, nothing was revoked.
   */
  it("a chat deleted while Remove withdraws from it does not stop the others' withdraw nor the revocation", async () => {
    const p = await shared();
    const base = p.host("a");
    const gone = { ledger: structuredClone(p.ledgers.a), deleted: false };
    const host: IdentityLinkHost = {
      ...base,
      linkIds: () => ["gone", "chat", "plain"],
      ledger: id => (id === "gone" ? (gone.deleted ? undefined : gone.ledger) : base.ledger(id)),
      updateLedger: async (id, change) => {
        if (id !== "gone") return base.updateLedger(id, change);
        gone.deleted = true;
        throw new Error("Paired chat unavailable");
      },
      channel: id => (id === "gone" ? undefined : base.channel(id)),
    };
    const a = new IdentityProofs(host, () => p.state.providers.a);
    await a.load();
    p.engines.a = a;
    await a.remove({ id: p.id });
    expect(a.views()).toEqual([]);
    await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === p.id)?.status).toBe("withdrawn"));
    await vi.waitFor(() => expect(p.pkarr.get(p.binding.key)?.[0]).toMatchObject({ label: "_ghostly-revoked", value: expect.stringContaining(p.id) }));
  });

  /**
   * Remove withdraws chat by chat, then drops the proof: a share in a chat it had already withdrawn from (another tab,
   * a CLI `identity share`) found the proof still there and presented it again. The contact read it verified, with no
   * withdraw to look its revocation up after, until its 12 h lookup; this side's chat said it was shared.
   */
  it("a share while Remove withdraws is refused: the contact keeps it withdrawn, then finds it revoked", async () => {
    const p = await shared();
    const base = p.host("a");
    let again: Promise<unknown> | undefined;
    const host: IdentityLinkHost = {
      ...base,
      updateLedger: async (id, change) => {
        const ledger = await base.updateLedger(id, change);
        if (!again && ledger.shared.some(s => s.id === p.id && s.status === "withdrawn")) again = a.share({ linkId: "chat", id: p.id }).catch((error: unknown) => error);
        return ledger;
      },
    };
    const a = new IdentityProofs(host, () => p.state.providers.a);
    await a.load();
    p.engines.a = a;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await a.remove({ id: p.id });
    expect(await again).toMatchObject({ message: "That identity is no longer in your profile" });
    expect(a.views()).toEqual([]);
    expect(p.ledgers.a.shared.find(s => s.id === p.id)?.status, "this side's chat").toBe("withdrawn");
    await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === p.id)?.status).toBe("withdrawn"));
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === p.id)?.status).toBe("revoked"));
    p.engines.b.stop();
  });

  /**
   * A share waits for the proof's shared mark and its key's seed before the chat's ledger names it: a Stop sharing
   * meanwhile (another tab, a CLI `identity withdraw`) found nothing to withdraw, and the share went out after it.
   */
  it("a Stop sharing sent while a share of the same proof is under way takes it back before it goes", async () => {
    const { engines, ledgers } = pair();
    await clearStorage(); await engines.a.load(); await engines.b.load();
    const { id } = await prove(engines.a);
    const settled = () => new Promise(resolve => setTimeout(resolve, 300));
    await Promise.all([engines.a.share({ linkId: "chat", id }), engines.a.withdraw({ linkId: "chat", id })]);
    await settled();
    expect(ledgers.a.shared.find(s => s.id === id), "this side's chat").toBeUndefined();
    expect(ledgers.b.received.find(r => r.id === id), "the contact's").toBeUndefined();

    // Shared, stopped, then shared again and stopped at once: the contact keeps it withdrawn.
    await engines.a.share({ linkId: "chat", id });
    await vi.waitFor(() => expect(ledgers.b.received.find(r => r.id === id)?.status).toBe("verified"));
    await engines.a.withdraw({ linkId: "chat", id });
    await vi.waitFor(() => expect(ledgers.b.received.find(r => r.id === id)?.status).toBe("withdrawn"));
    await Promise.all([engines.a.share({ linkId: "chat", id }), engines.a.withdraw({ linkId: "chat", id })]);
    await settled();
    expect(ledgers.a.shared.find(s => s.id === id)?.status ?? "none", "this side's chat").not.toMatch(/queued|pending|accepted/);
    expect(ledgers.b.received.find(r => r.id === id)?.status, "the contact's").toBe("withdrawn");
    engines.a.stop(); engines.b.stop();
  });

  it("a proof never shared is removed without publishing anything; an unknown id changes nothing", async () => {
    const { engines, pkarr } = pair();
    await clearStorage(); await engines.a.load();
    const { id } = await prove(engines.a);
    await engines.a.remove({ id: "f".repeat(64) });
    expect(engines.a.views()).toHaveLength(1);
    await engines.a.remove({ id });
    expect(engines.a.views()).toEqual([]);
    expect(pkarr.size).toBe(0);
    expect(await stored("identityRevocations")).toEqual([]);
  });

  it("removed offline after a restart: the revocation is published from the sealed key once online, and dropped once the proof would have expired", async () => {
    const { ledgers, state, pkarr, make, id, binding } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // A new run: the proof key's seed is only in storage, sealed.
    const again = make("a");
    await again.load();
    state.online = false; state.connected = false;
    await again.remove({ id });
    expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("withdrawal-pending");
    expect(pkarr.size).toBe(0);
    expect(await stored<{ id: string }[]>("identityRevocations")).toEqual([expect.objectContaining({ id, key: binding.key })]);

    state.online = true;
    again.start();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(pkarr.get(binding.key)?.[0]).toMatchObject({ label: "_ghostly-revoked", value: expect.stringContaining(id) }));

    // Thirty-one days on (the proof lived thirty), it is no longer published, but kept: this clock may be the one that is wrong.
    pkarr.clear();
    vi.setSystemTime(Date.now() + 31 * 86_400_000);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(pkarr.size).toBe(0);
    expect(await stored<{ id: string }[]>("identityRevocations")).toEqual([expect.objectContaining({ id })]);
    // Past its expiry by more than the longest a proof may last, the next republish drops it.
    vi.setSystemTime(Date.now() + 401 * 86_400_000);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await vi.waitFor(async () => expect(await stored("identityRevocations")).toEqual([]));
    expect(pkarr.size).toBe(0);
    again.stop();
  });

  /**
   * The revocation was dropped by this device's clock: one run with the clock 40 days ahead deleted it for good, and a
   * removal made then kept none, so once the clock was put right nothing republished it and the contact, told by no
   * withdraw (the chat deleted first), kept the proof verified until its real expiry.
   */
  for (const when of ["after the removal", "during the removal"] as const) it(`a clock once set ahead ${when} does not end the revocation: put right, it is republished and the contact sees it revoked`, async () => {
    const { engines, state, pkarr, make, id, binding } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const right = Date.now();
    const ahead = () => vi.setSystemTime(right + 40 * 86_400_000);
    state.deleted.a = true;
    engines.a.forget("chat");
    const run = async (ms: number) => { const a = make("a"); await a.load(); a.start(); await vi.advanceTimersByTimeAsync(ms); a.stop(); return a; };

    if (when === "during the removal") ahead();
    const removing = make("a");
    await removing.load();
    await removing.remove({ id });
    if (when === "after the removal") { ahead(); await run(10_000); }
    expect(await stored<{ id: string }[]>("identityRevocations")).toEqual([expect.objectContaining({ id })]);

    // The clock put right, the relays forgot the record; the app runs again for two hours.
    vi.setSystemTime(right + 60_000);
    pkarr.clear();
    const a = await run(2 * 60 * 60_000);
    expect(pkarr.get(binding.key)?.[0]).toMatchObject({ label: "_ghostly-revoked", value: expect.stringContaining(id) });
    await engines.b.checkRevocations();
    expect(engines.b.linkView("chat", true)!.received[0].status).toBe("revoked");

    // Clear all data with the clock ahead again still publishes it, once more.
    ahead();
    pkarr.clear();
    await a.revokeAll();
    expect([...pkarr.keys()]).toEqual([binding.key]);
  });

  it("revocations are looked up only online, for proofs standing or withdrawn, never for one revoked or expired", async () => {
    const { engines, ledgers, state, resolved, id } = await shared();
    const setStatus = (status: "verified" | "withdrawn" | "revoked") =>
      (ledgers.b = { ...ledgers.b, received: ledgers.b.received.map(r => r.id === id ? { ...r, status } : r) });
    state.online = false;
    resolved.length = 0;
    await engines.b.checkRevocations();
    expect(resolved).toEqual([]);
    state.online = true;
    // Withdrawn: a removal also revokes it (WISP 300), so it is looked up too.
    setStatus("withdrawn");
    await engines.b.checkRevocations();
    expect(resolved).toHaveLength(1);
    setStatus("verified");
    await engines.b.checkRevocations();
    expect(resolved).toHaveLength(2);
    setStatus("revoked");
    await engines.b.checkRevocations();
    expect(resolved).toHaveLength(2);
    // Past its expiry its owner no longer publishes a revocation: nothing to find.
    setStatus("withdrawn");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31 * 86_400_000);
    await engines.b.checkRevocations();
    expect(resolved).toHaveLength(2);
  });

  it("the 12 h between revocation lookups is kept across a restart: a reload minutes after one reads nothing until it is due", async () => {
    const { state, resolved, make } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.connected = false;
    const run = async () => { const b = make("b"); await b.load(); b.start(); return b; };
    resolved.length = 0;
    // Never checked: 60 s after the start, as before.
    const first = await run();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(resolved).toHaveLength(1));
    first.stop();

    // Reloaded five minutes later: no lookup at 60 s, nor until 12 h after the last one.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const second = await run();
    await vi.advanceTimersByTimeAsync(11 * 60 * 60_000);
    expect(resolved).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(56 * 60_000);
    await vi.waitFor(() => expect(resolved).toHaveLength(2));
    second.stop();

    // Offline at the due time looks up nothing and keeps it due: the next start checks 60 s in.
    state.online = false;
    await vi.advanceTimersByTimeAsync(13 * 60 * 60_000);
    const offline = await run();
    await vi.advanceTimersByTimeAsync(60_000);
    offline.stop();
    state.online = true;
    const third = await run();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(resolved).toHaveLength(3));
    third.stop();
  });

  /** Offline at the 60 s lookup and online right after: the next lookup came 12 h later. */
  it("a revocation lookup missed offline runs when the network comes back, not 12 h later", async () => {
    const { state, resolved, make } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.connected = false; state.online = false;
    const b = make("b");
    await b.load(); b.start();
    resolved.length = 0;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(resolved).toEqual([]);
    state.online = true;
    b.networkBack();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resolved).toHaveLength(1);
    expect(await stored("identityRevocationsCheckedAt")).toBeTypeOf("number");
    b.stop();
  });

  /**
   * No relay answered the lookup, yet its time was saved: once the owner removed the proof and the relays were back, the
   * contact's restarted app looked nothing up for 12 h and showed the proof verified.
   */
  it("a revocation lookup no relay answered is not noted as done: tried again soon, and at the next start", async () => {
    const { engines, state, resolved, make, id } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.connected = false; state.relaysDown = true;
    const b = make("b");
    await b.load(); b.start();
    resolved.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(resolved).toHaveLength(1);
    expect(await stored("identityRevocationsCheckedAt"), "a failed lookup is not a lookup made").toBeUndefined();
    // Tried again within minutes, backing off while the relays stay down.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(resolved).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(resolved).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(resolved).toHaveLength(3);
    b.stop();

    // The owner removes the proof meanwhile; the relays are back, and the contact's app restarts.
    await engines.a.remove({ id });
    state.relaysDown = false;
    const again = make("b");
    await again.load(); again.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(again.linkView("chat", true)!.received[0].status).toBe("revoked"));
    expect(await stored("identityRevocationsCheckedAt")).toBeTypeOf("number");
    again.stop();
  });

  /**
   * The relays hold a background read back past their minute's share (`DiscoveryBudgetError`, ~45 a minute on the default
   * three): with more of the contacts' proofs than that, the lookup was never noted done. Each retry (5 min, 10, 20…, at
   * every start and every time the network came back) read every proof again and was refused at the same place, so
   * the proofs past it were never looked up: 150 proofs took 709 relay reads in 12 h, and the last 61 none.
   */
  it("a revocation lookup held back by the relays' budget waits for it: every proof looked up once, and the lookup noted done", async () => {
    await clearStorage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const ledgers = new Map<string, IdentityLedger>();
    for (let i = 0; i < 12; i++) ledgers.set(`chat${i}`, { ...emptyIdentityLedger(), received: [received(0)] });
    // The last contact removed its proof: its key holds the revocation.
    const last = ledgers.get("chat11")!.received[0];
    const pkarr = new Map([[last.binding.key, [{ label: IDENTITY_REVOCATION_LABEL, value: identityRevocationValue(last.id, Math.floor(Date.now() / 1000)) }]]]);
    // Five background reads a minute.
    const answered: string[] = [], spent: number[] = [];
    const engine = new IdentityProofs({
      ...ledgerHost(ledgers),
      resolve: async key => {
        const recent = spent.filter(at => Date.now() - at < 60_000);
        if (recent.length >= 5) throw new DiscoveryBudgetError(recent[0] + 60_000 - Date.now());
        spent.push(Date.now());
        answered.push(key);
        return pkarr.get(key) ?? null;
      },
    }, () => [fakeKey]);
    await engine.load(); engine.start();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000 - 60_000);
    engine.stop();
    expect(ledgers.get("chat11")!.received[0].status, "the proof past the budget is looked up").toBe("revoked");
    expect(answered, "each proof read once in 12 h").toHaveLength(12);
    expect(new Set(answered).size).toBe(12);
    expect(await stored("identityRevocationsCheckedAt")).toBeTypeOf("number");
  });

  it("relays that refuse every read for longer than its tries stop the lookup, which goes on later from where it stopped and completes", async () => {
    await clearStorage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t0 = Date.now();
    const ledgers = new Map<string, IdentityLedger>();
    for (let i = 0; i < 6; i++) ledgers.set(`chat${i}`, { ...emptyIdentityLedger(), received: [received(0)] });
    const answered: string[] = [];
    const engine = new IdentityProofs({
      ...ledgerHost(ledgers),
      resolve: async key => {
        // Two answered, then the relays' budget is held for an hour.
        if (answered.length >= 2 && Date.now() - t0 < 60 * 60_000) throw new DiscoveryBudgetError(60_000);
        answered.push(key);
        return null;
      },
    }, () => [fakeKey]);
    await engine.load(); engine.start();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000 - 60_000);
    engine.stop();
    expect(answered, "each proof read once").toHaveLength(6);
    expect(new Set(answered).size).toBe(6);
    expect(await stored("identityRevocationsCheckedAt")).toBeTypeOf("number");
  });

  /**
   * One read that failed (no relay answered that key), the network going away or the app closing made the lookup start
   * again from the first contact's proof: each retry read every proof again, so a few unlucky keys cost the whole list
   * several times over. 150 proofs on the real relay transport, as the app reads them (background, the default relays).
   */
  it("a revocation lookup cut short goes on from the proofs still to look up: 150 proofs, each read once in 12 h, through failures, offline and a restart", async () => {
    await clearStorage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t0 = Date.now();
    const ledgers = new Map<string, IdentityLedger>();
    // Ten were last checked two days ago (their provider asks for a daily check), the rest just now.
    for (let i = 0; i < 150; i++) ledgers.set(`c${i}`, { ...emptyIdentityLedger(), received: [received(i < 10 ? Math.floor(t0 / 1000) - 2 * 86_400 : Math.floor(t0 / 1000))] });
    const proof = (i: number) => ledgers.get(`c${i}`)!.received[0];
    // c7's record was taken down; c140's owner removed the proof; no relay answers c50-c52's keys for the first 20 minutes.
    const gone = proof(7).id, revoked = proof(140).binding.key;
    const flaky = new Set([50, 51, 52].map(i => proof(i).binding.key));
    let online = true;
    const transport = new RelayTransport({ relays: DEFAULT_RELAYS, log: () => {}, fetch: async url => {
      if ([...flaky].some(key => String(url).includes(key)) && Date.now() - t0 < 20 * 60_000) throw new TypeError("Failed to fetch");
      return new Response(null, { status: 404 });
    } });
    const answered = new Map<string, number>();
    const provider = { ...fakeKey, recheck: { afterSeconds: 86_400 },
      verify: async ({ id, binding }) => { if (id === gone) throw new Error("The record is not published"); return { subject: binding.subject, source: "Test record" }; } } as IdentityProofProvider;
    const host: IdentityLinkHost = {
      ...ledgerHost(ledgers), online: () => online,
      resolve: async key => {
        const records = (await transport.resolve(key, { background: true }))?.records ?? null;
        answered.set(key, (answered.get(key) ?? 0) + 1);
        return key === revoked ? [{ label: IDENTITY_REVOCATION_LABEL, value: identityRevocationValue(proof(140).id, Math.floor(t0 / 1000)) }] : records;
      },
    };
    let engine = new IdentityProofs(host, () => [provider]);
    await engine.load(); engine.start();
    // Offline for a minute while the lookup runs.
    await vi.advanceTimersByTimeAsync(90_000);
    online = false;
    await vi.advanceTimersByTimeAsync(60_000);
    online = true;
    engine.networkBack();
    // The app closes and opens again.
    await vi.advanceTimersByTimeAsync(60_000);
    engine.stop();
    engine = new IdentityProofs(host, () => [provider]);
    await engine.load(); engine.start();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000 - 4 * 60_000);
    engine.stop();

    const keys = [...ledgers.values()].map(l => l.received[0].binding.key);
    expect(keys.filter(key => !answered.has(key)), "every proof looked up").toEqual([]);
    // A daily check reads the revocation record too: the ten due ones once more, and the read a stop cut short at most.
    const reads = [...answered.values()].reduce((a, b) => a + b, 0);
    expect(reads, "no proof read again and again").toBeLessThanOrEqual(150 + 10 + 1);
    expect(Math.max(...answered.values())).toBeLessThanOrEqual(2);
    expect(proof(140).status).toBe("revoked");
    expect(proof(7)).toMatchObject({ status: "unconfirmed", error: "The record is not published" });
    expect(proof(8)).toMatchObject({ status: "verified", error: undefined });
    expect(await stored("identityRevocationsCheckedAt")).toBeTypeOf("number");
  });

  /**
   * The lookup under way (`identityRevocationsRound`) was written whole after every proof read: n writes growing to n
   * entries, about n²/2 entries a lookup, twice a day. 300 contacts with 3 proofs each: 900 writes, 45 MB. Then whole
   * once a minute: 45 writes, still 2.3 MB (25 MB at 3,000 proofs) for a 100 KB record. Now each write holds only the
   * proofs read since the one before.
   */
  it("the lookup under way is written about once a minute, each write only what was read since: about the record's own size in all, 300 contacts × 3 proofs", async () => {
    await clearStorage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const at = Math.floor(Date.now() / 1000);
    const ledgers = new Map<string, IdentityLedger>();
    // Link ids as long as the app's (43 characters).
    for (let i = 0; i < 300; i++) ledgers.set(String(i).padStart(43, "L"), { ...emptyIdentityLedger(), received: [received(at), received(at), received(at)] });
    const written: number[] = [];
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (typeof key === "string" && key.startsWith("identityRevocationsRound")) written.push(JSON.stringify(value).length);
      return put.call(this, value, key);
    };
    const engine = new IdentityProofs({ ...ledgerHost(ledgers), resolve: async () => null }, () => [fakeKey]);
    try {
      await engine.load(); engine.start();
      // 60 s to the first lookup, then 900 reads 3 s apart.
      await vi.advanceTimersByTimeAsync(50 * 60_000);
    } finally {
      IDBObjectStore.prototype.put = put;
      engine.stop();
    }
    expect(await stored("identityRevocationsCheckedAt"), "the lookup completed").toBeTypeOf("number");
    const left = await storedRound();
    expect(left.whole).toBeUndefined();
    expect(left.keys, "its end deletes every part").toEqual([]);
    const done = [...ledgers].flatMap(([linkId, l]) => l.received.map(r => `${linkId}|${r.id}`));
    const whole = JSON.stringify({ startedAt: Date.now(), done }).length;
    const bytes = written.reduce((a, b) => a + b, 0);
    // About one write a minute (20 reads): 45, not 900.
    const seen = `${written.length} writes, ${bytes} bytes; the whole record is ${whole}`;
    expect(written.length, seen).toBeLessThanOrEqual(900 / 20 + 2);
    // Every proof is written once: about the whole record in all (a few bytes of each part's time), not 23 times it.
    expect(bytes, seen).toBeLessThanOrEqual(2 * whole);
  }, 20_000);

  /** Written once a minute, the lookup must still go on from where it stopped: a restart reads again at most that minute's proofs, and skips none. */
  it("a lookup cut short goes on from its last write: a crash reads again at most the last minute's proofs, a stop none, and no proof is skipped", async () => {
    await clearStorage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const at = Math.floor(Date.now() / 1000);
    const ledgers = new Map<string, IdentityLedger>();
    for (let i = 0; i < 100; i++) ledgers.set(String(i).padStart(43, "L"), { ...emptyIdentityLedger(), received: [received(at)] });
    const reads = new Map<string, number>();
    let dead = false;
    const host: IdentityLinkHost = {
      ...ledgerHost(ledgers),
      // The app is gone: its reads never answer, and nothing after them runs.
      resolve: key => dead ? new Promise(() => {}) : (reads.set(key, (reads.get(key) ?? 0) + 1), Promise.resolve(null)),
    };
    const total = () => [...reads.values()].reduce((a, b) => a + b, 0);
    const saved = async () => (await storedRound()).done.size;

    // Run 1: 60 s to the lookup, about 50 proofs read, then the app crashes (no stop).
    const first = new IdentityProofs(host, () => [fakeKey]);
    await first.load(); first.start();
    await vi.advanceTimersByTimeAsync(60_000 + 150_000);
    dead = true;
    await vi.advanceTimersByTimeAsync(10_000);
    const crashed = total();
    expect(crashed).toBeGreaterThan(40);
    expect(crashed - await saved(), "read since the last write").toBeLessThanOrEqual(20);
    expect(await saved()).toBeGreaterThan(0);
    const midway = await storedRound();
    // A version that reads only the single record finds no lookup under way, and starts one: it skips no proof.
    expect(midway.whole, "the record earlier versions read is not written").toBeUndefined();
    expect(midway.parts.every(p => p.done.length <= 20), "each part holds at most a minute's reads").toBe(true);

    // Run 2: goes on, and is stopped (the app closed) a minute and a half in: the stop writes every proof read.
    dead = false;
    const second = new IdentityProofs(host, () => [fakeKey]);
    await second.load(); second.start();
    await vi.advanceTimersByTimeAsync(60_000 + 90_000);
    second.stop();
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(async () => expect(await saved()).toBe(reads.size));
    const stopped = total(), lookedUp = reads.size;

    // Run 3: completes the lookup without reading again what run 2 read.
    const third = new IdentityProofs(host, () => [fakeKey]);
    await third.load(); third.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    third.stop();
    expect(await stored("identityRevocationsCheckedAt"), "the lookup completed").toBeTypeOf("number");
    const keys = [...ledgers.values()].map(l => l.received[0].binding.key);
    expect(keys.filter(key => !reads.has(key)), "every proof looked up").toEqual([]);
    expect(total() - stopped, "run 3 reads only what was left").toBe(100 - lookedUp);
    expect(total(), "read again: at most the crash's unsaved minute").toBeLessThanOrEqual(100 + 20);
    expect(Math.max(...reads.values())).toBeLessThanOrEqual(2);
    expect((await storedRound()).keys, "its end deletes every part").toEqual([]);
  });

  /** Many chats of one proof each, and a host that counts each proof key's reads. */
  function countedChats(n: number) {
    const at = Math.floor(Date.now() / 1000);
    const ledgers = new Map<string, IdentityLedger>();
    for (let i = 0; i < n; i++) ledgers.set(String(i).padStart(43, "L"), { ...emptyIdentityLedger(), received: [received(at)] });
    const reads = new Map<string, number>();
    const host: IdentityLinkHost = { ...ledgerHost(ledgers), resolve: key => { reads.set(key, (reads.get(key) ?? 0) + 1); return Promise.resolve(null); } };
    /** Each proof as the lookup notes it (`linkId|id`), and its key. */
    const proofs = [...ledgers].map(([linkId, l]) => ({ done: `${linkId}|${l.received[0].id}`, key: l.received[0].binding.key }));
    return { host, reads, proofs };
  }
  const seedRound = (records: Record<string, StoredRound>) => transact([STORES.settings], s => { for (const [key, value] of Object.entries(records)) s[STORES.settings].put(value, key); });

  /** An earlier version kept the lookup in one record: updated to this one mid-lookup, it goes on from there. */
  it("a lookup an earlier version began goes on from its record, which stays as it was until the lookup ends", async () => {
    await clearStorage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { host, reads, proofs } = countedChats(60);
    const startedAt = Date.now() - 60 * 60_000;
    const old = { startedAt, done: proofs.slice(0, 25).map(p => p.done) };
    // A part of an older lookup beside it (an earlier version went on with a newer one): not counted.
    await seedRound({ identityRevocationsRound: old, "identityRevocationsRound:7": { startedAt: startedAt - 4 * 60 * 60_000, done: proofs.slice(25, 30).map(p => p.done) } });

    // 60 s to the lookup, about 20 reads, then the app closes.
    const first = new IdentityProofs(host, () => [fakeKey]);
    await first.load(); first.start();
    await vi.advanceTimersByTimeAsync(60_000 + 60_000);
    first.stop();
    await vi.advanceTimersByTimeAsync(0);
    const midway = await storedRound();
    expect(midway.whole, "the earlier version's record is not rewritten").toEqual(old);
    expect(midway.parts.filter(p => p.startedAt === startedAt).flatMap(p => p.done), "the parts hold what was read here").toHaveLength(reads.size);
    expect(proofs.slice(0, 25).filter(p => reads.has(p.key)), "none the record holds is read again").toEqual([]);

    // Started again: the record and the parts together say what is left.
    const second = new IdentityProofs(host, () => [fakeKey]);
    await second.load(); second.start();
    await vi.advanceTimersByTimeAsync(60_000 + 40 * 3_000);
    second.stop();
    expect(await stored("identityRevocationsCheckedAt"), "the lookup completed").toBeTypeOf("number");
    expect(proofs.slice(0, 25).filter(p => reads.has(p.key)), "none the record holds is read").toEqual([]);
    expect(proofs.slice(25).filter(p => reads.get(p.key) !== 1), "every other proof read once, the older lookup's too").toEqual([]);
    const left = await storedRound();
    expect([left.whole, left.keys], "its end deletes the record and every part").toEqual([undefined, []]);
  });

  /** A lookup cut short and not gone on with within 12 h, by this version or an earlier one: its parts go when the next begins. */
  it("a new lookup drops what an older one left, parts and record, and reads every proof", async () => {
    await clearStorage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { host, reads, proofs } = countedChats(30);
    const stale = Date.now() - 13 * 60 * 60_000, all = proofs.map(p => p.done);
    await seedRound({ identityRevocationsRound: { startedAt: stale, done: all }, "identityRevocationsRound:0": { startedAt: stale, done: all.slice(0, 10) }, "identityRevocationsRound:1": { startedAt: stale, done: all.slice(10) } });

    const engine = new IdentityProofs(host, () => [fakeKey]);
    await engine.load(); engine.start();
    // 60 s to the lookup, about 25 reads: the app closes before it ends.
    await vi.advanceTimersByTimeAsync(60_000 + 75_000);
    engine.stop();
    await vi.advanceTimersByTimeAsync(0);
    const midway = await storedRound();
    expect(midway.whole, "the older lookup's record is gone").toBeUndefined();
    expect(midway.parts.filter(p => p.startedAt === stale), "and its parts").toEqual([]);
    expect(midway.done.size).toBe(reads.size);
    expect(reads.size, "13 h old, it says nothing: every proof is read again").toBeGreaterThan(20);
  });

  /** Removed while offline mid-run: the revocation went out only at the next hourly republish, up to an hour after the network came back. */
  it("a revocation that could not be published offline is published when the network comes back", async () => {
    const { state, pkarr, make, id, binding } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.connected = false;
    const a = make("a");
    await a.load(); a.start();
    await vi.advanceTimersByTimeAsync(10_000);
    state.online = false;
    await a.remove({ id });
    expect(pkarr.get(binding.key)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    state.online = true;
    a.networkBack();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pkarr.get(binding.key)?.[0]).toMatchObject({ label: "_ghostly-revoked", value: expect.stringContaining(id) });
    a.stop();
  });

  it("a revocation lookup still on its way when the profile's data is cleared does not note its time in the cleared profile", async () => {
    const { engines, pkarr, resolved } = await shared();
    let release: (() => void) | undefined;
    const get = pkarr.get.bind(pkarr);
    // The relays answer the lookup only once the clear is over.
    (pkarr as unknown as { get: (key: string) => unknown }).get = (key: string) => new Promise(resolve => { release = () => resolve(get(key)); });
    resolved.length = 0;
    const check = engines.b.checkRevocations();
    await vi.waitFor(() => expect(release).toBeDefined());
    await engines.b.revokeAll();
    await clearProfileStores();
    release!();
    await check;
    expect(await stored("identityRevocationsCheckedAt"), "the cleared profile has no lookup time").toBeUndefined();
  });

  it("a proof removed while the contact is live: the contact sees it withdrawn at once, then revoked, as a recheck says", async () => {
    const { engines, ledgers, resolved, id } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    resolved.length = 0;
    await engines.a.remove({ id });
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received[0].status).toBe("withdrawn"));
    expect(resolved, "not looked up before the owner had time to publish").toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received[0].status).toBe("revoked"));
    // Found on the first try: the later tries do not run.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(resolved).toHaveLength(1);
    // One stop line in the chat, not one for the withdrawal and another for the revocation: it now says revoked.
    expect(ledgers.b.timeline?.filter(e => e.kind === "stopped")).toEqual([expect.objectContaining({ reason: "revoked" })]);
    engines.b.stop();
  });

  it("a proof removed just before the contact's app stops is looked up again after its next start, not 12 h later", async () => {
    const { engines, resolved, make, id } = await shared();
    // A lookup a moment ago: the next 12 h one is not due for hours.
    expect(await engines.b.checkRevocations()).toBe(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await engines.a.remove({ id });
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received[0].status).toBe("withdrawn"));
    // B's app stops before its first lookup, and starts again.
    engines.b.stop();
    resolved.length = 0;
    const b = make("b");
    await b.load(); b.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(b.linkView("chat", true)!.received[0].status).toBe("revoked");
    expect(resolved, "found on the first try").toHaveLength(1);
    b.stop();
    // Found: the next start looks nothing up again.
    resolved.length = 0;
    const c = make("b");
    await c.load(); c.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(resolved).toEqual([]);
    c.stop();
  });

  it("a withdrawn proof whose lookups all ran is not looked up again at the next start", async () => {
    const { engines, resolved, make, id } = await shared();
    expect(await engines.b.checkRevocations()).toBe(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await engines.a.withdraw({ linkId: "chat", id });
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received[0].status).toBe("withdrawn"));
    resolved.length = 0;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(resolved).toHaveLength(3);
    engines.b.stop();
    resolved.length = 0;
    const b = make("b");
    await b.load(); b.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(resolved).toEqual([]);
    b.stop();
  });

  it("a contact's request that is never presented leaves the chat's timeline once its challenge ends, with no request after it", async () => {
    const { engines, ledgers } = pair();
    await clearStorage();
    await engines.b.load();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    engines.b.start();
    // A asks for a challenge and never presents (its app closed, or the proof left its profile): A's engine has no such share.
    await engines.b.frame("chat", { t: "idp-request", id: "e".repeat(64), provider: "fake-key" });
    expect(ledgers.b.timeline).toEqual([expect.objectContaining({ side: "theirs", state: "verifying" })]);
    expect(ledgers.b.challenges).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(ledgers.b.timeline).toEqual([]);
    expect(ledgers.b.challenges).toEqual([]);
    engines.b.stop();
  });

  it("a proof removed while the contact is still checking it:the contact keeps it withdrawn, not verified, then finds it revoked", async () => {
    const { engines, state, resolved, pkarr } = pair();
    await clearStorage();
    await engines.a.load(); await engines.b.load();
    let checking!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { checking = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.providers.b = [{ ...fakeKey, verify: async (statement, evidence, ctx) => { checking(); await gate; return fakeKey.verify(statement, evidence, ctx); } }];
    const { id } = await prove(engines.a);
    await engines.a.share({ linkId: "chat", id });
    await entered;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    resolved.length = 0;
    await engines.a.remove({ id });
    // The relays do not return the owner's revocation yet when the check looks it up.
    const published = [...pkarr];
    pkarr.clear();
    release();
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received.map(r => r.status)).toEqual(["withdrawn"]));
    for (const [key, records] of published) pkarr.set(key, records);
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received[0].status).toBe("revoked"));
    expect(resolved.length, "its revocation looked up after the withdraw").toBeGreaterThan(0);
    engines.b.stop();
  });

  /**
   * B's checks of A's presentations, held by hand in the order they start: `release(n, ok)` ends the n-th (from 0),
   * verified as usual or failed. Checks past those named pass through at once.
   */
  function heldChecks(state: ReturnType<typeof pair>["state"], held: number) {
    const gates = Array.from({ length: held }, () => { let open!: (ok: boolean) => void; const gate = new Promise<boolean>(resolve => { open = resolve; }); return { gate, open }; });
    const started: (() => void)[] = [];
    const entered = gates.map((_, n) => new Promise<void>(resolve => { started[n] = resolve; }));
    let calls = 0;
    state.providers.b = [{ ...fakeKey, verify: async (statement, evidence, ctx) => {
      const n = calls++;
      if (n < held) { started[n](); if (!(await gates[n].gate)) throw new Error("Evidence is for another statement"); }
      return fakeKey.verify(statement, evidence as Parameters<typeof fakeKey.verify>[1], ctx);
    } }];
    return { entered, release: (n: number, ok: boolean) => gates[n].open(ok) };
  }

  it("unshared and shared again while the contact still checks the older presentation: both sides end shared and verified, and an unshare after it reaches both (3 runs)", async () => {
    for (let run = 1; run <= 3; run++) {
      const { engines, ledgers, state } = pair();
      await clearStorage();
      await engines.a.load(); await engines.b.load();
      const checks = heldChecks(state, 1);
      const { id } = await prove(engines.a);
      await engines.a.share({ linkId: "chat", id });
      await checks.entered[0];
      // The older presentation's check is still out (as on a session before a reconnect) when A unshares and shares again.
      await engines.a.withdraw({ linkId: "chat", id });
      await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("withdrawn"));
      await engines.a.share({ linkId: "chat", id });
      await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("accepted"));
      await vi.waitFor(() => expect(ledgers.b.received.find(r => r.id === id)?.status).toBe("verified"));
      // Then the older check ends.
      checks.release(0, true);
      await vi.waitFor(() => expect(ledgers.b.challenges, `run ${run}: the older challenge is used up`).toEqual([]));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(ledgers.b.received.map(r => `${r.id}:${r.status}`), `run ${run}: B`).toEqual([`${id}:verified`]);
      expect(engines.b.linkView("chat", true)!.received.map(r => r.status), `run ${run}: B's view`).toEqual(["verified"]);
      expect(ledgers.a.shared.map(s => `${s.id}:${s.status}`), `run ${run}: A`).toEqual([`${id}:accepted`]);
      expect(engines.a.views()[0].sharedWith, `run ${run}: A's page`).toBe(1);
      // B's chat ends on the share it verified, not on a stop.
      expect(ledgers.b.timeline?.at(-1), `run ${run}: B's timeline`).toMatchObject({ proof: id, kind: "shared", state: "verified" });
      // Unshared after that: no longer shared on both sides.
      await engines.a.withdraw({ linkId: "chat", id });
      await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("withdrawn"));
      expect(ledgers.b.received.map(r => `${r.id}:${r.status}`), `run ${run}: B after the unshare`).toEqual([`${id}:withdrawn`]);
      expect(engines.a.views()[0].sharedWith).toBe(0);
      engines.a.stop(); engines.b.stop();
    }
  });

  it("withdrawn, shared again, then removed while the contact still checks the new presentation: the contact finds it revoked after the withdraw (3 runs)", async () => {
    for (let run = 1; run <= 3; run++) {
      const { engines, ledgers, state, resolved, pkarr, id } = await shared();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await engines.a.withdraw({ linkId: "chat", id });
      await vi.waitFor(() => expect(ledgers.b.received.map(r => r.status)).toEqual(["withdrawn"]));
      // The first withdraw's lookups run and end.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const checks = heldChecks(state, 1);
      await engines.a.share({ linkId: "chat", id });
      await checks.entered[0];
      await engines.a.remove({ id });
      await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("withdrawn"));
      // The relays do not return the owner's revocation yet when the check looks it up.
      const published = [...pkarr];
      pkarr.clear();
      checks.release(0, true);
      await vi.waitFor(() => expect(ledgers.b.challenges).toEqual([]));
      expect(engines.b.linkView("chat", true)!.received.map(r => r.status), `run ${run}: right after the check`).toEqual(["withdrawn"]);
      for (const [key, records] of published) pkarr.set(key, records);
      resolved.length = 0;
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received.map(r => r.status), `run ${run}: 20 s after the removal`).toEqual(["revoked"]));
      // Once: found on the first try, and no second round of lookups follows.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(resolved, `run ${run}: its revocation looked up after the withdraw`).toHaveLength(1);
      engines.a.stop(); engines.b.stop();
      vi.useRealTimers();
    }
  });

  it("the older presentation's check failing after the share again does not settle the newer share: both sides end shared and verified", async () => {
    const { engines, ledgers, state } = pair();
    await clearStorage();
    await engines.a.load(); await engines.b.load();
    const checks = heldChecks(state, 2);
    const { id } = await prove(engines.a);
    await engines.a.share({ linkId: "chat", id });
    await checks.entered[0];
    await engines.a.withdraw({ linkId: "chat", id });
    await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("withdrawn"));
    await engines.a.share({ linkId: "chat", id });
    await checks.entered[1];
    // The older check fails while the newer one is still out.
    checks.release(0, false);
    await vi.waitFor(() => expect(ledgers.b.challenges).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ledgers.a.shared.find(s => s.id === id)?.status, "A still waits for the newer check").toBe("pending");
    checks.release(1, true);
    await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("accepted"));
    await vi.waitFor(() => expect(ledgers.b.received.map(r => `${r.id}:${r.status}`)).toEqual([`${id}:verified`]));
    expect(engines.a.views()[0].sharedWith).toBe(1);
    engines.a.stop(); engines.b.stop();
  });

  it("a proof only withdrawn from this chat (still in the owner's profile) stays withdrawn, after a few lookups that back off", async () => {
    const { engines, resolved, id } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    resolved.length = 0;
    await engines.a.withdraw({ linkId: "chat", id });
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received[0].status).toBe("withdrawn"));
    const at: number[] = [];
    for (const step of [20_000, 60_000, 180_000, 600_000]) {
      await vi.advanceTimersByTimeAsync(step);
      at.push(resolved.length);
    }
    expect(at, "after 20 s, 1 min more, 3 min more, then none").toEqual([1, 2, 3, 3]);
    expect(engines.b.linkView("chat", true)!.received[0].status).toBe("withdrawn");
    engines.b.stop();
  });

  it("a chat whose connection drops while its withdrawal is written does not stop the removal: the contact is told on reconnect", async () => {
    const { engines, ledgers, state, pkarr, id, binding } = await shared();
    // The chat's link closes right after A's ledger write, before the withdraw frame is sent.
    let a = ledgers.a;
    Object.defineProperty(ledgers, "a", { get: () => a, set: (next: IdentityLedger) => { a = next; state.connected = false; } });
    await engines.a.remove({ id });
    expect(engines.a.views()).toEqual([]);
    expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("withdrawal-pending");
    expect(await stored<{ id: string }[]>("identityRevocations")).toEqual([expect.objectContaining({ id, key: binding.key })]);
    await vi.waitFor(() => expect(pkarr.get(binding.key)?.[0]).toMatchObject({ label: "_ghostly-revoked", value: expect.stringContaining(id) }));
    engines.a.closed("chat");
    state.connected = true;
    engines.a.ready("chat");
    await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("withdrawn"));
  });
});

describe("per chat", () => {
  it("shares only in paired chats and only a proof still in the profile; elsewhere withdraw and frames do nothing", async () => {
    const { engines, ledgers, id } = await shared();
    await expect(engines.a.share({ linkId: "plain", id })).rejects.toThrow(/paired chats only/);
    await expect(engines.a.share({ linkId: "chat", id: "e".repeat(64) })).rejects.toThrow(/no longer in your profile/);
    await engines.a.withdraw({ linkId: "plain", id });
    await engines.a.frame("plain", { t: "idp-withdraw", id });
    expect(engines.a.linkView("plain", true)).toBeUndefined();
    await engines.a.withdraw({ linkId: "chat", id });
    await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === id)?.status).toBe("withdrawn"));
    expect(engines.b.linkView("chat", true)!.received[0].status).toBe("withdrawn");
    expect(engines.a.views()[0].sharedWith).toBe(0);
  });

  it("a proof shared late in its life says when its owner made it, not only when this side checked it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-09-01T12:00:00Z") });
    const p = pair();
    await clearStorage();
    await p.engines.a.load(); await p.engines.b.load();
    const { id, binding } = await prove(p.engines.a, 90);
    // Shared in this chat 85 days in: the contact's mark counts its last week from when it was made (contactBadges.ts).
    vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
    await p.engines.a.share({ linkId: "chat", id });
    await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === id)?.status).toBe("verified"));
    const view = p.engines.b.linkView("chat", true)!.received[0];
    expect({ issuedAt: view.issuedAt, verifiedAt: view.verifiedAt }).toEqual({ issuedAt: binding.issuedAt, verifiedAt: binding.issuedAt + 85 * 86_400 });
    p.engines.a.stop(); p.engines.b.stop();
  });

  it("two proofs of the same identity shared in one chat: the profile counts only the one the contact keeps, and removing it leaves both sides with none", async () => {
    const { engines, ledgers, id: older } = await shared();
    const { id: newer } = await prove(engines.a);
    expect(engines.a.views().map(v => v.subject)).toEqual([fakeKeySubject(), fakeKeySubject()]);
    await engines.a.share({ linkId: "chat", id: newer });
    await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === newer)?.status).toBe("accepted"));
    expect(engines.b.linkView("chat", true)!.received.map(r => r.id)).toEqual([newer]);
    const sharedWith = () => Object.fromEntries(engines.a.views().map(v => [v.id, v.sharedWith]));
    expect(sharedWith()).toEqual({ [older]: 0, [newer]: 1 });
    await engines.a.remove({ id: newer });
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received.map(r => `${r.id}:${r.status}`)).toEqual([`${newer}:withdrawn`]));
    expect(sharedWith()).toEqual({ [older]: 0 });
    // Shared again by hand, the older one is what the contact holds.
    await engines.a.share({ linkId: "chat", id: older });
    await vi.waitFor(() => expect(engines.b.linkView("chat", true)!.received.find(r => r.id === older)?.status).toBe("verified"));
    expect(sharedWith()).toEqual({ [older]: 1 });
  });

  it("a recheck is refused offline, and a proof that no longer verifies shows unconfirmed with the reason", async () => {
    const { engines, state } = await shared();
    const id = engines.b.linkView("chat", true)!.received[0].id;
    state.online = false;
    await expect(engines.b.recheck({ linkId: "chat", id })).rejects.toThrow(/Offline/);
    state.online = true;
    state.providers.b = [{ ...fakeKey, verify: async () => { throw new Error("the key was rotated"); } } as IdentityProofProvider];
    await engines.b.recheck({ linkId: "chat", id });
    expect(engines.b.linkView("chat", true)!.received[0]).toMatchObject({ status: "unconfirmed", error: "the key was rotated" });
  });

  it("with Hide my IP on, a contact's proof is checked without contacting a server the contact chose; fixed hosts and the person's own proofs still are", async () => {
    // A provider whose check reads a file from a host, like did:web or a domain's website does from the one the evidence names.
    const reads = (host: string): IdentityProofProvider => ({ ...fakeKey,
      verify: async (statement, evidence, ctx) => { await ctx.fetch(`https://${host}/proof.json`); return fakeKey.verify(statement, evidence as never, ctx); } } as IdentityProofProvider);
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => { fetched.push(new URL(String(input)).host); return new Response("{}", { status: 200 }); });
    try {
      const { engines, ledgers, state } = pair();
      await clearStorage();
      await engines.a.load(); await engines.b.load();
      state.relayOnly = { a: true, b: true };
      state.providers = { a: [reads("contact.example")], b: [reads("contact.example")] };
      // The person's own proof is checked on their own server, as before.
      const own = await prove(engines.a);
      expect(fetched).toEqual(["contact.example"]);
      fetched.length = 0;
      await engines.a.share({ linkId: "chat", id: own.id });
      await vi.waitFor(() => expect(ledgers.a.shared.find(s => s.id === own.id)?.status).toBe("rejected"));
      expect(fetched).toEqual([]);
      expect(ledgers.b.received).toEqual([]);
      // The contact is not told why, only that the check could not run; this side's timeline says why.
      expect(ledgers.a.shared[0].error).toBe("Your contact's app could not check it. Try again later.");
      expect(JSON.stringify(ledgers.b.timeline)).toMatch(/Hide my IP/);

      // A fixed host (GitHub's API) is still asked, and so is the contact's server once Hide my IP is off.
      state.providers = { a: [reads("api.github.com")], b: [reads("api.github.com")] };
      await engines.a.share({ linkId: "chat", id: (await prove(engines.a)).id });
      await vi.waitFor(() => expect(ledgers.b.received).toHaveLength(1));
      expect(fetched).toContain("api.github.com");
      state.relayOnly = {};
      state.providers = { a: [reads("contact.example")], b: [reads("contact.example")] };
      await engines.b.recheck({ linkId: "chat", id: ledgers.b.received[0].id });
      expect(fetched).toContain("contact.example");
      // On again: not even a recheck the person taps reaches it.
      fetched.length = 0;
      state.relayOnly = { b: true };
      await engines.b.recheck({ linkId: "chat", id: ledgers.b.received[0].id });
      expect(fetched).toEqual([]);
      expect(engines.b.linkView("chat", true)!.received[0]).toMatchObject({ status: "unconfirmed", error: expect.stringMatching(/Hide my IP/) });
    } finally { vi.restoreAllMocks(); }
  });

  it("a contact's proof is read through the host's fetch when it gives one (the CLI's, on public addresses only), never the global one", async () => {
    const reads: IdentityProofProvider = { ...fakeKey,
      verify: async (statement, evidence, ctx) => { await ctx.fetch("https://contact.example/proof.json"); return fakeKey.verify(statement, evidence as never, ctx); } } as IdentityProofProvider;
    const global = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    const fetcher = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    try {
      const p = pair();
      await clearStorage();
      p.state.providers = { a: [reads], b: [reads] };
      p.engines.b = new IdentityProofs({ ...p.host("b"), fetcher }, () => p.state.providers.b);
      await p.engines.a.load(); await p.engines.b.load();
      const own = await prove(p.engines.a);
      global.mockClear();
      await p.engines.a.share({ linkId: "chat", id: own.id });
      await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === own.id)?.status).toBe("verified"));
      expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["https://contact.example/proof.json"]);
      expect(global).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it("the hosts a contact's proof is checked on with Hide my IP on are the ones this app names", async () => {
    const { fixedIdentityHosts } = await import("../src/proofs/fixedHosts");
    expect([...fixedIdentityHosts()]).toEqual(expect.arrayContaining(["dns.quad9.net", "cloudflare-dns.com", "dns.google", "plc.directory", "pkarr.pubky.org",
      "www.googleapis.com", "api.github.com", "gitlab.com"]));
  });

  it("the public profile is looked up only on request, online, from a provider that has one", async () => {
    const { engines, ledgers, state } = await shared();
    const id = engines.b.linkView("chat", true)!.received[0].id;
    await expect(engines.b.lookupDisplay({ linkId: "chat", id: "0".repeat(64) })).rejects.toThrow(/No public profile for this identity/);
    await expect(engines.b.lookupDisplay({ linkId: "chat", id })).rejects.toThrow(/No public profile for this identity/);
    const found: { display?: IdentityDisplay } = {};
    const lookup = vi.fn(async () => found.display);
    state.providers.b = [{ ...fakeKey, lookupDisplay: lookup } as IdentityProofProvider];
    state.online = false;
    await expect(engines.b.lookupDisplay({ linkId: "chat", id })).rejects.toThrow(/Offline/);
    expect(lookup).not.toHaveBeenCalled();
    state.online = true;
    await expect(engines.b.lookupDisplay({ linkId: "chat", id })).rejects.toThrow(/No public profile found/);
    found.display = { name: "Alice", source: "Test directory", fetchedAt: 1 };
    await engines.b.lookupDisplay({ linkId: "chat", id });
    expect(lookup).toHaveBeenCalledWith(fakeKeySubject(), expect.anything());
    expect(ledgers.b.received[0].display).toEqual(found.display);
    expect(engines.b.linkView("chat", true)!.received[0].display).toEqual(found.display);
  });

  it("a looked-up public name is stored without hidden or direction-changing characters, and none when nothing visible is left", async () => {
    const { engines, ledgers, state } = await shared();
    const id = engines.b.linkView("chat", true)!.received[0].id;
    const found: { display?: IdentityDisplay } = { display: { name: "‮a​b@x.io ", source: "Test directory‏", fetchedAt: 1 } };
    state.providers.b = [{ ...fakeKey, lookupDisplay: async () => found.display } as IdentityProofProvider];
    await engines.b.lookupDisplay({ linkId: "chat", id });
    expect(ledgers.b.received[0].display).toEqual({ name: "ab@x.io", source: "Test directory", fetchedAt: 1 });
    found.display = { name: "‏​", source: "Test directory", fetchedAt: 2 };
    await engines.b.lookupDisplay({ linkId: "chat", id });
    expect(ledgers.b.received[0].display).toEqual({ source: "Test directory", fetchedAt: 2 });
  });

  it("a looked-up public name survives the contact presenting the same proof again (result lost)", async () => {
    const p = await shared();
    const display: IdentityDisplay = { name: "Alice PGP", source: "keys.openpgp.org", fetchedAt: Math.floor(Date.now() / 1000) };
    p.state.providers.b = [{ ...fakeKey, lookupDisplay: async () => display } as IdentityProofProvider];
    await p.engines.b.lookupDisplay({ linkId: "chat", id: p.id });
    expect(p.ledgers.b.received.find(r => r.id === p.id)?.display?.name).toBe("Alice PGP");
    p.ledgers.a = { ...p.ledgers.a, shared: p.ledgers.a.shared.map(s => s.id === p.id ? { ...s, status: "pending" as const } : s) };
    p.engines.a.closed("chat"); p.engines.b.closed("chat");
    p.engines.a.ready("chat"); p.engines.b.ready("chat");
    await vi.waitFor(() => expect(p.ledgers.a.shared.find(s => s.id === p.id)?.status).toBe("accepted"));
    expect(p.ledgers.b.received.find(x => x.id === p.id)?.display?.name).toBe("Alice PGP");
    expect(p.engines.b.linkView("chat", true)!.received.find(x => x.id === p.id)?.display).toEqual(display);
  });

  it("a new proof of the same identity does not take the name looked up for the one it replaces", async () => {
    const p = await shared();
    p.state.providers.b = [{ ...fakeKey, lookupDisplay: async () => ({ name: "Alice PGP", source: "keys.openpgp.org", fetchedAt: 1 }) } as IdentityProofProvider];
    await p.engines.b.lookupDisplay({ linkId: "chat", id: p.id });
    const next = await prove(p.engines.a);
    await p.engines.a.share({ linkId: "chat", id: next.id });
    await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === next.id)?.status).toBe("verified"));
    expect(p.ledgers.b.received.find(r => r.id === next.id)).not.toHaveProperty("display");
    expect(p.engines.b.linkView("chat", true)!.received.find(x => x.id === next.id)?.display).toBeUndefined();
  });

  it("a proof received under the contact's previous key is shown as such, not verified", async () => {
    const { engines, state } = await shared();
    expect(engines.b.linkView("chat", true)!.received[0].status).toBe("verified");
    state.theirs.b = createIdentity().pubKeyZ32;
    expect(engines.b.linkView("chat", true)!.received[0].status).toBe("previous-key");
  });

  it("a recheck is due only for providers that ask for one, once the app's own interval passed", async () => {
    const { engines, state } = await shared();
    expect(engines.b.linkView("chat", true)!.received[0].recheckDue).toBe(false);
    state.providers.b = [{ ...fakeKey, recheck: { afterSeconds: 3600 } } as IdentityProofProvider];
    expect(engines.b.linkView("chat", true)!.received[0].recheckDue).toBe(false);
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    // The provider's hour passed, but the app checks again on its own only a day after the last check.
    vi.setSystemTime(t0 + 2 * 3600_000);
    expect(engines.b.linkView("chat", true)!.received[0].recheckDue).toBe(false);
    vi.setSystemTime(t0 + 86_400_000);
    expect(engines.b.linkView("chat", true)!.received[0].recheckDue).toBe(true);
  });

  /**
   * `recheckDue` (printed by the CLI's `identity contact`) said a check was due for withdrawn, revoked and expired proofs,
   * which the app never checks again, and 10 minutes after a GitHub/GitLab check, which the app repeats only after a day.
   */
  it("recheckDue is true only when the app itself would check the proof again: a GitHub key a day after its check, never a withdrawn, revoked or expired one", async () => {
    const { engines, ledgers, state, id } = await shared();
    // ssh-github / ssh-gitlab's own interval: ten minutes.
    state.providers.b = [{ ...fakeKey, recheck: { afterSeconds: 600 } } as IdentityProofProvider];
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = ledgers.b.received[0].checkedAt * 1000;
    const due = (afterMs: number) => { vi.setSystemTime(t0 + afterMs); return engines.b.linkView("chat", true)!.received[0]; };
    expect(due(11 * 60_000)).toMatchObject({ status: "verified", recheckDue: false });
    expect(due(86_400_000)).toMatchObject({ status: "verified", recheckDue: true });
    const as = (status: "withdrawn" | "revoked" | "unconfirmed") => { ledgers.b.received = ledgers.b.received.map(r => r.id === id ? { ...r, status } : r); };
    as("unconfirmed");
    expect(due(11 * 60_000)).toMatchObject({ status: "unconfirmed", recheckDue: false });
    expect(due(86_400_000)).toMatchObject({ status: "unconfirmed", recheckDue: true });
    for (const status of ["withdrawn", "revoked"] as const) {
      as(status);
      for (const after of [11 * 60_000, 86_400_000, 40 * 86_400_000]) expect(due(after), `${status} ${after} ms`).toMatchObject({ status, recheckDue: false });
    }
    as("unconfirmed");
    // Past the proof's own expiry (30 days here): expired, never checked again.
    expect(due(40 * 86_400_000)).toMatchObject({ status: "expired", recheckDue: false });
  });

  it("the automatic re-check picks exactly the proofs the chat's view marks due", async () => {
    await clearStorage();
    const t = Math.floor(Date.now() / 1000);
    const day = 86_400;
    const proof = (checkedAt: number, change: (r: ReturnType<typeof received>) => object = r => r) => ({ ...emptyIdentityLedger(), received: [change(received(checkedAt))] } as IdentityLedger);
    const ledgers = new Map<string, IdentityLedger>([
      ["verified-11min", proof(t - 11 * 60)],
      ["verified-day", proof(t - day)],
      ["verified-2days", proof(t - 2 * day)],
      ["unconfirmed-day", proof(t - day, r => ({ ...r, status: "unconfirmed", error: "The record is not published" }))],
      ["unconfirmed-hour", proof(t - 3600, r => ({ ...r, status: "unconfirmed", error: "The record is not published" }))],
      ["withdrawn-2days", proof(t - 2 * day, r => ({ ...r, status: "withdrawn" }))],
      ["revoked-2days", proof(t - 2 * day, r => ({ ...r, status: "revoked" }))],
      ["expired-2days", proof(t - 2 * day, r => ({ ...r, verified: { ...r.verified, expiresAt: t - 60 } }))],
      ["previous-key-2days", proof(t - 2 * day, r => ({ ...r, presenter: "an-earlier-key" }))],
    ]);
    const checked: string[] = [];
    const provider = { ...fakeKey, recheck: { afterSeconds: 600 },
      verify: async ({ id, binding }) => { checked.push(id); return { subject: binding.subject, source: "Test record" }; } } as IdentityProofProvider;
    const engine = new IdentityProofs({ ...ledgerHost(ledgers), resolve: async () => null }, () => [provider]);
    await engine.load();
    const idOf = (linkId: string) => ledgers.get(linkId)!.received[0].id;
    const marked = [...ledgers.keys()].filter(linkId => engine.linkView(linkId, true)!.received[0].recheckDue).sort();
    expect(marked).toEqual(["unconfirmed-day", "verified-2days", "verified-day"]);
    // The app runs for 20 minutes: its first re-check round (3 minutes after the start) and the next.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    engine.start();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    engine.stop();
    expect(checked.map(id => [...ledgers.keys()].find(linkId => idOf(linkId) === id)).sort()).toEqual(marked);
    expect([...ledgers.keys()].filter(linkId => engine.linkView(linkId, true)!.received[0].recheckDue)).toEqual([]);
  });

  it("a contact's proof is checked again on its own a day after the last check: one whose record is gone stops reading verified", async () => {
    const { engines, state } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const verify = vi.fn(fakeKey.verify);
    state.providers.b = [{ ...fakeKey, recheck: { afterSeconds: 86_400 }, verify } as IdentityProofProvider];
    engines.b.start();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000);
    expect(verify, "not before a day").not.toHaveBeenCalled();
    // The record is removed.
    verify.mockImplementation(async () => { throw new Error("The record is not published"); });
    await vi.advanceTimersByTimeAsync(13 * 60 * 60_000);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(engines.b.linkView("chat", true)!.received[0]).toMatchObject({ status: "unconfirmed", error: "The record is not published" });
    engines.b.stop();
  });

  it("a contact's proof checked while this device's clock ran ahead is due again once the clock is put right, not at that future date", async () => {
    const { engines, ledgers, state } = pair();
    await clearStorage();
    await engines.a.load(); await engines.b.load();
    const proof = await prove(engines.a, 365);
    const realNow = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(realNow + 60 * 86_400_000);
    await engines.a.share({ linkId: "chat", id: proof.id });
    await vi.waitFor(() => expect(ledgers.b.received[0]?.status).toBe("verified"));
    // The clock is put right.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: realNow });
    const verify = vi.fn(async () => { throw new Error("The record is not published"); });
    state.providers.b = [{ ...fakeKey, recheck: { afterSeconds: 86_400 }, verify } as unknown as IdentityProofProvider];
    expect(engines.b.linkView("chat", true)!.received[0].recheckDue).toBe(true);
    engines.b.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(engines.b.linkView("chat", true)!.received[0]).toMatchObject({ status: "unconfirmed", error: "The record is not published", recheckDue: false });
    expect(ledgers.b.received[0].checkedAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    engines.b.stop();
  });

  it("a contact's proof checked while this device's clock ran ahead, for a provider with no recheck, reads as checked now, not at that future date", async () => {
    const { engines, ledgers } = pair();
    await clearStorage();
    await engines.a.load(); await engines.b.load();
    const proof = await prove(engines.a, 365);
    const realNow = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(realNow + 2 * 86_400_000);
    await engines.a.share({ linkId: "chat", id: proof.id });
    await vi.waitFor(() => expect(ledgers.b.received[0]?.status).toBe("verified"));
    // The clock is put right; nothing checks the proof again.
    vi.setSystemTime(realNow);
    const now = Math.floor(realNow / 1000);
    expect(ledgers.b.received[0].checkedAt).toBeGreaterThan(now);
    const view = engines.b.linkView("chat", true)!.received[0];
    expect(view).toMatchObject({ status: "verified", recheckDue: false });
    expect(view.checkedAt).toBeLessThanOrEqual(now);
    expect(view.verifiedAt).toBeLessThanOrEqual(now);
  });

  it("a check that could not reach the server changes nothing and backs off; offline nothing is checked; a check that holds is due a day later", async () => {
    const { engines, ledgers, state } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const verify = vi.fn(fakeKey.verify);
    state.providers.b = [{ ...fakeKey, recheck: { afterSeconds: 600 }, verify } as IdentityProofProvider];
    state.online = false;
    engines.b.start();
    await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
    expect(verify, "offline").not.toHaveBeenCalled();
    state.online = true;
    verify.mockImplementation(async () => { throw new IdentityCheckUnavailable("records.example could not be reached"); });
    const checkedAt = ledgers.b.received[0].checkedAt;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(engines.b.linkView("chat", true)!.received[0]).toMatchObject({ status: "verified", checkedAt });
    // Backs off: not tried again at every tick.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(verify).toHaveBeenCalledTimes(1);
    verify.mockImplementation(fakeKey.verify);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(engines.b.linkView("chat", true)!.received[0].status).toBe("verified");
    expect(ledgers.b.received[0].checkedAt).toBeGreaterThan(checkedAt);
    // Held: not again before a day, though the provider's own interval is ten minutes.
    await vi.advanceTimersByTimeAsync(20 * 60 * 60_000);
    expect(verify).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
    expect(verify).toHaveBeenCalledTimes(3);
    engines.b.stop();
  });

  it("a check that ran out of time (servers that hang) changes nothing either", async () => {
    const { engines, ledgers, state } = await shared();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // The check's own time limit, fired at once: what a provider throws when its servers hang past it.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")));
    try {
      const verify = vi.fn(async (_s: unknown, _e: unknown, ctx: { signal: AbortSignal }) => { ctx.signal.throwIfAborted(); throw new Error("not reached"); });
      state.providers.b = [{ ...fakeKey, recheck: { afterSeconds: 600 }, verify } as unknown as IdentityProofProvider];
      const checkedAt = ledgers.b.received[0].checkedAt;
      engines.b.start();
      await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
      expect(verify).toHaveBeenCalled();
      expect(engines.b.linkView("chat", true)!.received[0]).toMatchObject({ status: "verified", checkedAt });
      engines.b.stop();
    } finally { timeout.mockRestore(); }
  });

  it.each(["https", "nip05"] as const)("a domain proof (%s) whose domain stops existing reads unconfirmed at the next daily check; one whose resolvers fail stays verified", async method => {
    // The contact's real domain provider, over a stubbed network: a DoH resolver answering from `zone`, and the domain's web server.
    const host = "proofs.example.com", nostrSecret = schnorr.utils.randomSecretKey();
    const zone: Zone = { a: { [host]: ["203.0.113.7"] }, ttl: 0 };
    const files = new Map<string, string>();
    const resolvers = { down: false };
    vi.stubGlobal("fetch", async (url: string) => {
      const u = new URL(url);
      if (/^(dns\.quad9\.net|cloudflare-dns\.com|dns\.google)$/.test(u.hostname)) {
        if (resolvers.down) throw new TypeError("Failed to fetch");
        return new Response(answerDoh(queryFromUrl(url), zone), { headers: { "content-type": "application/dns-message" } });
      }
      const body = u.hostname === host ? files.get(u.pathname + u.search) : undefined;
      return body === undefined ? new Response("", { status: 404 }) : new Response(body, { headers: { "content-type": "application/json" } });
    });
    clearDomainCache();
    try {
      const p = pair();
      p.state.providers = { a: [domain], b: [domain] };
      await clearStorage();
      await p.engines.a.load(); await p.engines.b.load();
      const { draftId, binding } = p.engines.a.begin({ provider: "domain", subject: host });
      const s = identityStatement(binding);
      files.set("/.well-known/ghostly.json", domainWellKnownFile([{ key: binding.key, proof: s.id }]));
      files.set("/.well-known/nostr.json?name=_", JSON.stringify({ names: { _: Array.from(schnorr.getPublicKey(nostrSecret), b => b.toString(16).padStart(2, "0")).join("") } }));
      const view = await p.engines.a.complete({ draftId, evidence: method === "https" ? { method } : { method, event: signNostr(s, nostrSecret) } });
      await p.engines.a.share({ linkId: "chat", id: view.id });
      await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === view.id)?.status).toBe("verified"));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      p.engines.b.start();
      // No resolver answers: the check could not run, and the proof stands.
      resolvers.down = true;
      await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
      expect(p.engines.b.linkView("chat", true)!.received[0].status).toBe("verified");
      // The domain is gone (the resolver says it does not exist): that is an answer about the proof.
      resolvers.down = false;
      zone.a = {};
      for (let day = 0; day < 3 && p.engines.b.linkView("chat", true)!.received[0].status === "verified"; day++) await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
      expect(p.engines.b.linkView("chat", true)!.received[0]).toMatchObject({ status: "unconfirmed", error: `${host} has no address` });
      p.engines.b.stop();
    } finally { vi.unstubAllGlobals(); clearDomainCache(); }
  });

  it("an AT Protocol proof of a did:web account whose domain stops existing reads unconfirmed at the next daily check; its server's name gone, or resolvers that fail, keep it verified", async () => {
    // The contact's real AT Protocol provider over the in-memory network, behind the global fetch.
    const net = testAtprotoNetwork();
    const web = net.account("web");
    net.accounts.delete(web.did);
    const host = "alice.example.com";
    web.did = `did:web:${host}`;
    web.doc.id = web.did;
    (web.doc.verificationMethod as { id: string }[])[0].id = "#atproto";
    net.accounts.set(web.did, web);
    net.zone.a![host] = ["203.0.113.11"];
    const resolvers = { down: false };
    vi.stubGlobal("fetch", async (url: string) => {
      if (resolvers.down && new URL(url).hostname === "dns.quad9.net") throw new TypeError("Failed to fetch");
      const r = await net.fetch(url);
      return new Response(r.bytes, { status: r.status, headers: { "content-type": r.contentType } });
    });
    clearDomainCache();
    try {
      const atproto = createAtprotoIdentityProvider({ host: () => undefined });
      const p = pair();
      p.state.providers = { a: [atproto], b: [atproto] };
      await clearStorage();
      await p.engines.a.load(); await p.engines.b.load();
      const { draftId, binding } = p.engines.a.begin({ provider: "atproto", subject: web.did });
      const s = identityStatement(binding);
      web.records.set(`${ATPROTO_PROOF_COLLECTION}/${binding.key}`, atprotoProofRecord(s, new Date(binding.issuedAt * 1000)));
      const view = await p.engines.a.complete({ draftId, evidence: {} });
      await p.engines.a.share({ linkId: "chat", id: view.id });
      await vi.waitFor(() => expect(p.ledgers.b.received.find(r => r.id === view.id)?.status).toBe("verified"));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      p.engines.b.start();
      const status = () => p.engines.b.linkView("chat", true)!.received[0].status;
      // The server the account's document names has no address: the operator's name, which may come back.
      delete net.zone.a!["pds.example.com"];
      const asked = net.asked.length;
      await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
      expect(net.asked.length, "checked").toBeGreaterThan(asked);
      expect(status()).toBe("verified");
      net.zone.a!["pds.example.com"] = ["203.0.113.10"];
      // No resolver answers: the check could not run, and the proof stands.
      resolvers.down = true;
      await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
      expect(status()).toBe("verified");
      // The account's domain is gone: for a did:web account that is the identity, an answer about the proof.
      resolvers.down = false;
      delete net.zone.a![host];
      for (let day = 0; day < 3 && status() === "verified"; day++) await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
      expect(p.engines.b.linkView("chat", true)!.received[0]).toMatchObject({ status: "unconfirmed", error: `The account's DID no longer resolves: ${host} has no address` });
      p.engines.b.stop();
    } finally { vi.unstubAllGlobals(); clearDomainCache(); }
  });

  /**
   * The app was closed for a day: 200 contacts' GitHub SSH proofs are due at the start. GitHub answers 60 lookups an
   * hour per IP without a login (403 past it); the daily re-check must stay well under that, so a new contact's proof
   * shared half an hour in is still checked, and every proof is still checked about a day after the last time.
   */
  it("after a day away, the daily re-check of many GitHub proofs stays under GitHub's hourly limit, and a new contact's proof is still checked", async () => {
    const key = sshTestKey();
    const sign = async (s: ReturnType<typeof identityStatement>) => (sshGithub.signers[0] as ExternalToolSigner<SshEvidence>).parse(key.sign(s.text), s);
    const lookups: { at: number; ok: boolean }[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (new URL(url).hostname !== "api.github.com") throw new TypeError("Failed to fetch");
      const ok = lookups.filter(l => l.ok && Date.now() - l.at < 60 * 60_000).length < 60;
      lookups.push({ at: Date.now(), ok });
      return ok ? new Response(JSON.stringify([{ id: 1, key: key.publicKey }]), { headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 });
    });
    try {
      const p = pair();
      p.state.providers = { a: [sshGithub as IdentityProofProvider], b: [sshGithub as IdentityProofProvider] };
      await clearStorage();
      await p.engines.a.load();
      const { draftId, binding } = p.engines.a.begin({ provider: "ssh-github", subject: "new-contact" });
      const view = await p.engines.a.complete({ draftId, evidence: await sign(identityStatement(binding)) });

      // Making the new contact's proof (`complete`) looked it up on the real clock, and the fake clock starts from that
      // clock: the lookup can fall in t0's millisecond and count in the first hour. Count only the lookups from here on.
      const before = lookups.length;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const t0 = Date.now(), at = Math.floor(t0 / 1000);
      // Last checked 25 to 49 hours ago.
      const many = new Map<string, IdentityLedger>();
      for (let i = 0; i < 200; i++) {
        const { binding } = newIdentityBinding({ provider: "ssh-github", subject: `contact-${i}`, validitySeconds: 90 * 86_400 });
        const s = identityStatement(binding), checkedAt = at - 25 * 3600 - Math.floor(i * 86_400 / 200);
        many.set(`c${i}`, { ...emptyIdentityLedger(), received: [{ id: s.id, binding, evidence: await sign(s), verified: { provider: "ssh-github", subject: binding.subject } as VerifiedIdentity,
          presenter: "p", audience: "a", context: "c".repeat(64), verifiedAt: checkedAt, checkedAt, status: "verified" }] });
      }
      const hb = p.host("b");
      p.engines.b = new IdentityProofs({ ...hb, ledger: id => many.get(id) ?? hb.ledger(id), linkIds: () => [...hb.linkIds(), ...many.keys()],
        // The many chats' keys are the ones their proofs were presented under ("p" to "a"), as a paired chat's are.
        keys: id => (many.has(id) ? { mine: "a", theirs: "p" } : hb.keys(id)),
        updateLedger: async (id, change) => many.has(id) ? (many.set(id, change(structuredClone(many.get(id)!))), many.get(id)!) : hb.updateLedger(id, change) }, () => p.state.providers.b);
      await p.engines.b.load(); p.engines.b.start();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      // A new contact shares a GitHub SSH proof.
      await p.engines.a.share({ linkId: "chat", id: view.id });
      for (let i = 0; i < 100 && !p.ledgers.b.received.some(r => r.id === view.id); i++) await vi.advanceTimersByTimeAsync(100);
      const first = lookups.slice(before);
      expect(p.ledgers.b.received.find(r => r.id === view.id), `${first.length} GitHub lookups in the first half hour, ${first.filter(l => !l.ok).length} refused`).toMatchObject({ status: "verified" });
      await vi.advanceTimersByTimeAsync(t0 + 48 * 60 * 60_000 - Date.now());
      p.engines.b.stop();

      const hourly = Array.from({ length: 48 }, (_, h) => lookups.slice(before).filter(l => l.at >= t0 + h * 3_600_000 && l.at < t0 + (h + 1) * 3_600_000).length);
      const seen = `GitHub lookups per hour: ${hourly.join(" ")}`;
      expect(lookups.filter(l => !l.ok), seen).toEqual([]);
      // The re-check's 30 an hour, and the new contact's one.
      expect(Math.max(...hourly), seen).toBeLessThanOrEqual(31);
      const proofs = [...many.values()].map(l => l.received[0]);
      expect(proofs.filter(r => r.status !== "verified"), "none left unconfirmed").toEqual([]);
      expect(proofs.filter(r => r.checkedAt < at + 24 * 3600), "each checked again on the second day").toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  }, 120_000);

  it("what the contact verifies is shown only where identities are supported, and forgotten with the chat", async () => {
    const { engines } = await shared();
    engines.b.ready("chat");
    await vi.waitFor(() => expect(engines.a.linkView("chat", true)!.contactProviders).toEqual(["fake-key"]));
    expect(engines.a.linkView("chat", false)!.contactProviders).toBeUndefined();
    engines.a.forget("chat");
    expect(engines.a.linkView("chat", true)!.contactProviders).toBeUndefined();
  });

  /**
   * The engine builds a chat's view again only when that chat is named: the contact's hello changes nothing stored, so
   * without its own emit the composer kept not saying which identities the contact cannot verify.
   */
  it("the contact's word on what it verifies draws that chat again", async () => {
    const p = pair();
    await clearStorage();
    const host = p.host("a");
    p.engines.a = new IdentityProofs(host, () => p.state.providers.a);
    await p.engines.a.load(); await p.engines.b.load();
    p.engines.b.ready("chat");
    await vi.waitFor(() => expect(host.emit).toHaveBeenCalledWith("chat"));
    expect(p.engines.a.linkView("chat", true)!.contactProviders).toEqual(["fake-key"]);
    // The same word again on the same connection changes nothing.
    vi.mocked(host.emit).mockClear();
    await p.engines.a.frame("chat", { t: "idp-hello", providers: ["fake-key"] });
    expect(host.emit).not.toHaveBeenCalled();
  });

  /**
   * Each contact says hello on each connection, and an emit has the engine look over every chat's proofs again (the DID's
   * list, the public profiles kept): ~2 ms at 2,000 chats, so seconds when they all connect. The hello redraws its chat.
   */
  it("the contact's hello builds only that chat's view again, with no emit", async () => {
    const p = pair();
    await clearStorage();
    const host = { ...p.host("a"), redraw: vi.fn() };
    p.engines.a = new IdentityProofs(host, () => p.state.providers.a);
    await p.engines.a.load(); await p.engines.b.load();
    vi.mocked(host.emit).mockClear();
    p.engines.b.ready("chat");
    await vi.waitFor(() => expect(host.redraw).toHaveBeenCalledWith("chat"));
    expect(p.engines.a.linkView("chat", true)!.contactProviders).toEqual(["fake-key"]);
    expect(host.emit).not.toHaveBeenCalled();
  });
});
