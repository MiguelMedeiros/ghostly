import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { NostrDraft, NostrDraftRequest } from "@ghostly/browser/nostr/types";
import { NostrPublishDialog } from "../../components/nostr/NostrPublishDialog";
import { namesText } from "../../lib/listText";
import { translateWith } from "../../locales/translate";
import { LOCALES } from "../i18n/locales";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: nostr.social.publish, app.i18n

/*
 * The Nostr publish dialog's title and its warning of what becomes public where were the engine's English in every
 * language: "Post a note", "Follow npub1…", "Update your profile", and "This note will be public on Nostr: sent to …,
 * readable by anyone, … The relays learn your IP address." after the translated "Público no Nostr." The signer picker's
 * two choices were English too. The engine keeps its English `summary` and `notice` for the CLI; the page says its own.
 */

vi.mock("../../lib/nostr", () => ({
  nostrSignerChoices: () => [{ id: "nip07", label: "Browser extension (NIP-07)" }, { id: "nip46", label: "Remote signer (NIP-46)" }],
  signNostrDraft: vi.fn(),
}));

const ME = "a".repeat(64);
/** A contact's key, as the card hands it in (hex), and its short npub. */
const THEM = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
const THEM_SHORT = "npub180cvv07…h6w6";
const RELAYS = ["wss://relay.one", "wss://relay.two"];

const ENGINE: Record<number, Pick<NostrDraft, "summary" | "notice">> = {
  1: { summary: "Post a note", notice: "This note will be public on Nostr: sent to wss://relay.one, wss://relay.two, readable by anyone, kept by relays for as long as they like. Deleting later is a request relays may ignore. The relays learn your IP address." },
  0: { summary: "Update your profile", notice: "Your profile will be public on Nostr: sent to wss://relay.one, wss://relay.two, readable by anyone, kept by relays for as long as they like. Deleting later is a request relays may ignore. The relays learn your IP address." },
  3: { summary: `Follow ${THEM_SHORT}`, notice: "Your follow list will be public on Nostr: sent to wss://relay.one, wss://relay.two, readable by anyone, kept by relays for as long as they like. Deleting later is a request relays may ignore. The relays learn your IP address." },
};

async function open(request: NostrDraftRequest, kind: 0 | 1 | 3) {
  const template = { kind, created_at: 1, tags: kind === 3 ? [["p", THEM]] : [], content: kind === 0 ? JSON.stringify({ name: "me" }) : kind === 1 ? "olá" : "" };
  fakeEngine.on("nostrDraft", async () => ({ draftId: "d1", subject: ME, template, relays: RELAYS, ...ENGINE[kind] }) as NostrDraft);
  renderApp(<NostrPublishDialog request={request} onClose={() => {}} />, { language: "pt" });
  await screen.findByTestId("nostr-publish-notice");
}

describe("the Nostr publish dialog, in Portuguese", () => {
  it("a note: its title and what becomes public where", async () => {
    await open({ subject: ME, action: "note", content: "olá" }, 1);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Publicar uma nota");
    const relays = namesText(RELAYS, translateWith(LOCALES.pt, "pt"));
    expect(screen.getByTestId("nostr-publish-notice")).toHaveTextContent(
      `Público no Nostr. Esta nota será pública no Nostr: enviada para ${relays}, legível por qualquer pessoa, guardada pelos relays pelo tempo que quiserem. Apagar depois é um pedido que os relays podem ignorar. Os relays ficam sabendo seu endereço IP.`);
    expect(screen.getByTestId("nostr-publish-notice")).not.toHaveTextContent("readable by anyone");
  });

  it("a profile", async () => {
    await open({ subject: ME, action: "profile", fields: { name: "me" } }, 0);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Atualizar perfil");
    expect(screen.getByTestId("nostr-publish-notice")).toHaveTextContent("Seu perfil será público no Nostr: enviado para");
  });

  it("a follow and an unfollow name the key, short", async () => {
    await open({ subject: ME, action: "follow", target: THEM }, 3);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(`Seguir ${THEM_SHORT}`);
    expect(screen.getByTestId("nostr-publish-notice")).toHaveTextContent("Sua lista de seguidos será pública no Nostr");
  });

  it("an unfollow", async () => {
    await open({ subject: ME, action: "unfollow", target: THEM }, 3);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(`Deixar de seguir ${THEM_SHORT}`);
  });

  it("the signer choices", async () => {
    await open({ subject: ME, action: "note", content: "olá" }, 1);
    expect(screen.getByTestId("nostr-publish-signer")).toHaveTextContent("Extensão do navegador (NIP-07)");
    expect(screen.getByTestId("nostr-publish-signer")).not.toHaveTextContent("Browser extension");
  });
});
