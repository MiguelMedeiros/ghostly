import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORES, transact } from "../src/shared/idb";
import type { CashuWallet } from "../src/engine/wallet";
import { cashuMint, CASHU_MINT_SOURCE } from "../src/engine/paymentAdapters/providers/cashuMint";
import type { LightningProviderDescriptor } from "../src/engine/paymentAdapters/providers/lightning";
import { LightningService, lightningJournalWritten, type LightningEvents } from "../src/engine/paymentAdapters/providers/lightningService";
import { FakeLightningProvider, fakeInvoice, fakeLightning } from "../src/engine/paymentAdapters/providers/testing";
// covers: wallet.lightning.card

/**
 * An invoice that expires after its quote was shown is refused at Pay, before the card's source is asked and before
 * a "sending" entry is written. The quote refused an expired invoice, but Pay did not read its expiry again: a card
 * other than the Cashu mints (NWC, LND, Core Lightning, WebLN…) handed it to its source, whose refusal could then be
 * read as "No answer from the source" and left the entry being checked.
 */

async function settle() { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); }
async function advance(ms: number, step = 1000) {
  for (let left = ms; left > 0; left -= step) { await vi.advanceTimersByTimeAsync(Math.min(step, left)); await settle(); }
}
const services: LightningService[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  await transact([STORES.settings], (s) => { s[STORES.settings].clear(); });
  lightningJournalWritten();
});
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop();
  vi.useRealTimers();
});

const hash = () => crypto.getRandomValues(new Uint8Array(32));

async function card() {
  const provider = new FakeLightningProvider({ behaviour: "settle" });
  const events: LightningEvents = { changed: vi.fn(), received: vi.fn(), resolved: vi.fn() };
  const descriptor: LightningProviderDescriptor = { ...fakeLightning, fields: [], validate: undefined, create: async () => provider };
  const lightning = new LightningService("testnet", () => [cashuMint, descriptor], () => ({ platform: "web", cashu: { balance: async () => 0 } as unknown as CashuWallet }), events, CASHU_MINT_SOURCE);
  services.push(lightning);
  await lightning.start();
  await lightning.sources.set(fakeLightning.id, {});
  await advance(1_000);
  expect(lightning.view).toMatchObject({ status: "ready", balance: 100_000 });
  return { lightning, provider };
}

describe("a Lightning card's Pay of an invoice that expired after its quote", () => {
  it("is refused as expired: the source is never asked and no entry is written", async () => {
    const at = await card();
    const payInvoice = vi.spyOn(at.provider, "payInvoice");
    const quote = await at.lightning.quote(fakeInvoice(2_000, hash(), "", 60));
    // The review sheet stays open past the invoice's expiry.
    vi.setSystemTime(Date.now() + 61_000);
    await expect(at.lightning.pay(quote.quote)).rejects.toMatchObject({ engineCode: "invoiceExpired" });
    expect(payInvoice).not.toHaveBeenCalled();
    await advance(2_000);
    expect(at.lightning.view.recent).toEqual([]);
  });

  it("one still valid at Pay is paid", async () => {
    const at = await card();
    const quote = await at.lightning.quote(fakeInvoice(2_000, hash(), "", 60));
    vi.setSystemTime(Date.now() + 30_000);
    expect(await at.lightning.pay(quote.quote)).toBe(true);
    expect(at.lightning.view.recent[0]).toMatchObject({ amount: 2_000, state: "paid" });
  });
});
