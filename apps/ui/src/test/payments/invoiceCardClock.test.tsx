// covers: payments.lightning.invoice-card
// A Lightning invoice card's clock: it draws the card again only when its expiry line changes, and never once the
// invoice expired, was paid or is pending, when nothing on it changes with time.
import { Profiler } from "react";
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeInvoice } from "@ghostly/browser/engine/paymentAdapters/providers/testing";
import { decodeBolt11 } from "@ghostly/core";
import type { WalletView } from "@ghostly/browser/shared/types";
import { InvoiceBubble } from "../../components/InvoiceBubble";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { lightningSource } from "./fixtures";

// A second at a time: each card's draw is its own, not batched with the others' in one.
const advance = (ms: number) => { for (let t = 0; t < ms; t += 1_000) act(() => { vi.advanceTimersByTime(Math.min(1_000, ms - t)); }); };

describe("a Lightning invoice card's clock", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-05T12:00:00Z") });
    fakeEngine.setState({ links: [linkView()], wallet: { lightning: lightningSource({ mode: "testnet", providerId: "fake-lightning" }) } });
  });
  afterEach(() => { vi.useRealTimers(); });

  function draw(invoice: string, n = 1) {
    let draws = 0;
    const money = { type: "lightning", invoice: decodeBolt11(invoice)!, rest: "" } as const;
    const view = renderApp(
      <Profiler id="cards" onRender={() => { draws++; }}>
        {Array.from({ length: n }, (_, i) => <InvoiceBubble key={i} money={money} mine={false} peerPubKey="peer" />)}
      </Profiler>,
    );
    return { ...view, draws: () => draws };
  }

  it("draws expired cards no more while they stay on screen", () => {
    const { draws } = draw(fakeInvoice(2_000, new Uint8Array(32).fill(1), "", 60), 10);
    advance(61_000);
    expect(screen.getAllByTestId("invoice-bubble")[0]).toHaveTextContent("Expired");
    const before = draws();
    advance(10 * 60_000);
    expect(draws() - before).toBe(0);
  });

  it("draws a paid card no more", () => {
    const invoice = fakeInvoice(2_000, new Uint8Array(32).fill(2));
    const paymentHash = decodeBolt11(invoice)!.paymentHash!;
    type Op = NonNullable<WalletView["lightning"]>["recent"][number];
    const paid: Op = { direction: "out", providerId: "fake-lightning", mode: "testnet", paymentHash, invoice, amount: 2_000, expiresAt: 0, createdAt: Date.now(), state: "paid" };
    fakeEngine.setState({ links: [linkView()], wallet: { lightning: lightningSource({ mode: "testnet", providerId: "fake-lightning", recent: [paid] } as never) } });
    const { draws } = draw(invoice);
    expect(screen.getByTestId("invoice-paid")).toBeInTheDocument();
    const before = draws();
    advance(10 * 60_000);
    expect(draws() - before).toBe(0);
  });

  it("says the time it is now when a pending payment fails, after the clock stood still", () => {
    const invoice = fakeInvoice(2_000, new Uint8Array(32).fill(4), "", 600);
    const paymentHash = decodeBolt11(invoice)!.paymentHash!;
    type Op = NonNullable<WalletView["lightning"]>["recent"][number];
    const op = (state: Op["state"]): Op => ({ direction: "out", providerId: "fake-lightning", mode: "testnet", paymentHash, invoice, amount: 2_000, expiresAt: 0, createdAt: Date.now(), state });
    const source = (recent: Op[]) => lightningSource({ mode: "testnet", providerId: "fake-lightning", recent } as never);
    fakeEngine.setState({ links: [linkView()], wallet: { lightning: source([op("pending")]) } });
    const { engine } = draw(invoice);
    expect(screen.getByTestId("invoice-pending")).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    act(() => engine.update({ wallet: { lightning: source([op("failed")]) } }));
    expect(screen.getByTestId("invoice-bubble")).toHaveTextContent("Expires in 5 min");
  });

  it("draws an open card when its expiry line changes, and turns it expired on time", () => {
    // An hour: "Expires in 60 min" turns "59 min" 30 s in, then once a minute.
    const { draws } = draw(fakeInvoice(2_000, new Uint8Array(32).fill(3)));
    const card = screen.getByTestId("invoice-bubble");
    expect(card).toHaveTextContent("Expires in 60 min");
    const before = draws();
    advance(29_000);
    expect(draws() - before).toBe(0);
    advance(2_000);
    expect(card).toHaveTextContent("Expires in 59 min");
    advance(10 * 60_000);
    // One draw a minute, not four.
    expect(draws() - before).toBe(11);
    expect(card).toHaveTextContent("Expires in 49 min");
    advance(50 * 60_000);
    expect(card).toHaveTextContent("Expired");
    expect(screen.queryByTestId("invoice-pay")).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("turns Expired on the second it expires, not at the next 15 s step", () => {
    draw(fakeInvoice(2_000, new Uint8Array(32).fill(6), "", 80));
    const card = screen.getByTestId("invoice-bubble");
    advance(79_000);
    expect(card).not.toHaveTextContent("Expired");
    advance(1_000);
    expect(card).toHaveTextContent("Expired");
  });

  it("says Expired within a minute of waking from a sleep past its expiry", () => {
    draw(fakeInvoice(2_000, new Uint8Array(32).fill(5), "", 86_400));
    // asleep: the wall clock moves on, no timer runs
    vi.setSystemTime(Date.now() + 2 * 86_400_000);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByTestId("invoice-bubble")).toHaveTextContent("Expired");
  });

  it("leaves no timer behind once the card is gone", () => {
    const { unmount } = draw(fakeInvoice(2_000, new Uint8Array(32).fill(7)));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
