// covers: wallet.lightning.sources
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORES, transact } from "../src/shared/idb";
import type { CashuWallet } from "../src/engine/wallet";
import { INVOICE_PACE } from "../src/engine/invoicePace";
import { cashuMint, CASHU_MINT_SOURCE } from "../src/engine/paymentAdapters/providers/cashuMint";
import { LndLightning, type LndTransport } from "../src/engine/paymentAdapters/providers/lnd";
import { lnd } from "../src/engine/paymentAdapters/providers/lndProvider";
import { LightningService, lightningJournalWritten, type LightningEvents } from "../src/engine/paymentAdapters/providers/lightningService";
import { FakeLndNode, bakeMacaroon } from "./helpers/fakeLnd";

/**
 * A Lightning card's source (LND, NWC, Breez, WebLN, Fedimint) answers "expired" as soon as its clock passes the
 * invoice's expiry. The journal booked that at once and never asked again, so a payment settling at the boundary (an
 * HTLC in flight, or the node's clock a few seconds behind) reached the node while the chat request never closed, and
 * the payer's "I paid" answered false. A source's "expired" now counts only past the expiry and its grace, as the view
 * (`shownExpiredAt`) and the Cashu quotes already wait; until then the invoice stays open and is asked about. An
 * "expired" before the expiry is the node's final word (cancelled, failed) and is booked at once. The real
 * LND provider over an in-memory node; nothing leaves the process.
 */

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

/** An in-memory LND node; `lookups`: every invoice lookup asked of it. */
function lndNode() {
  const node = new FakeLndNode();
  const lookups: string[] = [];
  const inner = node.transport();
  const transport: LndTransport = {
    request: async (request) => {
      if (request.method === "GET" && request.path.startsWith("/v1/invoice/")) lookups.push(request.path);
      return inner.request(request);
    },
    close: () => {},
  };
  return { node, lookups, transport };
}

async function card(at: ReturnType<typeof lndNode>) {
  const events = { changed: vi.fn(), received: vi.fn(), resolved: vi.fn() } satisfies LightningEvents;
  const descriptor = { ...lnd, create: async () => new LndLightning(at.transport, { receive: true, send: true, balance: true }) };
  const lightning = new LightningService("testnet", () => [cashuMint, descriptor], () => ({ platform: "web", cashu: { balance: async () => 0 } as unknown as CashuWallet }), events, CASHU_MINT_SOURCE);
  services.push(lightning);
  await lightning.start();
  await lightning.sources.set("lnd", { url: "https://127.0.0.1:1", macaroon: MACAROON });
  await lightning.recover();
  await advance(1000);
  expect(lightning.view).toMatchObject({ providerId: "lnd", status: "ready" });
  return { lightning, events };
}
const stored = async (lightning: LightningService, hash: string) => (await lightning.list()).find((op) => op.paymentHash === hash)?.state;

