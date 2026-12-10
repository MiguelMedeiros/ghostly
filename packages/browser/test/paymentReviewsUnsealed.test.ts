import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentAdapter, PaymentReview, PaymentTarget } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { dropDataKey, setDataKey } from "../src/engine/dataKey";
import { PaymentCoordinator } from "../src/engine/paymentAdapters/coordinator";
import { intentRepository } from "../src/engine/paymentAdapters/persistence";
import { STORES, transact } from "../src/shared/idb";
import { TEST_MINT } from "../src/shared/mints";
// covers: payments.chat.review, wallet.cashu.mint.manage

/**
 * On a profile with a passphrase (the CLI's, with the data key set) a Cashu review's prepared swap and token are sealed.
 * Every wallet refresh and every review made for a request read every review ever made, and opened each one's sealed
 * fields to keep only its `review`, which is never sealed: 92 ms at 1,000 reviews and 517 ms at 5,000 on the CLI's store.
 * Those reads take the reviews alone now, and open nothing.
 */
const REVIEWS = 40;

function review(i: number): PaymentReview {
  return { id: `review-${i}`, linkId: "chat", payee: "peer", amount: 10, fee: 2, feeCap: 2, state: "settled", createdAt: Date.now(), requestId: `request-${i}`,
    expiresAt: Date.now() + 60_000, method: "cashu", network: "cashu-test", provider: TEST_MINT, address: "request", asset: "BTC", unit: "sat" } as PaymentReview;
}

/** WebCrypto decrypts while `work` runs: each is one sealed field opened. */
async function decrypts(work: () => Promise<unknown>): Promise<number> {
  const spy = vi.spyOn(crypto.subtle, "decrypt");
  try { await work(); return spy.mock.calls.length; } finally { spy.mockRestore(); }
}

beforeEach(async () => {
  setDataKey(await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
  await transact([STORES.settings, STORES.proofs, STORES.intents], (s) => { s[STORES.settings].clear(); s[STORES.proofs].clear(); s[STORES.intents].clear(); });
  for (let i = 0; i < REVIEWS; i++) await intentRepository.put({ review: review(i), prepared: { mint: TEST_MINT, token: `cashuB${"x".repeat(200)}`, swap: { inputs: [] } } });
  vi.stubGlobal("fetch", async () => { throw new TypeError("Failed to fetch"); });
});
afterEach(() => { dropDataKey(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("sealed payment reviews", () => {
  it("are stored sealed, and a review read by id opens its prepared swap and token", async () => {
    const stored = await new Promise<{ prepared: { token: unknown } }>((resolve, reject) => {
      void transact([STORES.intents], (s) => { const req = s[STORES.intents].get("review-0"); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
    });
    expect(typeof stored.prepared.token).not.toBe("string");
    expect(await intentRepository.get("review-0")).toMatchObject({ prepared: { token: `cashuB${"x".repeat(200)}` } });
  });

  it("a wallet refresh carries every review and opens none of them", async () => {
    await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [TEST_MINT], mintsInitialized: true });
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false, nativeTransports: {} } as never);
    const engine = node as unknown as { settings: object; refreshWallet(): Promise<void> };
    engine.settings = { ...engine.settings, ...await db.getSettings() };
    expect(await decrypts(() => engine.refreshWallet())).toBe(0);
    expect(node.getState().wallet.intents?.map((r) => r.id).sort()).toEqual(Array.from({ length: REVIEWS }, (_, i) => `review-${i}`).sort());
  });

  it("a review made for a request checks the earlier ones without opening them, and still refuses a second payment", async () => {
    const adapter: PaymentAdapter = { method: "arkade", prepare: vi.fn(async () => ({ fee: 1, prepared: {} })), execute: vi.fn(), reconcile: vi.fn() } as unknown as PaymentAdapter;
    const coordinator = new PaymentCoordinator(intentRepository, [adapter]);
    const target: PaymentTarget = { method: "arkade", network: "regtest", provider: "http://127.0.0.1:43010", asset: "BTC", unit: "sat", address: "tark1testdestination", expiresAt: Date.now() + 60_000 };
    expect(await decrypts(() => coordinator.prepare(target, 100, 2, { payee: "peer", requestId: "fresh", linkId: "chat" }))).toBe(0);
    await expect(coordinator.prepare(target, 100, 2, { payee: "peer", requestId: "request-3", linkId: "chat" })).rejects.toThrow();
  });
});
