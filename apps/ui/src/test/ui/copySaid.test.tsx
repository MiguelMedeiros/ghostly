// covers: app.accessibility, did.dht.profile, proofs.badges, chat.paired.status, chat.paired.message-details, payments.money.onchain-card, payments.money.bolt12-card, payments.chat.cards
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkView, ProfileDidView } from "@ghostly/browser/shared/types";
import { ChatConnection } from "../../components/ChatConnection";
import { MessageBubble } from "../../components/MessageBubble";
import { MessageDetailsPanel } from "../../components/MessageDetailsPanel";
import { ComposerIdentityPicker } from "../../components/identities/ComposerIdentities";
import { ContactIdentitiesPanel } from "../../components/identities/ContactIdentitiesPanel";
import { IdentityProofsSection } from "../../components/identities/IdentityProofsSection";
import { Notice } from "../../components/ui/Notice";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { identitiesView, proofView, receivedView } from "../identities/views";
import { MAINNET_INVOICE } from "../payments/fixtures";
import { TB1Q, arkadeAddress, bolt12Offer } from "../payments/moneyFormatFixtures";

/**
 * Copy on a DID, a chat's keys, a Ghostly card's key, money in a message, a message's details and a notice's details:
 * a screen reader does not say a focused button's new label, so "Copied!" goes to a status beside the Copy, there
 * from before the click (a status that appears with its text is often not said), emptied at every copy so a second one
 * is said again. A refusal the Copy says only on its own label (a chat's keys, a notice's details) is said there too.
 */

type User = ReturnType<typeof renderApp>["user"];

/** The status regions in `scope` now; the one that then says `said` after a click on `button` must be one of them. */
async function saidBeside(scope: HTMLElement, button: HTMLElement, user: User, said = "Copied!") {
  const before = within(scope).queryAllByRole("status");
  expect(before.length).toBeGreaterThan(0);
  for (const status of before) expect(status).not.toHaveTextContent(said);
  await user.click(button);
  const status = await within(scope).findByText(said, { selector: "[role=status]" });
  expect(before).toContain(status);
  expect(button).not.toContainElement(status);
  expect(status.closest("[role=alert]")).toBeNull();
  return status;
}

const refuse = () => {
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
  Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
};

beforeEach(() => { document.documentElement.dataset.reduceMotion = "true"; });
afterEach(() => {
  vi.restoreAllMocks();
  delete (document as { execCommand?: unknown }).execCommand;
  delete document.documentElement.dataset.reduceMotion;
});