describe("a Lightning card's invoice its source calls expired", () => {
  it("settled at the boundary, inside the grace: booked paid, and the payer's \"I paid\" is heard", async () => {
    const at = lndNode();
    const { lightning, events } = await card(at);
    const created = await lightning.createInvoice(100, { paymentId: "request-1" });
    // The Receive screen shows it 20 s before it expires.
    await advance(created.expiresAt - 20_000 - Date.now());
    expect(await lightning.watch(created.invoice)).toBe(true);
    await advance(25_000);
    expect(Date.now()).toBeGreaterThan(created.expiresAt);
    // The node already answers "expired" (its clock is past the expiry); the grace has not run out.
    const at5 = await stored(lightning, created.paymentHash);
    // The HTLC in flight at the boundary settles now.
    at.node.settle(created.paymentHash);
    const checked = await lightning.check(created.invoice);
    await advance(INVOICE_PACE.expiryGraceMs + 60_000);
    const final = await stored(lightning, created.paymentHash);
    expect({ at5, checked, final, received: events.received.mock.calls.length }).toEqual({ at5: "open", checked: true, final: "paid", received: 1 });
    expect(events.received).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "request-1", providerId: "lnd" }));
  }, 60_000);

  it("settled inside the grace with nobody saying so: the paced asks still find it", async () => {
    const at = lndNode();
    const { lightning, events } = await card(at);
    const created = await lightning.createInvoice(100, { paymentId: "request-2" });
    await advance(created.expiresAt - 20_000 - Date.now());
    expect(await lightning.watch(created.invoice)).toBe(true);
    await advance(30_000);
    at.node.settle(created.paymentHash);
    await advance(INVOICE_PACE.expiryGraceMs);
    expect(await stored(lightning, created.paymentHash)).toBe("paid");
    expect(events.received).toHaveBeenCalledOnce();
  }, 60_000);

  it("never paid: booked expired once the grace runs out, and asked no more", async () => {
    const at = lndNode();
    const { lightning, events } = await card(at);
    const created = await lightning.createInvoice(100);
    await advance(created.expiresAt - 20_000 - Date.now());
    expect(await lightning.watch(created.invoice)).toBe(true);
    await advance(30_000);
    expect(await stored(lightning, created.paymentHash), "inside the grace").toBe("open");
    await advance(INVOICE_PACE.expiryGraceMs + 60_000);
    expect(await stored(lightning, created.paymentHash), "past the grace").toBe("expired");
    expect(lightning.view.recent.find((op) => op.paymentHash === created.paymentHash)?.state).toBe("expired");
    const after = at.lookups.length;
    await advance(60 * 60_000, 10_000);
    expect(at.lookups.length - after, "expired: asked no more").toBe(0);
    expect(await lightning.check(created.invoice)).toBe(false);
    expect(events.received).not.toHaveBeenCalled();
  }, 120_000);

  it("never paid and nobody watching: expired after the grace on the slow pace too", async () => {
    const at = lndNode();
    const { lightning } = await card(at);
    const created = await lightning.createInvoice(100);
    await advance(created.expiresAt + INVOICE_PACE.expiryGraceMs + 2 * INVOICE_PACE.slowMs - Date.now(), 10_000);
    expect(await stored(lightning, created.paymentHash)).toBe("expired");
    const after = at.lookups.length;
    await advance(60 * 60_000, 10_000);
    expect(at.lookups.length - after, "expired: asked no more").toBe(0);
  }, 120_000);

  it("cancelled on the node before its expiry: booked expired at once, and asked no more", async () => {
    const at = lndNode();
    const { lightning, events } = await card(at);
    const created = await lightning.createInvoice(100);
    expect(await lightning.watch(created.invoice)).toBe(true);
    await advance(60_000);
    expect(await stored(lightning, created.paymentHash)).toBe("open");
    // Its "expired" before the expiry is a final state on the node (LND CANCELED): nothing can pay it any more.
    at.node.invoices.get(created.paymentHash)!.state = "CANCELED";
    await advance(INVOICE_PACE.fastMs + 1000);
    expect(Date.now()).toBeLessThan(created.expiresAt);
    expect(await stored(lightning, created.paymentHash)).toBe("expired");
    const after = at.lookups.length;
    await advance(10 * 60_000, 10_000);
    expect(at.lookups.length - after, "expired: asked no more").toBe(0);
    expect(await lightning.check(created.invoice)).toBe(false);
    expect(events.received).not.toHaveBeenCalled();
  }, 120_000);

  it("said expired exactly at its expiry: that is the boundary, so it stays open and is asked through the grace", async () => {
    const at = lndNode();
    const { lightning } = await card(at);
    const created = await lightning.createInvoice(100);
    await advance(created.expiresAt - Date.now(), 10_000);
    expect(Date.now()).toBe(created.expiresAt);
    at.node.invoices.get(created.paymentHash)!.state = "CANCELED";
    const before = at.lookups.length;
    expect(await lightning.check(created.invoice)).toBe(true);
    expect(at.lookups.length - before, "asked at the expiry").toBe(1);
    expect(await stored(lightning, created.paymentHash), "at the expiry").toBe("open");
    await advance(INVOICE_PACE.expiryGraceMs / 2);
    expect(await stored(lightning, created.paymentHash), "inside the grace").toBe("open");
    expect(at.lookups.length - before, "asked inside the grace").toBeGreaterThan(1);
    await advance(INVOICE_PACE.expiryGraceMs);
    expect(await stored(lightning, created.paymentHash), "past the grace").toBe("expired");
  }, 120_000);
});
