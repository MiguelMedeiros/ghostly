import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { seedSigner, signAppRevocation, toZ32 } from "@ghostly/core";
import { STORES, openDb, transact, wrap } from "../src/shared/idb";
import { markRestoredApps, markRestoredWallet, restoredAppRow, restoredWalletRow } from "../src/shared/restoredRows";
// covers: backup.profile.file, headless.backup

const proof = (secret: string, extra: Record<string, unknown> = {}) => ({ mint: "https://mint.example", id: "009a1f293253e41e", amount: 64, secret, C: "02ab", ...extra });
const intent = (id: string, state: string) => ({ review: { id, state, amount: 21 }, prepared: { mint: "https://mint.example" } });
const all = async (store: string) => wrap((await openDb()).transaction(store, "readonly").objectStore(store).getAll());

it("a row of a restored wallet: free ecash is to be checked, a swap is a copy's, an unfinished attempt is unknown, an on-chain review never approved is cancelled", () => {
  expect(restoredWalletRow(STORES.proofs, proof("free"))).toEqual(proof("free", { unchecked: true }));
  expect(restoredWalletRow(STORES.proofs, proof("held", { reserved: true })), "ecash a payment holds is left to that payment").toEqual(proof("held", { reserved: true }));
  expect(restoredWalletRow(STORES.swaps, { id: "swap-1", kind: "send" })).toEqual({ id: "swap-1", kind: "send", restored: true });
  // A Lightning payment or an invoice in flight is a copy's too: what it brings is checked like the copy's ecash.
  expect(restoredWalletRow(STORES.melts, { quote: "melt-1", secrets: ["a"] })).toEqual({ quote: "melt-1", secrets: ["a"], restored: true });
  expect(restoredWalletRow(STORES.quotes, { quote: "q-1", paid: true })).toEqual({ quote: "q-1", paid: true, restored: true });
  for (const state of ["pending", "submitted", "unknown"]) expect((restoredWalletRow(STORES.intents, intent("a", state)) as ReturnType<typeof intent>).review.state).toBe("unknown");
  for (const state of ["settled", "failed"]) expect(restoredWalletRow(STORES.intents, intent("a", state))).toEqual(intent("a", state));
  // An on-chain review never approved is cancelled: a restored profile never sends it. Approved ones are unknown, as above.
  const onchain = (state: string) => ({ review: { id: "b", state, method: "bitcoin", amount: 21 }, prepared: { txid: "ab", signed: "00" } });
  expect(restoredWalletRow(STORES.intents, onchain("pending"))).toEqual({ ...onchain("pending"), review: { ...onchain("pending").review, state: "cancelled" } });
  for (const state of ["submitted", "unknown"]) expect((restoredWalletRow(STORES.intents, onchain(state)) as ReturnType<typeof onchain>).review.state).toBe("unknown");
  for (const state of ["settled", "failed", "cancelled"]) expect(restoredWalletRow(STORES.intents, onchain(state))).toEqual(onchain(state));
  for (const method of ["cashu", "lightning", "ark"]) expect((restoredWalletRow(STORES.intents, { review: { id: "c", state: "pending", method } }) as ReturnType<typeof intent>).review.state, method).toBe("unknown");
  // Anything else is kept as it is.
  expect(restoredWalletRow(STORES.payments, { id: "p", state: "pending" })).toEqual({ id: "p", state: "pending" });
  expect(restoredWalletRow(STORES.proofs, null)).toBe(null);
});

