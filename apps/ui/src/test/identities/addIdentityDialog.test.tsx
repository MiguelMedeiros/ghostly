import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newIdentityBinding } from "@ghostly/core";
import type { BrowserHost } from "@ghostly/browser/host";
import { OIDC_PROVIDERS } from "@ghostly/browser/proofs/oidc/providers";
import { IDENTITY_PROVIDERS } from "@ghostly/browser/proofs/registry";
import { AddIdentityDialog } from "../../components/identities/AddIdentityDialog";
import en from "../../locales/en";
import { LOCALES } from "../i18n/locales";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { proofView } from "./views";
import { choose, optionsOf } from "../select";

// covers: proofs.picker, proofs.domain.dns, proofs.ssh, proofs.oidc, proofs.did, proofs.atproto, app.android.refusals


const provider = (id: string) => IDENTITY_PROVIDERS.find((p) => p.id === id)!;
/** What a web page can add with no OpenID Connect client IDs in the build (they await registration). */
const WITHOUT_OIDC = IDENTITY_PROVIDERS.filter((p) => p.id !== "oidc");
/** The picker shows these at once; the `advanced` ones (DIDs) wait under "Advanced". */
const BASIC = WITHOUT_OIDC.filter((p) => !p.advanced);
const ADVANCED = IDENTITY_PROVIDERS.filter((p) => p.advanced);
/** An Ed25519 did:key (the all-zero seed's, from the did:key spec's test vectors): resolved on the device. */
const DID_KEY = "did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp";

function dialog() {
  const onClose = vi.fn();
  return { onClose, ...renderApp(<AddIdentityDialog onClose={onClose} />) };
}

/** The engine's answer to "begin": a real binding for the subject as the provider normalizes it, as the engine does. */
function answerBegin() {
  fakeEngine.on("beginIdentityProof", ({ provider: id, subject, validityDays = 30 }) =>
    ({ draftId: "draft-1", binding: newIdentityBinding({ provider: id, subject: provider(id).subject.normalize(subject), validitySeconds: validityDays * 86400 }).binding }));
}

/**
 * A build with Google and Microsoft client IDs, on a platform that can open their sign-in window: what
 * "Account at a provider" needs to be offered.
 */
function configureOidc() {
  const saved = { google: OIDC_PROVIDERS.google.clientIds, microsoft: OIDC_PROVIDERS.microsoft.clientIds };
  OIDC_PROVIDERS.google.clientIds = { web: "google-client" };
  OIDC_PROVIDERS.microsoft.clientIds = { web: "microsoft-client" };
  (fakeEngine as BrowserHost).oidc = { platform: "web", open: () => new Promise(() => {}) };
  return () => { Object.assign(OIDC_PROVIDERS.google, { clientIds: saved.google }); Object.assign(OIDC_PROVIDERS.microsoft, { clientIds: saved.microsoft }); delete (fakeEngine as BrowserHost).oidc; };
}

