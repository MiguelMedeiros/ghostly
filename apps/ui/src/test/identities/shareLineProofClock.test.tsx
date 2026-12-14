// An identity shared in a chat shows as its ID card on the timeline. Its proof enters its last days, counts them down
// and expires by the clock alone: the engine sends nothing then, and a quiet chat draws nothing. The card still
// changes at those times, mine and the contact's, from the same timer as the other places that show proofs.
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityTimelineEntry } from "@ghostly/core";
import { IdentityShareLine } from "../../components/identities/IdentityShareLine";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { DAY, identitiesView, now, proofView, receivedView, sharedView } from "./views";

// covers: proofs.timeline

const entry = (side: "mine" | "theirs", proof: string): IdentityTimelineEntry => ({
  id: `${side}:${proof}:0`, proof, side, kind: "shared", provider: "domain", subject: "example.com", state: "verified", at: Date.now() - 1000,
});
const face = () => screen.getByTestId("identity-share-card").querySelector(".id-card-face")!;
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("an ID card in a chat's timeline, with nothing new from the engine", () => {
  // On a whole second, as the proofs' times are.
  beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-11-26T12:00:00Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  it("counts my card down through its last days, then turns it expired", () => {
    // A 37-day proof is expiring in its last 7 days: those start in a minute.
    const proof = proofView({ issuedAt: now() - 30 * DAY, expiresAt: now() + 7 * DAY + 60 });
    const view = renderApp(<></>);
    act(() => view.engine.update({ identityProofs: [proof], links: [linkView({ identities: identitiesView({ shared: [sharedView()] }) })] }));
    const link = view.engine.state!.links[0];
    view.rerender(<IdentityShareLine entry={entry("mine", proof.id)} link={link} contact="Alice" onOpen={() => {}} />);
    expect(face()).toHaveAttribute("data-status", "verified");

    advance(61_000);
    expect(face()).toHaveAttribute("data-status", "expiring");
    expect(face()).toHaveTextContent("7 days");
    advance(DAY * 1000);
    expect(face()).toHaveTextContent("6 days");
    advance(6 * DAY * 1000);
    expect(face()).toHaveAttribute("data-status", "expired");
  });

  it("turns the contact's card expiring in its last days, then expired", () => {
    const received = receivedView({ verifiedAt: now() - 30 * DAY, expiresAt: now() + 7 * DAY + 60 });
    const view = renderApp(<></>);
    act(() => view.engine.update({ links: [linkView({ identities: identitiesView({ received: [received] }) })] }));
    const link = view.engine.state!.links[0];
    view.rerender(<IdentityShareLine entry={entry("theirs", received.id)} link={link} contact="Alice" onOpen={() => {}} />);
    expect(face()).toHaveAttribute("data-status", "verified");

    advance(61_000);
    expect(face()).toHaveAttribute("data-status", "expiring");
    advance(7 * DAY * 1000);
    expect(face()).toHaveAttribute("data-status", "expired");
  });
});
