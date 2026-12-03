// covers: proofs.expiry, proofs.deck, proofs.composer, proofs.badges
// One of the profile's own proofs expires (or enters its last days) by the clock alone: the engine's view of it stays
// as it was and sends nothing then. Its card on the Identities page, the composer's picker and the Identities dot still
// change at that time, from the one proof clock every reader of a proof listens to.
import { Profiler } from "react";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkView, PublicProfileView } from "@ghostly/browser/shared/types";
import { MobileTabBar } from "../../components/MobileTabBar";
import { ComposerIdentityPicker } from "../../components/identities/ComposerIdentities";
import { ContactIdentitiesPanel } from "../../components/identities/ContactIdentitiesPanel";
import { IdentityStack } from "../../components/identities/ContactMarks";
import { IdentityProofsSection } from "../../components/identities/IdentityProofsSection";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { DAY, identitiesView, now, proofView, receivedView } from "./views";

const PEER = "p".repeat(52);
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
/** A contact's chat whose shared identity's profile carries `name`: what the Identities page and the picker do not read. */
const contactNamed = (name: string, patch: Partial<LinkView> = {}) => {
  const publicProfile: PublicProfileView = { found: true, name, hosts: ["example.org"], fetchedAt: now() - 3600 };
  return linkView({ id: "link-1", peerPubKeyZ32: PEER, identities: identitiesView({ received: [receivedView({ expiresAt: now() + 300 * DAY, publicProfile })] }), ...patch });
};
/** A proof made 30 days ago with a minute left: already in its last days, so its card says "Expires in 1 day". */
const lastMinute = () => proofView({ id: "a", issuedAt: now() - 30 * DAY, expiresAt: now() + 60 });
/** A 37-day proof: its last week, when its card says it is expiring and the dot comes, starts in a minute. */
const weekAway = () => proofView({ id: "a", issuedAt: now() - 30 * DAY, expiresAt: now() + 7 * DAY + 60 });

function Where() { return <p data-testid="where">{useLocation().pathname}</p>; }