/** Identities → Add an identity. */
describe("AddIdentityDialog", () => {
  let restore: (() => void) | undefined;
  afterEach(() => { restore?.(); restore = undefined; });

  describe("the picker", () => {
    it("shows one card per provider that can be added here, in registry order", () => {
      dialog();
      const cards = within(screen.getByRole("list", { name: "Kinds of identity" })).getAllByRole("listitem");
      expect(cards.map((c) => c.dataset.testid)).toEqual(BASIC.map((p) => `add-identity-card-${p.id}`));
    });

    it("folds the advanced kinds under Advanced, closed at first, named on the toggle", async () => {
      const { user } = dialog();
      const toggle = screen.getByTestId("add-identity-advanced");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveTextContent(`Advanced· ${ADVANCED.map((p) => p.label).join(", ")}`);
      for (const p of ADVANCED) expect(screen.queryByTestId(`add-identity-card-${p.id}`)).not.toBeInTheDocument();
      await user.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      const cards = within(screen.getByRole("list", { name: "Advanced kinds of identity" })).getAllByRole("listitem");
      expect(cards.map((c) => c.dataset.testid)).toEqual(ADVANCED.map((p) => `add-identity-card-${p.id}`));
      await user.click(toggle);
      expect(screen.queryByRole("list", { name: "Advanced kinds of identity" })).not.toBeInTheDocument();
    });

    it("has a card for every registered provider once each can be added", async () => {
      restore = configureOidc();
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-advanced"));
      for (const p of IDENTITY_PROVIDERS) expect(screen.getByTestId(`add-identity-card-${p.id}`)).toBeInTheDocument();
      expect(screen.getAllByRole("listitem")).toHaveLength(IDENTITY_PROVIDERS.length);
    });

    it.each(WITHOUT_OIDC.map((p) => [p.id, p] as const))("%s: the card shows its name, category and one line, not the long description", async (id, p) => {
      const { user } = dialog();
      if (p.advanced) await user.click(screen.getByTestId("add-identity-advanced"));
      const card = screen.getByTestId(`add-identity-card-${id}`);
      expect(within(card).getByTestId("add-identity-summary")).toHaveTextContent(p.summary);
      expect(card).toHaveTextContent(p.label);
      expect(card).toHaveTextContent(p.category === "provider-attested" ? "Attested by a provider" : "Your own key");
      expect(card).not.toHaveTextContent(p.description);
      if (p.limits) expect(card).not.toHaveTextContent(p.limits);
      expect(screen.getByTestId(`add-identity-about-${id}`)).toHaveAttribute("aria-expanded", "false");
    });

    it.each(WITHOUT_OIDC.map((p) => [p.id, p] as const))("%s: About opens the details in place, with the caveats it declares", async (id, p) => {
      const { user } = dialog();
      if (p.advanced) await user.click(screen.getByTestId("add-identity-advanced"));
      const about = screen.getByRole("button", { name: `About ${p.label}` });
      await user.click(about);
      expect(about).toHaveAttribute("aria-expanded", "true");
      const details = document.getElementById(about.getAttribute("aria-controls")!)!;
      expect(screen.getByTestId(`add-identity-card-${id}`)).toContainElement(details);
      expect(details).toHaveTextContent(p.description);
      if (p.limits) expect(within(details).getByTestId("identity-about-limits")).toHaveTextContent(p.limits);
      else expect(within(details).queryByTestId("identity-about-limits")).not.toBeInTheDocument();
      expect(details).toHaveTextContent(p.category === "provider-attested" ? "A company vouches" : "Only the holder of this key can make this proof.");
      // Reading is not adding: still the picker.
      expect(screen.getByRole("list", { name: "Kinds of identity" })).toBeInTheDocument();
      await user.click(about);
      expect(about).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByTestId(`add-identity-card-${id}`)).not.toHaveTextContent(p.description);
    });

    it("keeps one card's details open at a time", async () => {
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-about-bitcoin"));
      await user.click(screen.getByTestId("add-identity-about-domain"));
      expect(screen.getByTestId("add-identity-about-bitcoin")).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByTestId("add-identity-about-domain")).toHaveAttribute("aria-expanded", "true");
      expect(screen.getAllByTestId("identity-about")).toHaveLength(1);
    });

    it("shows the attested caveat on the OpenID Connect card, with a mark per configured provider", async () => {
      restore = configureOidc();
      const { user } = dialog();
      const card = screen.getByTestId("add-identity-card-oidc");
      expect(card).toHaveTextContent("Attested by a provider");
      expect([...card.querySelectorAll("[data-icon]")].map((e) => e.getAttribute("data-icon"))).toEqual(["oidc", "oidc:google", "oidc:microsoft"]);
      await user.click(screen.getByTestId("add-identity-about-oidc"));
      expect(within(card).getByTestId("identity-about-limits")).toHaveTextContent(provider("oidc").limits!);
      expect(card).toHaveTextContent("A company vouches that you logged in to this account. Your contacts see who vouches.");
    });

    it("closes from its close button and from Escape", async () => {
      const { user, onClose } = dialog();
      await user.click(screen.getByRole("button", { name: "Close" }));
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledTimes(2);
    });
  });

  describe("a chosen provider", () => {
    it("shows its details above the form, and Back returns to the picker", async () => {
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-bitcoin"));
      expect(screen.queryByRole("list", { name: "Kinds of identity" })).not.toBeInTheDocument();
      const about = screen.getByTestId("add-identity-about");
      expect(about).toHaveTextContent(provider("bitcoin").description);
      expect(within(about).getByTestId("identity-about-limits")).toHaveTextContent("It does not prove a balance, a past payment, or that you would pay.");
      expect(screen.getByText(provider("bitcoin").privacy, { exact: false })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Back" }));
      expect(screen.getByRole("list", { name: "Kinds of identity" })).toBeInTheDocument();
    });

    it("says a built-in provider's words in the app's language, on its card, its details and its form", async () => {
      // The words a language has for the SSH key provider (identities.providers.ssh); the ones it lacks stay English.
      const area = en.identities as Record<string, unknown>;
      const providers = area.providers;
      area.providers = { ssh: { label: "SSH-Schlüssel", summary: "Einmal mit ssh-keygen signieren", description: "Beweist, dass du einen SSH-Schlüssel hältst.", subject: { help: "Dein öffentlicher Schlüssel." } } };
      try {
        const { user } = dialog();
        const card = screen.getByTestId("add-identity-card-ssh");
        expect(card).toHaveTextContent("SSH-Schlüssel");
        expect(within(card).getByTestId("add-identity-summary")).toHaveTextContent("Einmal mit ssh-keygen signieren");
        await user.click(screen.getByTestId("add-identity-ssh"));
        expect(screen.getByTestId("add-identity-about")).toHaveTextContent("Beweist, dass du einen SSH-Schlüssel hältst.");
        expect(screen.getByText("Dein öffentlicher Schlüssel.")).toBeInTheDocument();
        expect(screen.getByText(provider("ssh").privacy, { exact: false })).toBeInTheDocument();
      } finally { area.providers = providers; }
    });

    it("offers the validity periods up to the provider's maximum, starting on its default", async () => {
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-domain"));
      const validity = screen.getByTestId("add-identity-validity");
      expect((await optionsOf(user, validity)).map((o) => o.label)).toEqual(["7 days", "30 days", "90 days", "180 days", "365 days"]);
      expect(validity).toHaveAttribute("data-value", "90");
    });

    it("needs the subject before it continues, and asks the engine to begin with what was chosen", async () => {
      const { user, engine } = dialog();
      engine.on("beginIdentityProof", () => { throw new Error("Ghostly is offline"); });
      await user.click(screen.getByTestId("add-identity-domain"));
      // The signers that work here; the NIP-07 one needs a browser extension this page does not have.
      expect((await optionsOf(user, screen.getByTestId("add-identity-signer"))).map((o) => o.label)).toEqual(["DNS TXT record", "File on your website", "NIP-05 with a remote signer"]);
      const start = screen.getByTestId("add-identity-start");
      expect(start).toHaveTextContent("Continue");
      expect(start).toBeDisabled();
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      await choose(user, screen.getByTestId("add-identity-validity"), "30");
      await user.click(start);
      expect(engine.callsTo("beginIdentityProof")).toEqual([{ provider: "domain", subject: "example.com", validityDays: 30 }]);
      expect(await screen.findByTestId("add-identity-error")).toHaveTextContent("Ghostly is offline");
    });

    it.each([
      ["Sign-in timed out. Try again.", "O login expirou", "Comece de novo e volte ao Ghostly assim que entrar."],
      ["No app on this phone opens this link", "Nenhum app deste telefone consegue abrir isto", "Instale um app para isso, ou copie o link e abra em outro lugar."],
    ])("a sign-in that did not come back (%s) shows the app's notice in the person's language", async (reason, title, next) => {
      const { user, engine } = renderApp(<AddIdentityDialog onClose={() => {}} />, { language: "pt" });
      engine.on("beginIdentityProof", () => { throw new Error(reason); });
      await user.click(screen.getByTestId("add-identity-domain"));
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      await user.click(screen.getByTestId("add-identity-start"));
      expect(await screen.findByTestId("add-identity-error-title")).toHaveTextContent(title);
      expect(screen.getByTestId("add-identity-error-next")).toHaveTextContent(next);
      if (reason.startsWith("No app")) {
        await user.click(screen.getByTestId("add-identity-error-info"));
        expect(screen.getByTestId("add-identity-error-details")).toHaveTextContent(reason);
      }
    });

    it("asks for an in-app signer's fields instead of a subject, secrets as password inputs", async () => {
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-nostr"));
      // Only the remote signer: no NIP-07 extension in this page, so no choice to make.
      expect(screen.queryByTestId("add-identity-signer")).not.toBeInTheDocument();
      expect(screen.getByText("Paste the bunker:// link from your signer app, then approve there.")).toBeInTheDocument();
      expect(screen.queryByTestId("add-identity-subject")).not.toBeInTheDocument();
      const link = screen.getByTestId("add-identity-field-bunker");
      expect(link).toHaveAttribute("type", "password");
      const start = screen.getByTestId("add-identity-start");
      expect(start).toHaveTextContent("Sign with Remote signer");
      expect(start).toBeDisabled();
      await user.type(link, "bunker://abc");
      expect(start).toBeEnabled();
    });

    it("takes the keyboard's focus into each step: the first field, the chosen card after Back, the steps after Continue", async () => {
      const { user } = dialog();
      answerBegin();
      screen.getByTestId("add-identity-domain").focus();
      await user.keyboard("{Enter}");
      // Several signers here: their choice comes first.
      expect(document.activeElement).toBe(screen.getByTestId("add-identity-signer"));
      screen.getByRole("button", { name: "Back" }).focus();
      await user.keyboard("{Enter}");
      expect(document.activeElement).toBe(screen.getByTestId("add-identity-domain"));
      await user.keyboard("{Enter}");
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      screen.getByTestId("add-identity-start").focus();
      await user.keyboard("{Enter}");
      expect(await screen.findByTestId("add-identity-steps")).toHaveFocus();
    });

    it("keeps the focus on Continue while the engine works, and there when it is refused", async () => {
      const { user, engine } = dialog();
      let refuse!: (e: Error) => void;
      engine.on("beginIdentityProof", () => new Promise((_, reject) => { refuse = reject; }));
      await user.click(screen.getByTestId("add-identity-domain"));
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      const start = screen.getByTestId("add-identity-start");
      start.focus();
      await user.keyboard("{Enter}");
      expect(start).not.toBeDisabled();
      expect(start).toHaveAttribute("aria-busy", "true");
      expect(start).toHaveFocus();
      // A second press while it waits does not begin again.
      await user.keyboard("{Enter}");
      expect(engine.callsTo("beginIdentityProof")).toHaveLength(1);
      await act(async () => { refuse(new Error("declined")); });
      expect(await screen.findByTestId("add-identity-error")).toHaveTextContent("declined");
      expect(start).not.toHaveAttribute("aria-busy");
      expect(start).toHaveFocus();
    });

    it("gives the focus to the emptied bunker:// link when the remote signer refuses", async () => {
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-nostr"));
      // A link the signer refuses.
      await user.type(screen.getByTestId("add-identity-field-bunker"), "bunker://abc");
      screen.getByTestId("add-identity-start").focus();
      await user.keyboard("{Enter}");
      expect(await screen.findByTestId("add-identity-error")).toHaveTextContent("That bunker:// link is not valid");
      // The secret is not kept, so Continue cannot be pressed again: the link's field takes the keys.
      expect(screen.getByTestId("add-identity-start")).toBeDisabled();
      expect(screen.getByTestId("add-identity-field-bunker")).toHaveFocus();
    });

    it("switches between a publish signer and an in-app one", async () => {
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-domain"));
      await choose(user, screen.getByTestId("add-identity-signer"), "nip05-nip46");
      expect(screen.queryByTestId("add-identity-subject")).not.toBeInTheDocument();
      expect(screen.getByTestId("add-identity-field-domain")).toHaveAttribute("type", "text");
      expect(screen.getByTestId("add-identity-field-bunker")).toHaveAttribute("type", "password");
      expect(screen.getByTestId("add-identity-start")).toHaveTextContent("Sign with NIP-05 with a remote signer");
    });
  });

  describe("a DID", () => {
    const openDid = async (user: ReturnType<typeof dialog>["user"]) => {
      await user.click(screen.getByTestId("add-identity-advanced"));
      await user.click(screen.getByTestId("add-identity-did"));
    };

    it("is looked up before anything is signed: the subject first, then what it is, then the signers that apply", async () => {
      const { user } = dialog();
      await openDid(user);
      const start = screen.getByTestId("add-identity-start");
      expect(start).toBeDisabled();
      // Nothing to choose until the DID is known: a did:web can publish, a did:key only sign.
      expect(screen.queryByTestId("add-identity-signer")).not.toBeInTheDocument();
      await user.type(screen.getByTestId("add-identity-subject"), DID_KEY);
      // "Looking it up…" first, then the facts (another element).
      await vi.waitFor(() => expect(screen.getByTestId("add-identity-preview")).toHaveAttribute("data-status", "ok"), { timeout: 3000 });
      expect(screen.getByTestId("add-identity-preview-method")).toHaveTextContent("did:key, the key is the identifier");
      expect(screen.getByTestId("add-identity-preview-key")).toHaveTextContent("#z6MkiTBz1y…ooWp (Ed25519)");
      expect(screen.queryByTestId("add-identity-signer")).not.toBeInTheDocument();
      expect(screen.getByText(/paste a JWS or the raw signature/)).toBeInTheDocument();
      expect(start).toBeEnabled();
    });

    it("says the lookup out loud: a status line there from the start, then what was found, and nothing over a refusal's alert", async () => {
      const { user } = dialog();
      await openDid(user);
      const live = screen.getByTestId("add-identity-preview-live");
      expect(live).toHaveAttribute("role", "status");
      expect(live.textContent).toBe("");
      await user.type(screen.getByTestId("add-identity-subject"), DID_KEY);
      expect(screen.getByTestId("add-identity-preview-live")).toBe(live);
      expect(live).toHaveTextContent("Looking it up…");
      await vi.waitFor(() => expect(screen.getByTestId("add-identity-start")).toBeEnabled(), { timeout: 3000 });
      expect(live).toHaveTextContent("Found: did:key, the key is the identifier");
      await user.clear(screen.getByTestId("add-identity-subject"));
      await user.type(screen.getByTestId("add-identity-subject"), "did:plc:ewvi7nxzyoun6zhxrhs64oiz");
      await screen.findByTestId("add-identity-preview-error", {}, { timeout: 3000 });
      expect(live.textContent).toBe("");
    });

    it("names a method it does not check, and cannot start", async () => {
      const { user } = dialog();
      await openDid(user);
      await user.type(screen.getByTestId("add-identity-subject"), "did:plc:ewvi7nxzyoun6zhxrhs64oiz");
      expect(await screen.findByTestId("add-identity-preview-error", {}, { timeout: 3000 })).toHaveTextContent("did:plc is not supported yet. Ghostly checks did:key, did:jwk, did:dht and did:web.");
      expect(screen.getByTestId("add-identity-start")).toBeDisabled();
    });

    it("marks the refused DID's field and names why on it, and lets it go once one is found", async () => {
      const { user } = dialog();
      await openDid(user);
      const field = screen.getByTestId("add-identity-subject");
      expect(field).not.toHaveAttribute("aria-invalid");
      await user.type(field, "did:plc:ewvi7nxzyoun6zhxrhs64oiz");
      await screen.findByTestId("add-identity-preview-error", {}, { timeout: 3000 });
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveAccessibleDescription("did:plc is not supported yet. Ghostly checks did:key, did:jwk, did:dht and did:web.");
      await user.clear(field);
      await user.type(field, DID_KEY);
      await vi.waitFor(() => expect(screen.getByTestId("add-identity-start")).toBeEnabled(), { timeout: 3000 });
      expect(field).not.toHaveAttribute("aria-invalid");
      expect(field).not.toHaveAttribute("aria-describedby");
    });

    it("begins with the DID and shows the statement to sign, with snippets for its key", async () => {
      const { user, engine } = dialog();
      answerBegin();
      await openDid(user);
      await user.type(screen.getByTestId("add-identity-subject"), DID_KEY);
      await vi.waitFor(() => expect(screen.getByTestId("add-identity-start")).toBeEnabled(), { timeout: 3000 });
      await user.click(screen.getByTestId("add-identity-start"));
      expect(engine.callsTo("beginIdentityProof")).toEqual([{ provider: "did", subject: DID_KEY, validityDays: 90 }]);
      expect(await screen.findByTestId("add-identity-copy-0")).toHaveTextContent(`I control did:${DID_KEY} and authorize the Ghostly key`);
      expect(screen.getByTestId("add-identity-copy-1")).toHaveTextContent(`kid: "${DID_KEY}#${DID_KEY.slice(8)}"`);
      expect(screen.getByTestId("add-identity-finish")).toBeDisabled();
    });
  });

  describe("OpenID Connect providers", () => {
    it("are a radio group, the first chosen, one checked at a time", async () => {
      restore = configureOidc();
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-oidc"));
      const group = screen.getByRole("radiogroup", { name: "Provider" });
      const [google, microsoft] = within(group).getAllByRole("radio");
      expect(within(group).getAllByRole("radio").map((r) => r.textContent)).toEqual(["Google", "Microsoft"]);
      expect(google).toHaveAttribute("aria-checked", "true");
      expect(microsoft).toHaveAttribute("aria-checked", "false");
      await user.click(microsoft);
      expect(google).toHaveAttribute("aria-checked", "false");
      expect(microsoft).toHaveAttribute("aria-checked", "true");
      expect(group).toHaveAttribute("data-value", "https://login.microsoftonline.com/{tenantid}/v2.0");
    });

    it("are one Tab stop, the chosen provider, the arrows moving and choosing", async () => {
      restore = configureOidc();
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-oidc"));
      const group = screen.getByRole("radiogroup", { name: "Provider" });
      const [google, microsoft] = within(group).getAllByRole("radio");
      expect([google.tabIndex, microsoft.tabIndex]).toEqual([0, -1]);
      google.focus();
      await user.keyboard("{ArrowRight}");
      expect(microsoft).toHaveFocus();
      expect(microsoft).toHaveAttribute("aria-checked", "true");
      expect([google.tabIndex, microsoft.tabIndex]).toEqual([-1, 0]);
      await user.keyboard("{ArrowDown}");
      expect(google).toHaveFocus();
      expect(google).toHaveAttribute("aria-checked", "true");
      await user.keyboard("{End}");
      expect(microsoft).toHaveFocus();
      await user.keyboard("{Home}");
      expect(google).toHaveFocus();
      expect(group).toHaveAttribute("data-value", "https://accounts.google.com");
    });

    it("keep the chosen provider filled in forced colors, where its accent border and tint are gone", async () => {
      restore = configureOidc();
      const { user } = dialog();
      await user.click(screen.getByTestId("add-identity-oidc"));
      const radios = within(screen.getByRole("radiogroup", { name: "Provider" })).getAllByRole("radio");
      const filled = () => radios.map((r) => r.classList.contains("forced-colors:bg-[color:Highlight]"));
      expect(filled()).toEqual([true, false]);
      await user.click(radios[1]);
      expect(filled()).toEqual([false, true]);
    });

    it("keep proofs short-lived and begin with the chosen issuer", async () => {
      restore = configureOidc();
      const { user, engine } = dialog();
      answerBegin();
      await user.click(screen.getByTestId("add-identity-oidc"));
      expect((await optionsOf(user, screen.getByTestId("add-identity-validity"))).map((o) => o.label)).toEqual(["7 days"]);
      expect(await optionsOf(user, screen.getByTestId("add-identity-signer"))).toHaveLength(3);
      await user.click(screen.getByRole("radio", { name: "Google" }));
      await user.click(screen.getByTestId("add-identity-start"));
      expect(engine.callsTo("beginIdentityProof")).toEqual([{ provider: "oidc", subject: "https://accounts.google.com", validityDays: 7 }]);
      // The popup opens from the next click, which keeps the browser's user activation.
      expect(await screen.findByTestId("add-identity-finish")).toHaveTextContent("Continue with Account at a provider");
      expect(screen.getByText(/your password never reaches Ghostly/)).toBeInTheDocument();
    });
  });

  describe("Bluesky / AT Protocol", () => {
    it("asks for a handle, and opens the server's window straight from the click", async () => {
      const opened: string[] = [];
      const saved = (fakeEngine as BrowserHost).atproto;
      (fakeEngine as BrowserHost).atproto = { platform: "web", open: () => { opened.push("open"); return new Promise(() => {}); } };
      restore = () => { (fakeEngine as BrowserHost).atproto = saved; };
      const { user, engine } = dialog();
      await user.click(screen.getByTestId("add-identity-atproto"));
      expect(await optionsOf(user, screen.getByTestId("add-identity-signer"))).toEqual([
        expect.objectContaining({ label: "Your server (Bluesky or another PDS)" }), expect.objectContaining({ label: "Your server, full access (older servers)" })]);
      expect(screen.getByText(/never to post, read your messages or edit your profile/)).toBeInTheDocument();
      // The DID comes from the server, not a subject field: a handle is typed instead.
      expect(screen.queryByTestId("add-identity-subject")).not.toBeInTheDocument();
      const start = screen.getByTestId("add-identity-start");
      expect(start).toHaveTextContent("Continue on your server");
      expect(start).toBeDisabled();
      await user.type(screen.getByTestId("add-identity-field-handle"), "alice.bsky.social");
      await user.click(start);
      expect(opened).toEqual(["open"]);
      expect(screen.getByTestId("add-identity-start")).toHaveTextContent("Waiting…");
      expect(engine.callsTo("beginIdentityProof")).toEqual([]);
    });
  });

  describe("finishing", () => {
    it("shows what to publish, checks it and saves (DNS)", async () => {
      const { user, engine, onClose } = dialog();
      answerBegin();
      engine.on("completeIdentityProof", () => proofView());
      await user.click(screen.getByTestId("add-identity-domain"));
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      await user.click(screen.getByTestId("add-identity-start"));
      expect(await screen.findByTestId("add-identity-copy-0")).toBeInTheDocument();
      // What is typed into a DNS host's form reads left to right in every language (in Arabic "_ghostly." ended "ghostly._").
      for (const code of screen.getAllByTestId(/^add-identity-copy-\d+$/)) expect(code).toHaveAttribute("dir", "ltr");
      await user.click(screen.getByRole("button", { name: "Check and save" }));
      expect(engine.callsTo("completeIdentityProof")).toEqual([{ draftId: "draft-1", evidence: expect.anything() }]);
      expect(onClose).toHaveBeenCalledOnce();
      // Completed: nothing to cancel.
      expect(engine.callsTo("cancelIdentityProof")).toEqual([]);
    });

    it("says a built-in provider's steps in the app's language, and in English a line that language has no words for", async () => {
      // identities.providers.domain.dns.*: the TTL line taken out of Portuguese for this test.
      const dns = (LOCALES.pt.identities as unknown as { providers?: { domain?: { dns?: Record<string, string> } } }).providers?.domain?.dns ?? {};
      const ttl = dns.ttl;
      delete dns.ttl;
      try {
        const { user } = renderApp(<AddIdentityDialog onClose={() => {}} />, { language: "pt" });
        answerBegin();
        await user.click(screen.getByTestId("add-identity-domain"));
        await user.type(screen.getByTestId("add-identity-subject"), "example.com");
        await user.click(screen.getByTestId("add-identity-start"));
        const steps = await screen.findByTestId("add-identity-steps");
        expect(steps).toHaveTextContent("Abra as configurações de DNS de example.com no seu registrador ou provedor de DNS");
        expect(steps).toHaveTextContent("Valor (uma única string, exatamente como aparece):");
        expect(steps).not.toHaveTextContent("Open the DNS settings");
        expect(steps).toHaveTextContent("Set the TTL to 300 seconds or less, so removing the record takes effect quickly.");
      } finally { dns.ttl = ttl!; }
    });

    it("cancels the engine's draft when closed before finishing", async () => {
      const { user, engine, onClose } = dialog();
      answerBegin();
      engine.on("cancelIdentityProof", () => undefined);
      await user.click(screen.getByTestId("add-identity-domain"));
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      await user.click(screen.getByTestId("add-identity-start"));
      await user.click(await screen.findByRole("button", { name: "Cancel" }));
      await user.click(within(screen.getByTestId("add-identity-leave")).getByRole("button", { name: "Close" }));
      expect(engine.callsTo("cancelIdentityProof")).toEqual([{ draftId: "draft-1" }]);
      expect(onClose).toHaveBeenCalledOnce();
    });

    /**
     * The record or file is published elsewhere, and slowly: a stray Escape, a tap beside the sheet or Cancel would
     * throw its value away, and the next try gives another one. Each asks first; the question's own Escape keeps the steps.
     */
    it.each([
      ["Escape", async (user: ReturnType<typeof dialog>["user"]) => { await user.keyboard("{Escape}"); }],
      ["a tap beside the sheet", async (user: ReturnType<typeof dialog>["user"]) => { await user.pointer({ keys: "[MouseLeft]", target: screen.getByTestId("add-identity").parentElement! }); }],
      ["Cancel", async (user: ReturnType<typeof dialog>["user"]) => { await user.click(screen.getByRole("button", { name: "Cancel" })); }],
      ["the close button", async (user: ReturnType<typeof dialog>["user"]) => { await user.click(screen.getByRole("button", { name: "Close" })); }],
    ])("asks before %s throws away the value being published", async (_, leave) => {
      const { user, engine, onClose } = dialog();
      answerBegin();
      engine.on("cancelIdentityProof", () => undefined);
      await user.click(screen.getByTestId("add-identity-domain"));
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      await user.click(screen.getByTestId("add-identity-start"));
      const value = (await screen.findByTestId("add-identity-copy-1")).textContent;
      await leave(user);
      const question = screen.getByRole("group", { name: "Close without saving?" });
      expect(question).toHaveAccessibleDescription("The value shown works only with these steps. Once they are closed, a new try gives a new value, and the one you published must be replaced.");
      expect(within(question).getByRole("button", { name: "Keep open" })).toHaveFocus();
      expect(onClose).not.toHaveBeenCalled();
      expect(engine.callsTo("cancelIdentityProof")).toEqual([]);
      // Escape answers the question: the steps stay, with the same value.
      await user.keyboard("{Escape}");
      expect(screen.queryByTestId("add-identity-leave")).not.toBeInTheDocument();
      expect(screen.getByTestId("add-identity-steps")).toHaveFocus();
      expect(screen.getByTestId("add-identity-copy-1")).toHaveTextContent(value!);
      expect(onClose).not.toHaveBeenCalled();
      // Asked again, Keep open does the same.
      await leave(user);
      await user.click(screen.getByRole("button", { name: "Keep open" }));
      expect(screen.getByTestId("add-identity-finish")).toBeInTheDocument();
      expect(engine.callsTo("cancelIdentityProof")).toEqual([]);
      expect(onClose).not.toHaveBeenCalled();
    });

    it("closes an external tool's steps at once: nothing was published", async () => {
      const { user, engine, onClose } = dialog();
      answerBegin();
      engine.on("cancelIdentityProof", () => undefined);
      await user.click(screen.getByTestId("add-identity-ssh"));
      await user.type(screen.getByTestId("add-identity-subject"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl");
      await user.click(screen.getByTestId("add-identity-start"));
      await screen.findByTestId("add-identity-steps");
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledOnce();
      expect(engine.callsTo("cancelIdentityProof")).toEqual([{ draftId: "draft-1" }]);
    });

    it("needs a pasted signature from an external tool, and says when it is not one", async () => {
      const { user, engine } = dialog();
      answerBegin();
      await user.click(screen.getByTestId("add-identity-ssh"));
      await user.type(screen.getByTestId("add-identity-subject"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl");
      await user.click(screen.getByTestId("add-identity-start"));
      const finish = await screen.findByTestId("add-identity-finish");
      expect(finish).toHaveTextContent("Verify and save");
      expect(finish).toBeDisabled();
      await user.type(screen.getByTestId("add-identity-paste"), "not a signature");
      await user.click(finish);
      expect(await screen.findByTestId("add-identity-error")).toHaveTextContent("That is not the whole signaturePaste it from -----BEGIN SSH SIGNATURE----- to -----END SSH SIGNATURE-----.");
      // Refused in the page: nothing reached the engine.
      expect(engine.callsTo("completeIdentityProof")).toEqual([]);
    });

    it("marks a refused pasted signature's field and names why on it", async () => {
      const { user } = dialog();
      answerBegin();
      await user.click(screen.getByTestId("add-identity-ssh"));
      await user.type(screen.getByTestId("add-identity-subject"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl");
      await user.click(screen.getByTestId("add-identity-start"));
      const paste = await screen.findByTestId("add-identity-paste");
      expect(paste).not.toHaveAttribute("aria-invalid");
      await user.type(paste, "not a signature");
      await user.click(screen.getByTestId("add-identity-finish"));
      await screen.findByTestId("add-identity-error");
      expect(paste).toHaveAttribute("aria-invalid", "true");
      expect(paste).toHaveAccessibleDescription(/^That is not the whole signature ?Paste it from -----BEGIN SSH SIGNATURE----- to -----END SSH SIGNATURE-----\.$/);
    });

    it.each([
      ["ssh", "ssh-ed25519 not-a-key", /^That is not an SSH public key Paste the one line/],
      ["bitcoin", "bc1qnotanaddress", /^That is not a Bitcoin address Copy it again/],
      ["domain", "not a domain", /^Enter only the domain name, without a path or port$/],
    ])("marks a %s subject Continue refuses and names why on it, until it is changed", async (id, bad, said) => {
      const { user } = dialog();
      answerBegin();
      await user.click(screen.getByTestId(`add-identity-${id}`));
      const field = screen.getByTestId("add-identity-subject");
      await user.type(field, bad);
      await user.click(screen.getByTestId("add-identity-start"));
      await screen.findByTestId("add-identity-error");
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveAccessibleDescription(said);
      // Typed again, the refusal was about what was there before: it goes, and the field is no longer said invalid.
      await user.type(field, "x");
      expect(screen.queryByTestId("add-identity-error")).toBeNull();
      expect(field).not.toHaveAttribute("aria-invalid");
      expect(field).not.toHaveAttribute("aria-describedby");
    });
    it("keeps the focus on Verify and save while it checks, and there when it is refused", async () => {
      const { user, engine } = dialog();
      answerBegin();
      let refuse!: (e: Error) => void;
      engine.on("completeIdentityProof", () => new Promise((_, reject) => { refuse = reject; }));
      await user.click(screen.getByTestId("add-identity-domain"));
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      await user.click(screen.getByTestId("add-identity-start"));
      const finish = await screen.findByTestId("add-identity-finish");
      finish.focus();
      await user.keyboard("{Enter}");
      expect(finish).not.toBeDisabled();
      expect(finish).toHaveAttribute("aria-busy", "true");
      expect(finish).toHaveFocus();
      await act(async () => { refuse(new Error("TXT record not found")); });
      expect(await screen.findByTestId("add-identity-error")).toHaveTextContent("TXT record not found");
      expect(finish).toHaveFocus();
    });

    it("says the check out loud while it runs, from a status that was there before it", async () => {
      const { user, engine } = dialog();
      answerBegin();
      engine.on("completeIdentityProof", () => new Promise(() => {}));
      await user.click(screen.getByTestId("add-identity-domain"));
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      await user.click(screen.getByTestId("add-identity-start"));
      await screen.findByTestId("add-identity-finish");
      const status = screen.getByTestId("add-identity-progress-live");
      expect(status).toHaveAttribute("role", "status");
      expect(status).toHaveTextContent(/^$/);
      await user.click(screen.getByTestId("add-identity-finish"));
      expect(status).toHaveTextContent("Checking it the way your contacts will…");
      expect(screen.getByTestId("add-identity-progress-live")).toBe(status);
    });
  });

  /**
   * Copy on a command or a statement: it is pasted into a terminal next, so "Copied" is said only once it is. A refused
   * copy leaves the clipboard as it was, and pasting that would run something else.
   */
  describe("Copy", () => {
    const execCommand = document.execCommand;
    afterEach(() => { vi.restoreAllMocks(); document.execCommand = execCommand; });

    const openCommand = async () => {
      const { user } = dialog();
      answerBegin();
      await user.click(screen.getByTestId("add-identity-ssh-github"));
      await user.type(screen.getByTestId("add-identity-subject"), "octocat");
      await user.click(screen.getByTestId("add-identity-start"));
      const command = await screen.findByTestId("add-identity-copy-0");
      return { user, command, step: command.closest("li")! };
    };

    it("a refused copy says so, never Copied, and leaves the command to select", async () => {
      const { user, command, step } = await openCommand();
      vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new DOMException("Write permission denied.", "NotAllowedError"));
      document.execCommand = vi.fn(() => false);
      await user.click(within(step).getByRole("button", { name: "Copy step 1" }));
      expect(await within(step).findByTestId("add-identity-copy-error")).toHaveTextContent("Could not copy. Select the text above and copy it yourself.");
      expect(within(step).queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
      expect(command).toHaveClass("select-all");
    });

    it("with no Clipboard API, copies the older way and says Copied", async () => {
      const { user, command, step } = await openCommand();
      vi.spyOn(navigator, "clipboard", "get").mockReturnValue(undefined as unknown as Clipboard);
      const copied: string[] = [];
      // The older route copies from a textarea it adds at the end of the page for the moment.
      document.execCommand = vi.fn(() => { copied.push(document.body.querySelector<HTMLTextAreaElement>(":scope > textarea:last-of-type")!.value); return true; });
      await user.click(within(step).getByRole("button", { name: "Copy step 1" }));
      expect(await within(step).findByRole("button", { name: "Copied" })).toBeInTheDocument();
      expect(copied).toEqual([command.textContent]);
      expect(within(step).queryByTestId("add-identity-copy-error")).not.toBeInTheDocument();
    });

    it("a copy that worked says Copied, and takes an earlier refusal away", async () => {
      const { user, command, step } = await openCommand();
      vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new DOMException("Document is not focused.", "NotAllowedError"));
      document.execCommand = vi.fn(() => false);
      await user.click(within(step).getByRole("button", { name: "Copy step 1" }));
      await within(step).findByTestId("add-identity-copy-error");
      const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
      await user.click(within(step).getByRole("button", { name: "Copy step 1" }));
      expect(await within(step).findByRole("button", { name: "Copied" })).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith(command.textContent);
      expect(within(step).queryByTestId("add-identity-copy-error")).not.toBeInTheDocument();
    });

    it("each Copy names its step, so a button list or a voice command tells them apart",async () => {
      const { user } = dialog();
      answerBegin();
      await user.click(screen.getByTestId("add-identity-domain"));
      await user.type(screen.getByTestId("add-identity-subject"), "example.com");
      await user.click(screen.getByTestId("add-identity-start"));
      const steps = await screen.findByTestId("add-identity-steps");
      const names = (list: HTMLElement) => within(list).getAllByRole("button").map(b => b.getAttribute("aria-label") ?? b.textContent);
      expect(names(steps)).toEqual(["Copy step 1", "Copy step 2"]);
      // The visible "Copy" starts each name, for "click Copy step 2".
      expect(within(steps).getByRole("button", { name: "Copy step 2" })).toHaveTextContent(/^Copy$/);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
    });

    it("says Copied once from a status beside the button, which keeps its step as its name", async () => {
      const { user, step } = await openCommand();
      vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
      const status = within(step).getByRole("status");
      expect(status).toHaveTextContent(/^$/);
      await user.click(within(step).getByRole("button", { name: "Copy step 1" }));
      expect(await within(step).findByText("Copied!", { selector: "[role=status]" })).toBe(status);
      expect(within(step).getByRole("button", { name: "Copied" })).toBeInTheDocument();
      await waitFor(() => expect(within(step).getByRole("button", { name: "Copy step 1" })).toBeInTheDocument(), { timeout: 3000 });
      expect(status).toHaveTextContent(/^$/);
    });
  });
});
