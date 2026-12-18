import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORES, transact } from "../src/shared/idb";
import type { CashuWallet } from "../src/engine/wallet";
import { cashuMint, CASHU_MINT_SOURCE } from "../src/engine/paymentAdapters/providers/cashuMint";
import { LndLightning, type LndTransport } from "../src/engine/paymentAdapters/providers/lnd";
import { lnd } from "../src/engine/paymentAdapters/providers/lndProvider";
import { LightningService, lightningJournalWritten, type LightningEvents } from "../src/engine/paymentAdapters/providers/lightningService";
import { FakeLndNode, bakeMacaroon } from "./helpers/fakeLnd";
// covers: wallet.lightning.sources

/*
 * An open invoice of a Lightning card is asked about at a pace counted from its last lookup, a clock reading. A device
 * clock set back (NTP, automatic date and time, a manual change) put that reading an hour ahead: the invoice was not
 * looked up for the whole step, and a payment made to it in that hour was not seen. The real LND provider over an
 * in-memory node; only `Date` moves with the step.
 */

const HOUR = 3_600_000;
const MACAROON = bakeMacaroon(["info:read", "invoices:read", "invoices:write", "offchain:read", "offchain:write"]);
/** Fake time, a second at a time, letting fake-indexeddb's real macrotasks run in between. */
async function advance(ms: number, step = 1000) {
  for (let left = ms; left > 0; left -= step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, left));
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  }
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

/** A Lightning card on an in-memory LND node that can stop answering (`down`). */
async function card() {
  const node = new FakeLndNode();
  const net = { down: false };
  const lookups: string[] = [];
  const inner = node.transport();
  const transport: LndTransport = {
    request: async (request) => {
      if (request.method === "GET" && request.path.startsWith("/v1/invoice/")) lookups.push(request.path);
      if (net.down) throw new TypeError("Failed to fetch");
      return inner.request(request);
    },
    close: () => {},
  };
  const events = { changed: vi.fn(), received: vi.fn(), resolved: vi.fn() } satisfies LightningEvents;
  const descriptor = { ...lnd, create: async () => new LndLightning(transport, { receive: true, send: true, balance: true }) };
  const lightning = new LightningService("testnet", () => [cashuMint, descriptor], () => ({ platform: "web", cashu: { balance: async () => 0 } as unknown as CashuWallet }), events, CASHU_MINT_SOURCE);
  services.push(lightning);
  await lightning.start();
  await lightning.sources.set("lnd", { url: "https://127.0.0.1:1", macaroon: MACAROON });
  await lightning.recover();
  await advance(1000);
  expect(lightning.view).toMatchObject({ providerId: "lnd", status: "ready" });
  return { lightning, events, node, net, lookups };
}

describe("an open invoice of a Lightning card after the device clock is set back an hour", () => {
  it("is looked up again within its pace, and a payment made to it is seen", async () => {
    const { lightning, events, node } = await card();
    const created = await lightning.createInvoice(100);
    await advance(10_000);
    vi.setSystemTime(Date.now() - HOUR);
    node.settle(created.paymentHash);
    await advance(10_000);
    expect(events.received).toHaveBeenCalledOnce();
  }, 60_000);

  it("whose node had stopped answering: looked up again once its wait ran out, not an hour later", async () => {
    const { lightning, events, node, net } = await card();
    const created = await lightning.createInvoice(100);
    net.down = true;
    // Two minutes of silence: the next lookup waits a minute or two.
    await advance(2 * 60_000);
    vi.setSystemTime(Date.now() - HOUR);
    net.down = false;
    node.settle(created.paymentHash);
    await advance(5 * 60_000);
    expect(events.received).toHaveBeenCalledOnce();
  }, 60_000);

  it("keeps its pace: looked up every minute, not every 4 s, while its creation lies ahead of the clock", async () => {
    const { lightning, lookups } = await card();
    await lightning.createInvoice(100);
    await advance(10 * 60_000);
    vi.setSystemTime(Date.now() - HOUR);
    const before = lookups.length;
    await advance(10 * 60_000);
    expect(lookups.length - before).toBeGreaterThanOrEqual(1);
    expect(lookups.length - before).toBeLessThanOrEqual(15);
  }, 120_000);

  it("watched just before the step, then left: back to its pace within a watch", async () => {
    const { lightning, lookups } = await card();
    const created = await lightning.createInvoice(100);
    await advance(10 * 60_000);
    expect(await lightning.watch(created.invoice)).toBe(true);
    vi.setSystemTime(Date.now() - HOUR);
    await advance(90_000);
    const before = lookups.length;
    await advance(10 * 60_000);
    expect(lookups.length - before).toBeGreaterThanOrEqual(1);
    expect(lookups.length - before).toBeLessThanOrEqual(15);
  }, 120_000);
});
