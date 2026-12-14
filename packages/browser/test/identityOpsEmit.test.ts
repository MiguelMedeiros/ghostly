import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { identityStatement, newIdentityBinding, type IdentityLedger, type VerifiedIdentity } from "@ghostly/core";
import { IdentityOps } from "../src/engine/identityOps";
import { STORES, transact } from "../src/shared/idb";
import { fakeKey, fakeKeySign, fakeKeySubject } from "../src/proofs/testing";
// covers: proofs.binding, profiles.public

// The proof-key seed is sealed with a 600k-iteration PBKDF2 key: a cheap reversible seal keeps the test fast.
vi.mock("../src/engine/paymentAdapters/persistence", async importOriginal => {
  const real = await importOriginal<typeof import("../src/engine/paymentAdapters/persistence")>();
  const mix = (bytes: Uint8Array, password: string) => bytes.map((b, i) => b ^ password.charCodeAt(i % password.length));
  return {
    ...real,
    sealSeed: async (seed: string, password: string) => ({ version: 1, salt: [], iv: [], ciphertext: [...mix(new TextEncoder().encode(seed), password)] }),
    unsealSeed: async (sealed: { ciphertext: number[] }, password: string) => new TextDecoder().decode(mix(new Uint8Array(sealed.ciphertext), password)),
  };
});

/** A contact's proof, verified. */
function received() {
  const { binding } = newIdentityBinding({ provider: "fake-key", subject: fakeKeySubject(), validitySeconds: 30 * 86_400 });
  const now = Math.floor(Date.now() / 1000);
  return { id: identityStatement(binding).id, binding, evidence: { sig: "A".repeat(86) }, verified: { provider: "fake-key", subject: binding.subject } as VerifiedIdentity,
    presenter: "p", audience: "a", context: "c".repeat(64), verifiedAt: now, checkedAt: now, status: "verified" as const };
}

/** The identity side of an engine over `chats` paired chats, each holding two of the contact's proofs; its reads of a chat counted. */
async function engine(chats: number, { ownTask = false } = {}) {
  await transact([STORES.settings], stores => stores[STORES.settings].clear());
  const links = new Map<string, { stored: Record<string, unknown> }>();
  const reads = { count: 0 };
  const node = {
    links, settings: {}, networkOn: false, options: {},
    chatChanged: () => {}, metaChanged: () => {}, cueFeedback: () => {},
    stateSnapshot: { allChatsChanged: () => {} },
    // `ownTask`: each write ends in a task of its own, as an IndexedDB transaction does.
    storage: { updateIdentities: async (id: string, change: (l: IdentityLedger) => IdentityLedger) => {
      if (ownTask) await new Promise(resolve => setTimeout(resolve, 0));
      return change(links.get(id)!.stored.identities as IdentityLedger);
    } },
    transport: { publish: async () => {}, resolve: async () => null, publishPayload: async () => {} },
  };
  const ops = new IdentityOps(node as never);
  (ops.identities as unknown as { providers: () => unknown[] }).providers = () => [fakeKey];
  await ops.identities.load();
  const own: string[] = [];
  for (let i = 0; i < 4; i++) {
    const { draftId, binding } = ops.identities.begin({ provider: "fake-key", subject: fakeKeySubject() });
    own.push((await ops.identities.complete({ draftId, evidence: fakeKeySign(identityStatement(binding)) })).id);
  }
  for (let c = 0; c < chats; c++) {
    const identities: IdentityLedger = { challenges: [], received: [received(), received()],
      shared: own.map(id => ({ id, provider: "fake-key", subject: "s", account: "s", status: "accepted" as const, at: 1 })) };
    const live = { stored: { id: `l${c}`, profile: true, identities, pairedPeerKey: "p" } };
    links.set(`l${c}`, new Proxy(live, { get: (t, k) => { if (k === "stored") reads.count++; return Reflect.get(t, k); } }));
  }
  await ops.did.load();
  ops.publicProfiles.start();
  const emit = (linkId: string) => (ops.identities as unknown as { host: { emit(l?: string): void } }).host.emit(linkId);
  return { ops, own, reads, emit };
}

describe("an identity change in one chat", () => {
  /**
   * Every change of a chat's identities (a proof presented, checked, shared) has the DID and the public profiles look the
   * profile's own proofs over again. They read them as the Identities page does, with every chat's count of where each is
   * shared: every chat went over again for each identity the DID lists, twice (82,000 reads, ~55 ms at 2,000 chats with 32 listed).
   */
  it("reads each chat as often however many identities the DID lists", async () => {
    const perEmit = async (listed: number) => {
      const { ops, own, reads, emit } = await engine(20);
      for (const id of own.slice(0, listed)) await ops.did.setListed({ id, listed: true });
      ops.did.start();
      emit("l0");
      reads.count = 0;
      emit("l1");
      const count = reads.count;
      // The DID still lists them, and the public profiles still keep the profile's own identities.
      expect(ops.did.view()).toMatchObject({ listed: own.slice(0, listed), alsoKnownAs: listed ? [`urn:ghostly-test:${fakeKeySubject()}`] : [] });
      expect(ops.ownProfileSubjects()).toEqual(ops.identities.views().map(v => ({ provider: v.provider, subject: v.verified.subject })));
      ops.did.stop(); ops.publicProfiles.stop();
      return count;
    };
    const none = await perEmit(0);
    expect(await perEmit(4)).toBe(none);
    // The contacts' verified proofs are looked over by the public profiles and their posts once the changes pause (below).
    expect(none).toBeLessThanOrEqual(20 * 6);
  });

  /**
   * Removing a proof withdraws it from every chat it is shared in, one write each, and each write is a change of that
   * chat's identities: the public profiles and their posts went over every chat's proofs again after each one, every chat
   * read twice per chat (7 s at 2,000 chats whose contacts each shared a proof). They drop what is no longer theirs at
   * most once in 50 ms.
   */
  it("goes over every chat's proofs once in 50 ms, not once per chat, when a proof shared in every chat is removed", async () => {
    const { ops, own } = await engine(200, { ownTask: true });
    const prunes = vi.spyOn(ops.publicProfiles, "prune");
    const posts = vi.spyOn(ops.publicActivity, "prune");
    const started = performance.now();
    await ops.identities.remove({ id: own[0] });
    const took = performance.now() - started;
    expect(ops.identities.views().map(v => v.id)).toEqual(own.slice(1));
    // Still dropped, once the removal's writes are done: at most once in each 50 ms it took, not once per chat.
    await vi.waitFor(() => expect(posts).toHaveBeenCalled());
    expect(prunes).toHaveBeenCalled();
    expect(posts.mock.calls.length).toBeLessThanOrEqual(Math.ceil(took / 50) + 1);
    expect(prunes.mock.calls.length).toBeLessThanOrEqual(Math.ceil(took / 50) + 1);
    ops.did.stop(); ops.publicProfiles.stop();
  });
});
