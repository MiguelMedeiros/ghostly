// covers: wallet.lightning.sources
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORES, transact } from "../src/shared/idb";
import type { CashuWallet } from "../src/engine/wallet";
import { cashuMint, CASHU_MINT_SOURCE } from "../src/engine/paymentAdapters/providers/cashuMint";
import { LndLightning, type LndTransport } from "../src/engine/paymentAdapters/providers/lnd";
import { lnd } from "../src/engine/paymentAdapters/providers/lndProvider";
import { LightningService, lightningJournalWritten, type LightningEvents } from "../src/engine/paymentAdapters/providers/lightningService";
import { FakeLndNode, bakeMacaroon } from "./helpers/fakeLnd";

/**
 * A Lightning card's open invoice and a device clock that is off. The card's node says when its invoice is over (LND
 * cancels it once its expiry passes on the node's own clock). Read against this device's clock instead, a clock two
 * hours ahead for one minute made the invoice expired for good: after the clock was set right it was never looked up
 * again, and a payment made inside its real hour was never seen (no "received", the Receive screen and history read
 * Expired). Now the node's "open" holds whatever the device clock reads, and its "expired" or "paid" counts, also with
 * the device clock behind. The real LND provider over an in-memory node with its own clock; nothing leaves the process.
 */

const HOUR = 3_600_000;
const MACAROON = bakeMacaroon(["info:read", "invoices:read", "invoices:write", "offchain:read", "offchain:write"]);
/** Fake time, a second at a time; each step lets fake-indexeddb's real macrotasks run. */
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

/** An LND card whose node keeps the right time: `ahead` is how far this device's clock is off it. */
async function card() {
  const node = new FakeLndNode();
  const clock = { ahead: 0 };
  node.clock = () => Date.now() - clock.ahead;
  const lookups: string[] = [];
  const inner = node.transport();
  const transport: LndTransport = {
    request: async (request) => {
      if (request.method === "GET" && request.path.startsWith("/v1/invoice/")) lookups.push(request.path);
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
  /** Sets this device's clock `ms` off the node's (0: right again). */
  const step = (ms: number) => { const real = node.clock(); clock.ahead = ms; vi.setSystemTime(real + ms); };
  return { lightning, events, node, lookups, step };
}
const stored = async (lightning: LightningService, hash: string) => (await lightning.list()).find((op) => op.paymentHash === hash)?.state;
const shown = (lightning: LightningService, hash: string) => lightning.view.recent.find((op) => op.paymentHash === hash)?.state;

describe("a Lightning card's open invoice with the device clock off", () => {
  it("2 h ahead for a minute, then set right: still open, looked up again, and a payment inside its hour is seen", async () => {
    const { lightning, events, node, lookups, step } = await card();
    const created = await lightning.createInvoice(100, { paymentId: "request-1" });
    await advance(10_000);
    const before = lookups.length;
    step(2 * HOUR);
    await advance(60_000);
    expect(lookups.length - before, "looked up while the clock was ahead").toBeGreaterThan(0);
    expect(await stored(lightning, created.paymentHash), "the node says open").toBe("open");
    step(0);
    const right = lookups.length;
    await advance(60_000);
    expect(lookups.length - right, "looked up after the clock was set right").toBeGreaterThan(0);
    expect(shown(lightning, created.paymentHash), "set right").toBe("open");
    node.settle(created.paymentHash);
    await advance(5 * 60_000);
    expect(await stored(lightning, created.paymentHash)).toBe("paid");
    expect(shown(lightning, created.paymentHash)).toBe("paid");
    expect(events.received).toHaveBeenCalledOnce();
    expect(events.received).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "request-1", providerId: "lnd" }));
  }, 120_000);

  it("ahead, and paid meanwhile: booked paid while the clock is still ahead", async () => {
    const { lightning, events, node, step } = await card();
    const created = await lightning.createInvoice(100);
    await advance(10_000);
    step(2 * HOUR);
    node.settle(created.paymentHash);
    await advance(2 * 60_000);
    expect(await stored(lightning, created.paymentHash)).toBe("paid");
    expect(events.received).toHaveBeenCalledOnce();
  }, 120_000);

  it("ahead, and the node cancels it: its word counts, and it stays expired once the clock is set right", async () => {
    const { lightning, events, node, lookups, step } = await card();
    const created = await lightning.createInvoice(100);
    await advance(10_000);
    step(2 * HOUR);
    node.invoices.get(created.paymentHash)!.state = "CANCELED";
    await advance(2 * 60_000);
    expect(await stored(lightning, created.paymentHash)).toBe("expired");
    step(0);
    const after = lookups.length;
    await advance(10 * 60_000, 10_000);
    expect(await stored(lightning, created.paymentHash)).toBe("expired");
    expect(lookups.length - after, "expired: asked no more").toBe(0);
    expect(events.received).not.toHaveBeenCalled();
  }, 120_000);

  it("2 h behind: the node's cancel at its real expiry is booked at once, not two hours later", async () => {
    const { lightning, events, lookups, step } = await card();
    const created = await lightning.createInvoice(100);
    await advance(10_000);
    step(-2 * HOUR);
    await advance(HOUR + 2 * 60_000, 10_000);
    expect(Date.now(), "the device clock is still before its expiry").toBeLessThan(created.expiresAt);
    expect(await stored(lightning, created.paymentHash)).toBe("expired");
    const after = lookups.length;
    await advance(30 * 60_000, 10_000);
    expect(lookups.length - after, "expired: asked no more").toBe(0);
    expect(events.received).not.toHaveBeenCalled();
  }, 120_000);

  it("the LND provider reads the node's OPEN as open with the device clock past the expiry, and its cancel as expired", async () => {
    const node = new FakeLndNode();
    const provider = new LndLightning(node.transport(), { receive: true, send: true, balance: true });
    const invoice = await provider.createInvoice(5);
    const real = Date.now();
    node.clock = () => real;
    vi.setSystemTime(real + 2 * HOUR);
    expect(await provider.invoiceStatus(invoice)).toEqual({ state: "open" });
    node.clock = () => real + HOUR;
    expect(await provider.invoiceStatus(invoice)).toEqual({ state: "expired" });
  });
});
