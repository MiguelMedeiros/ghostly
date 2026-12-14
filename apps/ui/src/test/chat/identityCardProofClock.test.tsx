// A DID or Pubky key written in a message shows as its identity card, its badge naming the contact who proved it. That
// proof enters its last week and expires by the clock alone: the engine sends nothing then, and a quiet chat draws
// nothing. The badge still changes at those times, from the same timer as the other places that show proofs.
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageBubble } from "../../components/MessageBubble";
import { ensureSession, updateSessionLabel } from "../../lib/storage";
import { linkView } from "../fakeEngine";
import { DAY, now, receivedView } from "../identities/views";
import { renderApp } from "../render";

// covers: chat.cards.identity

const DID_KEY = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const card = () => screen.getByTestId("entity-identity");
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("an identity card in a message, with nothing new from the engine", () => {
  // On a whole second, as the proofs' times are.
  beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-11-26T12:00:00Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  it("turns the contact's proof expiring in its last week, then expired", () => {
    const chat = ensureSession({ seedB64: "s", peerPubKeyB64: "peer", encKeyB64: "k" });
    updateSessionLabel(chat, "Bob");
    const received = receivedView({ provider: "did", subject: DID_KEY, verifiedAt: now() - 30 * DAY, expiresAt: now() + 7 * DAY + 60 });
    const { engine } = renderApp(<MessageBubble message={{ id: "m1", text: DID_KEY, sender: "peer", timestamp: Date.now() }} peerNick="Bob" peerPubKey="peer" />);
    act(() => engine.update({ links: [linkView({ peerPubKeyZ32: "peer", identities: { support: true, shared: [], received: [received] } })] }));
    expect(card()).toHaveAttribute("data-standing", "verified");

    advance(61_000);
    expect(card()).toHaveAttribute("data-standing", "expiring");
    advance(7 * DAY * 1000);
    expect(card()).toHaveAttribute("data-standing", "expired");
    expect(screen.getByTestId("entity-identity-badge")).toHaveTextContent("Proof expired from ~Bob");
  });
});
