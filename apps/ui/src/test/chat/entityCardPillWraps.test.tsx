// covers: chat.cards.identity, proofs.page, app.i18n
import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageBubble } from "../../components/MessageBubble";
import { Identities } from "../../pages/Identities";
import { ensureSession, updateSessionLabel } from "../../lib/storage";
import type { Language } from "../../lib/settings";
import { linkView } from "../fakeEngine";
import { lookup } from "../i18n/locales";
import { receivedView } from "../identities/views";
import { renderApp } from "../render";

/*
 * A chat's DID or Pubky key card is about 230 px wide on a 320 px phone. Its status pill stayed on one line and
 * shrank by nothing, so "Não comprovado nas suas conversas" (pt), "Non prouvé dans vos discussions" (fr) or "Proved by
 * ~" with a long contact name ran past the card and the bubble. Inside a card the pill now wraps as the card's other
 * lines do; on the Identities page it keeps one line. happy-dom lays nothing out, so these check the classes and the
 * words; the drawn proof is a 320 px screenshot.
 */

const DID_KEY = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const WRAPS = ["whitespace-normal", "max-w-full", "[overflow-wrap:anywhere]", "rounded-lg"];
const ONE_LINE = ["whitespace-nowrap", "shrink-0", "rounded-full"];

function card(text: string, { mine = false, language }: { mine?: boolean; language?: Language } = {}) {
  return renderApp(<MessageBubble message={{ id: "m1", text, sender: mine ? "me" : "peer", timestamp: 1_700_000_000_000 }} peerNick="Alice" peerPubKey="peer" />, { language });
}

function expectWraps(pill: HTMLElement) {
  for (const c of WRAPS) expect(pill).toHaveClass(c);
  for (const c of ONE_LINE) expect(pill).not.toHaveClass(c);
}

describe("a chat card's status pill wraps inside the card", () => {
  // The card never scrolls into view here, so it looks nothing up by itself.
  beforeEach(() => { vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} }); });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["pt", "received", false],
    ["fr", "received", false],
    ["pt", "sent", true],
    ["fr", "sent", true],
  ] as const)("in %s, on a %s bubble", (language, _bubble, mine) => {
    card(`DID: ${DID_KEY}`, { mine, language });
    const pill = within(screen.getByTestId("entity-identity")).getByTestId("entity-identity-badge");
    expect(pill).toHaveTextContent(lookup(language, "chat.entity.notProved")!);
    expectWraps(pill);
  });

  it("with a contact's 40-letter name in \"Proved by ~…\"", () => {
    const name = "Bartholomew".repeat(4).slice(0, 40);
    expect(name).toHaveLength(40);
    const chat = ensureSession({ seedB64: "s", peerPubKeyB64: "peer", encKeyB64: "k" });
    updateSessionLabel(chat, name);
    const { engine } = card(DID_KEY, { language: "pt" });
    act(() => engine.update({ links: [linkView({ peerPubKeyZ32: "peer", identities: { support: true, shared: [], received: [receivedView({ provider: "did", subject: DID_KEY })] } })] }));
    expect(screen.getByTestId("entity-identity")).toHaveAttribute("data-standing", "verified");
    const pill = screen.getByTestId("entity-identity-badge");
    expect(pill).toHaveTextContent(name);
    expect(pill).toHaveTextContent(lookup("pt", "chat.entity.provedBy")!.replace("{{who}}", ""));
    expectWraps(pill);
    // The words and the name are one flex item: as two, "Comprovado por" was squeezed into its own narrow column.
    const words = pill.querySelector(":scope > span");
    expect(words).toHaveTextContent(name);
    expect(words).toHaveTextContent(lookup("pt", "chat.entity.provedBy")!.replace("{{who}}", "").trim());
  });
});

describe("the Identities page's status pill", () => {
  it("keeps one line, as before", () => {
    renderApp(<Identities />, { language: "pt" });
    const pill = screen.getByTestId("identity-panel-status");
    for (const c of ONE_LINE) expect(pill).toHaveClass(c);
    for (const c of ["whitespace-normal", "max-w-full", "rounded-lg"]) expect(pill).not.toHaveClass(c);
  });
});