describe("Copy is said to a screen reader", () => {
  it("on the public DID, and a second copy is said again", async () => {
    const { engine, user } = renderApp(<IdentityProofsSection />);
    const did: ProfileDidView = { id: "did:dht:cyuoqaf7itop8ohww4yn5ojg13qaq83r9zihgqntc5i9zwrfdfoo", listed: [], alsoKnownAs: [], upToDate: false };
    act(() => engine.update({ did }));
    const copy = screen.getByTestId("did-copy");
    const status = await saidBeside(screen.getByTestId("did-section"), copy, user);
    // Copied again while it still says Copied: emptied first, then said again.
    const texts: string[] = [];
    const watch = new MutationObserver(() => texts.push(status.textContent ?? ""));
    watch.observe(status, { childList: true, characterData: true, subtree: true });
    await user.click(copy);
    await waitFor(() => expect(texts.slice(-2)).toEqual(["", "Copied!"]));
    watch.disconnect();
  });

  it("on a chat's keys, whose name then says Copied too, and Not copied when refused", async () => {
    const view = renderApp(<ChatConnection peerKey="peer" myKey="my-key-in-this-chat" />);
    act(() => view.engine.update({ links: [linkView({ availableTransports: ["webrtc/1", "iroh/1"] as LinkView["availableTransports"], pairing: { status: "ready", transport: "webrtc/1" } as LinkView["pairing"] })] }));
    const keys = screen.getByTestId("connection-keys");
    const contact = screen.getByTestId("connection-key-contact");
    expect(contact).toHaveAccessibleName("Contact: peer. Copy");
    await saidBeside(keys, contact, view.user);
    expect(contact).toHaveAccessibleName("Copied!");
    await waitFor(() => expect(contact).toHaveAccessibleName("Contact: peer. Copy"), { timeout: 3000 });

    const mine = screen.getByTestId("connection-key-you");
    refuse();
    await saidBeside(keys, mine, view.user, "Not copied");
    expect(mine).toHaveAccessibleName("Not copied");
  });

  it("on a contact's Ghostly card", async () => {
    const view = renderApp(<ContactIdentitiesPanel peerKey="peer" name="Alice" onClose={() => {}} />);
    act(() => view.engine.update({ links: [linkView({ pairing: { status: "ready" } as LinkView["pairing"], identities: identitiesView({ received: [receivedView({ id: "r1" })] }) })] }));
    await view.user.click(screen.getByTestId("chat-identity-ghostly"));
    const copy = screen.getByTestId("chat-identity-copy-key");
    await waitFor(() => expect(copy).toBeEnabled());
    await saidBeside(screen.getByTestId("chat-identity-back"), copy, view.user);
  });

  it("on the composer's Ghostly card", async () => {
    const view = renderApp(<ComposerIdentityPicker peerKey="peer" contact="Alice" onClose={() => {}} />);
    act(() => view.engine.update({ settings: { nick: "Ghost" }, links: [linkView({ pairing: { status: "ready" } as LinkView["pairing"], identities: identitiesView(), myPubKeyZ32: "yzk3gq8qpjb1g4mzr3ff3kr1j4c1b7dxy8dd3mkwqc9k7p3e1mio" })], identityProofs: [proofView({ id: "a" })] }));
    await view.user.click(screen.getByTestId("composer-identity-ghostly"));
    await waitFor(() => expect(screen.getByTestId("composer-identity-copy-key")).toHaveFocus());
    await saidBeside(screen.getByTestId("composer-identity-back"), screen.getByTestId("composer-identity-copy-key"), view.user);
  });

  describe("on money in a message", () => {
    const TOKEN = "cashuB" + "o".repeat(40);
    beforeEach(() => {
      fakeEngine.reset();
      fakeEngine.on("walletInspectCashu", () => ({ inspection: { kind: "token", amount: 100, unit: "sat", mint: "https://mint.example.com", accepted: true } }));
    });
    it.each([
      ["a Lightning invoice", () => MAINNET_INVOICE, "invoice-bubble", "Copy"],
      ["a Lightning address", () => "satoshi@example.com", "lnurl-bubble", "Copy"],
      ["an ecash token", () => TOKEN, "cashu-token-bubble", "Copy"],
      ["a Bitcoin address", () => TB1Q, "onchain-bubble", "Copy address"],
      ["a BOLT12 offer", () => bolt12Offer({ description: "tips" }), "bolt12-bubble", "Copy offer"],
      ["an Ark address", () => arkadeAddress(), "ark-bubble", "Copy address"],
    ])("%s", async (_, text, testId, name) => {
      vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
      const { user } = renderApp(<MessageBubble message={{ id: "m1", text: text(), sender: "peer", timestamp: 1_700_000_000_000 }} peerPubKey="peer" />);
      const card = await screen.findByTestId(testId);
      await saidBeside(card, within(card).getByRole("button", { name }), user);
    });
  });

  it("in a message's details: a row and the whole JSON", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { user } = renderApp(<MessageDetailsPanel message={{ id: "me_abc", text: "hello", sender: "me", timestamp: 1_700_000_000_000 }} onClose={() => {}} />);
    const panel = await screen.findByTestId("message-details");
    await waitFor(() => expect(panel).toHaveAttribute("data-loaded", "yes"));
    const status = await saidBeside(panel, within(panel).getAllByTestId("message-details-copy")[0]!, user);
    await waitFor(() => expect(status).toHaveTextContent(/^$/), { timeout: 3000 });
    await saidBeside(panel, screen.getByTestId("message-details-copy-all"), user);
  });

  it("in a notice's details, by a status outside it, and Not copied when refused", async () => {
    const { user } = renderApp(<div data-testid="scope"><Notice testId="n" problem={{ tone: "wait", title: "Waiting for the relays", next: "Retrying in 52 s", detail: "Error: https://relay.example.test responded 503" }} /></div>);
    await user.click(screen.getByTestId("n-info"));
    const copy = screen.getByTestId("n-copy");
    await saidBeside(screen.getByTestId("scope"), copy, user);
    expect(copy).toHaveAccessibleName("Copy");
    await waitFor(() => expect(copy).toHaveTextContent("Copy"), { timeout: 3000 });
    refuse();
    await saidBeside(screen.getByTestId("scope"), copy, user, "Not copied");
    expect(copy).toHaveTextContent("Not copied");
  });

  it("in an error notice's details, without reading its alert again", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { user } = renderApp(<div data-testid="scope"><Notice testId="e" problem={{ tone: "error", title: "Can't reach the relays", detail: "Error: 500" }} /></div>);
    await user.click(screen.getByTestId("e-info"));
    const alert = screen.getByRole("alert");
    const copy = within(alert).getByTestId("e-copy");
    // What changes in the alert must be out of what a screen reader reads of it: an alert changed is read again whole.
    const changed: Node[] = [];
    const watch = new MutationObserver(records => { for (const r of records) changed.push(r.target); });
    watch.observe(alert, { childList: true, characterData: true, subtree: true, attributes: true });
    await saidBeside(screen.getByTestId("scope"), copy, user);
    watch.disconnect();
    expect(copy).toHaveTextContent("Copied!");
    expect(copy).toHaveAccessibleName("Copy");
    const heard = changed.filter(node => !(node.nodeType === 1 ? node as Element : node.parentElement)?.closest("[aria-hidden=true]"));
    expect(heard).toEqual([]);
  });
}, 20_000);
