import { describe, expect, it } from "vitest";
import type { ApprovalRequest } from "../src/proofs/contract";
import { PASSPORT_ORIGIN, PUBKY_CLIENT_ID, withPubkyApproval } from "../src/proofs/pubky";
// covers: proofs.pubky

/**
 * The link one Pubky approval shows, made by the real Pubky SDK: one grant request (`pubkyauth://signin_grant?…`),
 * in Ring's QR code and behind Passport's button alike. SDK 0.20 has no cookie request (`pubkyauth://signin?…`) any
 * more; Ring reads grant links from 2.0 (pubky/pubky-ring#360).
 */

const CAPABILITY = `/pub/ghostly.app/proofs/${"a1".repeat(32)}/:w` as const;

/** Starts a real request, takes the approval screen it shows, and cancels it before any poll. */
async function links(relay: string): Promise<{ qr: string; passport: string }> {
  const controller = new AbortController();
  let shown: ApprovalRequest | undefined;
  const opened: string[] = [];
  const run = withPubkyApproval({
    capability: CAPABILITY, signal: controller.signal, relay, onProgress: () => {},
    openPassport: url => { opened.push(url); },
    onApproval: request => {
      if (!request) return;
      shown = request;
      request.open!.run();
      controller.abort(new Error("Cancelled"));
    },
  }, async () => { throw new Error("nothing is approved here"); });
  await expect(run).rejects.toThrow(/Cancelled/);
  const passport = new URL(opened[0]);
  expect(`${passport.origin}${passport.pathname}`).toBe(`${PASSPORT_ORIGIN}/authorize`);
  return { qr: shown!.qr!.value, passport: decodeURIComponent(passport.hash.slice("#d=".length)) };
}

const query = (link: string) => new URLSearchParams(link.slice(link.indexOf("?") + 1));

describe("Pubky approval links", () => {
  it("draws the grant request in Ring's QR code, the same one Passport gets", async () => {
    // A relay nobody answers on, so no test traffic leaves the machine.
    const relay = "http://127.0.0.1:9/inbox/";
    const { qr, passport } = await links(relay);

    expect(qr.startsWith("pubkyauth://signin_grant?")).toBe(true);
    expect(qr).toBe(passport);
    const grant = query(qr);
    expect(grant.get("caps")).toBe(CAPABILITY);
    expect(grant.get("relay")).toBe(relay);
    expect(grant.get("cid")).toBe(PUBKY_CLIENT_ID);
    expect(grant.get("cpk")).toBeTruthy();
    expect(grant.get("secret")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("starts a fresh request, with its own secret, each time", async () => {
    const relay = "http://127.0.0.1:9/inbox/";
    const [a, b] = [await links(relay), await links(relay)];
    expect(query(a.qr).get("secret")).not.toBe(query(b.qr).get("secret"));
  });
});