describe("one of my proofs at its expiry, with nothing new from the engine about it", () => {
  // On a whole second, as the proofs' times are: each test's times then fall where it says.
  beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-12-01T12:00:00Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  describe("Identities → Yours", () => {
    const show = () => {
      const shown = renderApp(<IdentityProofsSection onAdd={() => {}} />);
      // The swing a card makes as it comes up is skipped: only what it says is tested.
      document.documentElement.dataset.reduceMotion = "true";
      return shown;
    };
    const card = () => screen.getByTestId("identity-proof");
    const panel = () => screen.getByTestId("identity-panel");
    const status = () => within(panel()).getByTestId("identity-panel-status");

    it("says the open proof expired, and offers Renew, once it has", () => {
      const { engine } = show();
      const base = vi.getTimerCount();
      // The proof just added is the open card.
      act(() => engine.update({ identityProofs: [lastMinute()], links: [contactNamed("Alice")] }));
      expect(card()).toHaveAttribute("aria-selected", "true");
      expect(status()).toHaveTextContent("Expires in 1 day");

      advance(120_000);
      // What the engine sends next is about a contact's name only.
      act(() => engine.update({ links: [contactNamed("Alice Liddell")] }));
      expect(status()).toHaveTextContent("Expired");
      expect(card()).toHaveTextContent("Expired");
      expect(screen.getByTestId("identity-renew")).toBeInTheDocument();
      // Nothing is left to wait for: the timers left are the section's own (the chat names' 3-second read).
      expect(vi.getTimerCount()).toBe(base);
    });

    it("offers Renew when the proof enters its last week, then says it expired at its end", () => {
      const { engine } = show();
      act(() => engine.update({ identityProofs: [weekAway()] }));
      expect(status()).toHaveTextContent("Verified");
      expect(screen.queryByTestId("identity-renew")).not.toBeInTheDocument();
      advance(59_000);
      expect(screen.queryByTestId("identity-renew")).not.toBeInTheDocument();
      advance(2_000);
      expect(status()).toHaveTextContent("Expires in 7 days");
      expect(screen.getByTestId("identity-renew")).toBeInTheDocument();
      advance(7 * DAY * 1000);
      expect(status()).toHaveTextContent("Expired");
    });

    it("says it is expiring as the clock ticks, in the same second its last week starts", () => {
      const { engine } = show();
      act(() => engine.update({ identityProofs: [weekAway()] }));
      // The clock ticks a millisecond past the line, and the card is drawn then: still within that whole second.
      advance(60_001);
      expect(status()).toHaveTextContent("Expires in 7 days");
      expect(card()).toHaveTextContent("Expires in 7 days");
      expect(screen.getByTestId("identity-renew")).toBeInTheDocument();
    });

    it("counts its last days down a day at a time, with nothing new from the engine", () => {
      const { engine } = show();
      act(() => engine.update({ identityProofs: [weekAway()] }));
      advance(61_000);
      expect(status()).toHaveTextContent("Expires in 7 days");
      expect(card()).toHaveTextContent("Expires in 7 days");
      advance(DAY * 1000);
      expect(status()).toHaveTextContent("Expires in 6 days");
      advance(5 * DAY * 1000);
      expect(status()).toHaveTextContent("Expires in 1 day");
      expect(card()).toHaveTextContent("Expires in 1 day");
    });

    it("sets no timer while none of the proofs can change, and stops its timer when the page goes", () => {
      const { engine, unmount } = show();
      // The section's own timers (the chat names' 3-second read) are not the clock's.
      const base = vi.getTimerCount();
      act(() => engine.update({ identityProofs: [proofView({ id: "gone", expiresAt: now() - DAY })] }));
      expect(vi.getTimerCount()).toBe(base);
      act(() => engine.update({ identityProofs: [proofView({ id: "gone", expiresAt: now() - DAY }), lastMinute()] }));
      expect(vi.getTimerCount()).toBe(base + 1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("the composer's picker turns the expired card away and leads to Manage", () => {
    const onClose = vi.fn();
    const { engine } = renderApp(<>
      <ComposerIdentityPicker peerKey={PEER} contact="Alice" onClose={onClose} />
      <Routes><Route path="*" element={<Where />} /></Routes>
    </>);
    document.documentElement.dataset.reduceMotion = "true";
    const paired = linkView({ id: "link-1", peerPubKeyZ32: PEER, pairing: { status: "ready" } as LinkView["pairing"], identities: identitiesView() });
    act(() => engine.update({ links: [paired], identityProofs: [lastMinute()] }));
    const card = () => screen.getByTestId("composer-identity");
    const use = () => screen.getByTestId("composer-identity-use");
    expect(card()).not.toHaveAttribute("aria-disabled");
    expect(use()).toHaveTextContent("Use Domain");

    advance(120_000);
    // What the engine sends next is about being online only.
    act(() => engine.update({ settings: { ...fakeEngine.state!.settings, online: !fakeEngine.state!.settings.online } }));
    expect(card()).toHaveAttribute("aria-disabled", "true");
    expect(use()).toHaveTextContent("Manage");
    expect(use()).toHaveAttribute("data-action", "manage");
    fireEvent.click(use());
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.getByTestId("where")).toHaveTextContent("/identities");
  });

  it("the composer's picker says the card is expiring in the same second its last week starts", () => {
    const { engine } = renderApp(<ComposerIdentityPicker peerKey={PEER} contact="Alice" onClose={() => {}} />);
    document.documentElement.dataset.reduceMotion = "true";
    const paired = linkView({ id: "link-1", peerPubKeyZ32: PEER, pairing: { status: "ready" } as LinkView["pairing"], identities: identitiesView() });
    act(() => engine.update({ links: [paired], identityProofs: [weekAway()] }));
    expect(screen.getByTestId("composer-identity")).toHaveTextContent("Verified");
    advance(60_001);
    expect(screen.getByTestId("composer-identity")).toHaveTextContent("Expires in 7 days");
  });

  it("the Identities dot comes when a proof enters its last week", () => {
    const { engine } = renderApp(<MobileTabBar />);
    act(() => engine.update({ identityProofs: [weekAway()] }));
    expect(screen.queryByTestId("identities-attention")).not.toBeInTheDocument();
    advance(59_000);
    expect(screen.queryByTestId("identities-attention")).not.toBeInTheDocument();
    advance(2_000);
    expect(screen.getByTestId("identities-attention")).toBeInTheDocument();
  });

  it("does not draw a contact's marks again when one of my proofs runs out", () => {
    let draws = 0;
    const { engine } = renderApp(<>
      <Profiler id="stack" onRender={() => { draws++; }}><IdentityStack peerKey={PEER} name="Alice" onOpen={() => {}} /></Profiler>
      <IdentityProofsSection />
    </>);
    act(() => engine.update({ identityProofs: [lastMinute()], links: [contactNamed("Alice")] }));
    const before = draws;
    advance(120_000);
    expect(within(screen.getByTestId("identity-panel")).getByTestId("identity-panel-status")).toHaveTextContent("Expired");
    expect(draws - before).toBe(0);
  });
});

describe("a contact's proof in its last days, with nothing new from the engine about it", () => {
  beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-12-01T12:00:00Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  it("its card in their identities panel counts the days down", () => {
    const { engine } = renderApp(<ContactIdentitiesPanel peerKey={PEER} name="Alice" onClose={() => {}} />);
    // Checked 30 days ago, with a week and a minute left: its last week starts in a minute.
    const received = receivedView({ verifiedAt: now() - 30 * DAY, expiresAt: now() + 7 * DAY + 60 });
    act(() => engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, identities: identitiesView({ received: [received] }) })] }));
    const panel = () => screen.getByTestId("chat-identities");
    advance(61_000);
    expect(panel()).toHaveTextContent("Expires in 7 days");
    advance(3 * DAY * 1000);
    expect(panel()).toHaveTextContent("Expires in 4 days");
  });

  it("its card says so as the clock ticks, in the same second its last week starts", () => {
    const { engine } = renderApp(<ContactIdentitiesPanel peerKey={PEER} name="Alice" onClose={() => {}} />);
    const received = receivedView({ verifiedAt: now() - 30 * DAY, expiresAt: now() + 7 * DAY + 60 });
    act(() => engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, identities: identitiesView({ received: [received] }) })] }));
    advance(60_001);
    expect(screen.getByTestId("chat-identities")).toHaveTextContent("Expires in 7 days");
  });
});