it("a database that came back whole is marked in place, once or twice the same", async () => {
  await openDb();
  await transact([STORES.proofs, STORES.swaps, STORES.intents, STORES.payments, STORES.melts, STORES.quotes], (s) => {
    s[STORES.proofs].put(proof("free"));
    s[STORES.proofs].put(proof("held", { reserved: true }));
    s[STORES.swaps].put({ id: "swap-1", mint: "https://mint.example", kind: "send", swap: { inputs: [] }, createdAt: 1 });
    s[STORES.intents].put(intent("open", "submitted"));
    s[STORES.intents].put(intent("done", "settled"));
    s[STORES.intents].put({ review: { id: "review", state: "pending", method: "bitcoin", amount: 21 }, prepared: { txid: "ab", signed: "00" } });
    s[STORES.payments].put({ id: "p", state: "pending" });
    s[STORES.melts].put({ quote: "melt-1", mint: "https://mint.example", secrets: ["held"], outputs: [] });
    s[STORES.quotes].put({ quote: "q-1", mint: "https://mint.example", amount: 21, paid: true, outputs: [] });
  });
  for (let round = 0; round < 2; round++) {
    await markRestoredWallet();
    expect(await all(STORES.proofs)).toEqual(expect.arrayContaining([proof("free", { unchecked: true }), proof("held", { reserved: true })]));
    expect(await all(STORES.swaps)).toEqual([{ id: "swap-1", mint: "https://mint.example", kind: "send", swap: { inputs: [] }, createdAt: 1, restored: true }]);
    expect((await all(STORES.intents) as ReturnType<typeof intent>[]).map((i) => [i.review.id, i.review.state]).sort()).toEqual([["done", "settled"], ["open", "unknown"], ["review", "cancelled"]]);
    expect(await all(STORES.payments)).toEqual([{ id: "p", state: "pending" }]);
    expect(await all(STORES.melts)).toEqual([{ quote: "melt-1", mint: "https://mint.example", secrets: ["held"], outputs: [], restored: true }]);
    expect(await all(STORES.quotes)).toEqual([{ quote: "q-1", mint: "https://mint.example", amount: 21, paid: true, outputs: [], restored: true }]);
  }
});

describe("a restored profile's apps", () => {
  const publisher = seedSigner(new Uint8Array(32).fill(1));
  const ref = `${toZ32(publisher.publicKey)}/chess`;
  const index = { ghostlyStore: 1, key: "k", name: "Ghostly Official", kind: "curated", sequence: 999_999, expires: 1, apps: [], removed: [], revoked: [] };
  const added = { key: "k", url: "https://raw.githubusercontent.com/ghostly/store/HEAD/ghostly-store.json", addedAt: 1, preloaded: true as const };
  const cached = { ...added, index, digest: "d", fetchedAt: 2, seen: { sequence: 999_999, digest: "d" }, equivocation: { sequence: 1, digest: "e", at: 1 }, problem: "rollback" };
  async function revocations() {
    const signed = await signAppRevocation({ ghostlyRevoke: 1, app: ref, upTo: 1 }, publisher);
    // Its statement changed after it was signed: the signature is no longer its publisher's.
    return { signed, forged: { ...signed, statement: { ...signed.statement, upTo: 9 } } };
  }

  it("a store added keeps where it is read and the person's choices, never an index nor what was taken of one", () => {
    expect(restoredAppRow(STORES.appStores, cached)).toEqual(added);
    const removed = { ...added, removed: true, copyUrl: "https://raw.githubusercontent.com/ghostly/store/abc/ghostly-store.json" };
    expect(restoredAppRow(STORES.appStores, { ...removed, seen: { sequence: 999_999, digest: "d" } })).toEqual(removed);
  });

  it("an installed app keeps only the revocations its publisher signed", async () => {
    const { signed, forged } = await revocations();
    expect(restoredAppRow(STORES.apps, { ref, revocations: [signed, forged] })).toEqual({ ref, revocations: [signed] });
    expect(restoredAppRow(STORES.apps, { ref, revocations: [forged] })).toEqual({ ref });
    expect(restoredAppRow(STORES.apps, { ref })).toEqual({ ref });
  });

  it("a database that came back whole is marked in place, once or twice the same", async () => {
    const { signed, forged } = await revocations();
    await openDb();
    await transact([STORES.apps, STORES.appStores], (s) => {
      s[STORES.apps].put({ ref, revocations: [signed, forged] });
      s[STORES.appStores].put(cached);
    });
    for (let round = 0; round < 2; round++) {
      await markRestoredApps();
      expect(await all(STORES.apps)).toEqual([{ ref, revocations: [signed] }]);
      expect(await all(STORES.appStores)).toEqual([added]);
    }
  });
});
