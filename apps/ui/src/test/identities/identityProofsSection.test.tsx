import { act, screen, within } from "@testing-library/react";
import { useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { IDENTITY_PROVIDERS } from "@ghostly/browser/proofs/registry";
import { IdentityProofsSection } from "../../components/identities/IdentityProofsSection";
import { date } from "../../lib/identities";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { linkView } from "../fakeEngine";
import { LANGUAGES, lookup } from "../i18n/locales";
import { renderApp as render } from "../render";
import { DAY, identitiesView, now, proofView, sharedView } from "./views";

// covers: proofs.deck, proofs.revoke, proofs.expiry, proofs.withdraw, proofs.ghostly-card, proofs.atproto.remove

/**
 * The swing a card makes as it comes up is skipped with reduced motion: only the choice is tested. Set after the
 * render, which applies the profile's own setting (off) as it mounts.
 */
const renderApp = (...args: Parameters<typeof render>) => { const shown = render(...args); document.documentElement.dataset.reduceMotion = "true"; return shown; };

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

const cards = () => screen.getAllByTestId("identity-proof");
const ghostly = () => screen.getByTestId("identity-ghostly");
const panel = () => screen.getByTestId("identity-panel");
const chosen = () => screen.getAllByRole("tab").filter(t => t.getAttribute("aria-selected") === "true");

/** Identities → Yours: the proofs this profile holds, as a deck of ID cards over the chosen one's panel. */
describe("IdentityProofsSection", () => {
  it("is only the Ghostly card while there are no proofs, and its panel points at New", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />);
    expect(screen.getByRole("tablist", { name: "Your identities" })).toBeInTheDocument();
    // Adding is the page's New, not a card in the deck.
    expect(screen.getAllByRole("tab").map(t => t.dataset.testid)).toEqual(["identity-ghostly"]);
    expect(screen.queryByTestId("identity-add")).not.toBeInTheDocument();
    expect(chosen()).toEqual([ghostly()]);
    expect(panel()).toHaveTextContent("what contacts see unless you share another");
    expect(screen.getByTestId("identity-empty")).toHaveTextContent("No other identities yet. Choose New to prove");
    expect(screen.queryByTestId("identity-proof")).not.toBeInTheDocument();
    // Once there is one, the hint goes.
    act(() => engine.update({ identityProofs: [proofView({ id: "a" })] }));
    await user.click(ghostly());
    expect(screen.queryByTestId("identity-empty")).not.toBeInTheDocument();
  });

  it("makes an ID card of each proof, with its provider, subject, category, validity and sharing", () => {
    const valid = now() + 30 * DAY, gone = now() - 2 * DAY;
    const { engine } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ identityProofs: [
      proofView({ id: "a", provider: "domain", subject: "example.com", expiresAt: valid }),
      proofView({ id: "b", provider: "oidc", subject: "https://accounts.google.com", expiresAt: valid, sharedWith: 1,
        verified: { subject: "https://accounts.google.com#1234", source: "ID token signed by accounts.google.com", attester: "accounts.google.com" } }),
      proofView({ id: "c", provider: "ssh-github", subject: "octocat", expiresAt: gone, sharedWith: 3, verified: { subject: "octocat", source: "SSH signature" } }),
    ] }));
    expect(screen.getAllByRole("tab").map(t => t.dataset.testid)).toEqual(["identity-ghostly", "identity-proof", "identity-proof", "identity-proof"]);
    const [domain, oidc, github] = cards();
    expect(domain).toHaveTextContent("Domain");
    expect(domain).toHaveTextContent("Your own key");
    expect(domain).toHaveTextContent("Verified");
    expect(within(domain).getByTestId("identity-proof-subject")).toHaveTextContent("example.com");
    expect(domain).toHaveTextContent(`Valid until ${date(valid)}`);
    expect(domain).toHaveTextContent("Not shared");

    expect(oidc).toHaveTextContent("Account at a provider");
    expect(oidc).toHaveTextContent("Attested by accounts.google.com");
    // The full account is kept in the title; the card shows the provider.
    expect(within(oidc).getByTestId("identity-proof-subject")).toHaveAttribute("title", "https://accounts.google.com#1234");
    expect(oidc).toHaveTextContent("Shared in 1 chat");
    expect(oidc).not.toHaveTextContent("Shared in 1 chats");
    // Its ink is its provider's: Google's, not the generic account's.
    expect(oidc).toHaveClass("id-card-oidc-google");

    expect(github).toHaveTextContent("GitHub (SSH key)");
    expect(github).toHaveTextContent(`Expired ${date(gone)}`);
    expect(github).toHaveTextContent("Shared in 3 chats");
    expect(github).toHaveClass("id-card-ssh-github");
  });

  it("names a proof from a provider this app does not know by its id", () => {
    const { engine } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ identityProofs: [proofView({ provider: "some-plugin", subject: "alice", verified: { subject: "alice", source: "Plugin" } })] }));
    expect(cards()[0]).toHaveTextContent("some-plugin");
    expect(cards()[0]).toHaveClass("id-card-key");
  });

  it("shows the chosen card's details below, and follows the choice by click and by key", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ identityProofs: [proofView({ id: "a" }), proofView({ id: "b", subject: "example.net", verified: { subject: "example.net", source: "DNS TXT record" } })] }));
    expect(chosen()).toEqual([cards()[0]]);
    expect(panel()).toHaveAttribute("aria-labelledby", "identity-tab-a");
    expect(within(panel()).getByTestId("identity-panel-subject")).toHaveTextContent("example.com");
    expect(within(panel()).getByTestId("identity-panel-subject")).toHaveAttribute("dir", "ltr");
    expect(panel()).toHaveTextContent("DNS TXT record. Only the holder of this key could have made this proof.");

    await user.click(cards()[1]);
    expect(chosen()).toEqual([cards()[1]]);
    expect(panel()).toHaveAttribute("aria-labelledby", "identity-tab-b");
    expect(within(panel()).getByTestId("identity-panel-subject")).toHaveTextContent("example.net");

    // The last card goes round to the first; the arrows under the deck go round too.
    await user.keyboard("{ArrowRight}");
    expect(chosen()).toEqual([ghostly()]);
    expect(ghostly()).toHaveFocus();
    await user.keyboard("{End}");
    expect(chosen()).toEqual([cards()[1]]);
    await user.keyboard("{Home}");
    expect(chosen()).toEqual([ghostly()]);
    await user.click(screen.getByTestId("identity-deck-prev"));
    expect(chosen()).toEqual([cards()[1]]);
    // No card opens a dialog.
    cards()[1].focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("brings up a proof as soon as it is added", () => {
    const { engine } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ identityProofs: [proofView({ id: "a" })] }));
    expect(chosen()).toEqual([cards()[0]]);
    act(() => engine.update({ identityProofs: [proofView({ id: "a" }), proofView({ id: "b", subject: "example.net" })] }));
    expect(chosen()).toEqual([cards()[1]]);
  });

  it("says in its panel how to renew a proof in its last days", async () => {
    const t = now();
    const onAdd = vi.fn();
    const { user, engine } = renderApp(<IdentityProofsSection onAdd={onAdd} />);
    act(() => engine.update({ identityProofs: [proofView({ id: "soon", issuedAt: t - 28 * DAY, expiresAt: t + 2 * DAY })] }));
    expect(within(cards()[0]).getByTestId("identity-proof-expiring")).toHaveTextContent("Expires in 2 days");
    expect(within(panel()).getByTestId("identity-panel-status")).toHaveTextContent("Expires in 2 days");
    expect(panel()).toHaveTextContent("Add it again to renew it; then remove this one.");
    // Renewing is adding it again: the page's add flow.
    await user.click(screen.getByTestId("identity-renew"));
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it("lists the chats it is shared in, and stops sharing it in one", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />);
    engine.on("withdrawIdentityProof", () => undefined);
    act(() => engine.update({
      identityProofs: [proofView({ id: "a", sharedWith: 1 })],
      links: [linkView({ id: "link-1", identities: identitiesView({ shared: [sharedView({ id: "a", status: "accepted" })] }) }), linkView({ id: "link-2", identities: identitiesView({ shared: [sharedView({ id: "a", status: "withdrawn" })] }) })],
    }));
    const sharing = screen.getByTestId("identity-panel-sharing");
    expect(sharing).toHaveTextContent("Shared in 1 chat");
    const chats = within(sharing).getAllByTestId("identity-shared-chat");
    expect(chats).toHaveLength(1);
    expect(chats[0]).toHaveTextContent("Shared · verified by your contact");
    await user.click(within(chats[0]).getByTestId("identity-shared-stop"));
    expect(engine.callsTo("withdrawIdentityProof")).toEqual([{ linkId: "link-1", id: "a" }]);
  });

  it("says which contact each chat's Open chat and Stop sharing act on, keeping the visible words as their names", async () => {
    saveSession({ id: "chat-ana", mySeedB64: "seed", peerPubKeyB64: "ana-key", encKeyB64: "key", messages: [], createdAt: 0, label: "Ana" } as ChatSession);
    saveSession({ id: "chat-bruno", mySeedB64: "seed", peerPubKeyB64: "bruno-key", encKeyB64: "key", messages: [], createdAt: 0, label: "Bruno" } as ChatSession);
    const { user, engine } = renderApp(<IdentityProofsSection />);
    engine.on("withdrawIdentityProof", () => undefined);
    const shared = identitiesView({ shared: [sharedView({ id: "a", status: "accepted" })] });
    act(() => engine.update({
      identityProofs: [proofView({ id: "a", sharedWith: 2 })],
      links: [linkView({ id: "link-ana", peerPubKeyZ32: "ana-key", identities: shared }), linkView({ id: "link-bruno", peerPubKeyZ32: "bruno-key", identities: shared })],
    }));
    const sharing = screen.getByTestId("identity-panel-sharing");
    // Two buttons each named by what they show, as a voice control user says them, and described by whose chat it is.
    const stops = within(sharing).getAllByRole("button", { name: "Stop sharing" });
    expect(stops.map(b => b.getAttribute("aria-describedby"))).not.toContain(null);
    expect(new Set(stops.map(b => b.getAttribute("aria-describedby"))).size).toBe(2);
    expect(within(sharing).getByRole("button", { name: "Stop sharing", description: "Ana" })).toBe(stops[0]);
    expect(within(sharing).getByRole("button", { name: "Stop sharing", description: "Bruno" })).toBe(stops[1]);
    expect(within(sharing).getByRole("button", { name: "Open chat", description: "Ana" })).toBeInTheDocument();
    expect(within(sharing).getByRole("button", { name: "Open chat", description: "Bruno" })).toBeInTheDocument();
    // The one described as Bruno's stops sharing with Bruno.
    await user.click(within(sharing).getByRole("button", { name: "Stop sharing", description: "Bruno" }));
    expect(engine.callsTo("withdrawIdentityProof")).toEqual([{ linkId: "link-bruno", id: "a" }]);
  });

  it("a proof not shared yet points at the + in a chat, the only place that shares it, in every language", () => {
    const { engine } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ identityProofs: [proofView({ id: "a" })] }));
    expect(screen.getByTestId("identity-panel-sharing")).toHaveTextContent("Share it from the + in a chat, one contact at a time.");
    // A chat's Identities panel cannot share: it sends a person to the + too.
    for (const language of LANGUAGES) expect(lookup(language, "identities.mine.shareHint"), language).toContain("+");
  });

  it("asks before removing the chosen card, says what removing does, and asks the engine", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />);
    let finish!: () => void;
    engine.on("removeIdentityProof", () => new Promise<void>(resolve => { finish = resolve; }));
    act(() => engine.update({ identityProofs: [proofView({ id: "a" }), proofView({ id: "b", subject: "example.net" })] }));
    await user.click(cards()[1]);
    await user.click(screen.getByTestId("identity-proof-remove"));
    expect(screen.getByText(/a revocation is published/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove and stop sharing" }));
    expect(engine.callsTo("removeIdentityProof")).toEqual([{ id: "b" }]);
    // While the revocation is published, the card says so.
    expect(cards()[1]).toHaveTextContent("Revoking…");
    expect(screen.getByTestId("identity-proof-remove-confirm")).toHaveAttribute("aria-busy", "true");
    await act(async () => { finish(); });
    act(() => engine.update({ identityProofs: [proofView({ id: "a" })] }));
    expect(cards()).toHaveLength(1);
    expect(screen.queryByTestId("identity-proof-remove-confirm")).not.toBeInTheDocument();
    // The first card, the Ghostly one, comes up in its place.
    expect(chosen()).toEqual([ghostly()]);
  });

  it("forgets a half-made removal when another card comes up", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ identityProofs: [proofView({ id: "a" }), proofView({ id: "b", subject: "example.net" })] }));
    await user.click(screen.getByTestId("identity-proof-remove"));
    await user.click(cards()[1]);
    await user.click(cards()[0]);
    expect(screen.getByTestId("identity-proof-remove")).toBeInTheDocument();
    expect(screen.queryByTestId("identity-proof-remove-confirm")).not.toBeInTheDocument();
  });

  it("keeps the proof when the person says Keep", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ identityProofs: [proofView()] }));
    await user.click(screen.getByTestId("identity-proof-remove"));
    await user.click(screen.getByRole("button", { name: "Keep" }));
    expect(screen.getByTestId("identity-proof-remove")).toBeInTheDocument();
    expect(screen.queryByText(/a revocation is published/)).not.toBeInTheDocument();
    expect(engine.callsTo("removeIdentityProof")).toEqual([]);
  });

  describe("the keyboard focus stays in the panel", () => {
    const sharedTwice = () => ({
      identityProofs: [proofView({ id: "a", sharedWith: 2 })],
      links: [linkView({ id: "link-1", identities: identitiesView({ shared: [sharedView({ id: "a", status: "accepted" })] }) }), linkView({ id: "link-2", identities: identitiesView({ shared: [sharedView({ id: "a", status: "accepted" })] }) })],
    });

    it("gives Keep's focus back to Remove", async () => {
      const { user, engine } = renderApp(<IdentityProofsSection />);
      act(() => engine.update({ identityProofs: [proofView()] }));
      await user.click(screen.getByTestId("identity-proof-remove"));
      await user.click(screen.getByRole("button", { name: "Keep" }));
      expect(screen.getByTestId("identity-proof-remove")).toHaveFocus();
    });

    it("keeps it on Stop sharing while it runs and when it is refused, and moves it on once the share has gone", async () => {
      const { user, engine } = renderApp(<IdentityProofsSection />);
      let refuse!: (e: Error) => void, finish!: () => void;
      engine.on("withdrawIdentityProof", () => new Promise<void>((resolve, reject) => { finish = resolve; refuse = reject; }));
      act(() => engine.update(sharedTwice()));
      const stop = () => screen.getAllByTestId("identity-shared-stop");

      const first = stop()[0];
      await user.click(first);
      expect(first).not.toBeDisabled();
      expect(first).toHaveAttribute("aria-busy", "true");
      expect(first).toHaveFocus();
      await act(async () => { refuse(new Error("offline")); });
      expect(first).toHaveFocus();

      // The next chat's Stop sharing, once this one's row has gone and nothing runs.
      await user.click(first);
      act(() => engine.update({ links: sharedTwice().links.slice(1) }));
      await act(async () => { finish(); });
      expect(stop()).toHaveLength(1);
      expect(stop()[0]).toHaveFocus();

      // The last one: the panel's next control.
      await user.click(stop()[0]);
      await act(async () => { finish(); });
      act(() => engine.update({ links: [] }));
      expect(screen.getByTestId("identity-proof-remove")).toHaveFocus();
    });

    it("moves on from a Stop sharing that goes while the row stays (its withdrawal waits for the contact)", async () => {
      const { user, engine } = renderApp(<IdentityProofsSection />);
      engine.on("withdrawIdentityProof", () => undefined);
      const pending = linkView({ id: "link-1", identities: identitiesView({ shared: [sharedView({ id: "a", status: "withdrawal-pending" })] }) });
      act(() => engine.update({ identityProofs: [proofView({ id: "a", sharedWith: 1 })], links: [sharedTwice().links[0]] }));
      await user.click(screen.getByTestId("identity-shared-stop"));
      act(() => engine.update({ links: [pending] }));
      expect(screen.getByTestId("identity-shared-chat")).toBeInTheDocument();
      expect(screen.getByTestId("identity-proof-remove")).toHaveFocus();
    });

    it("keeps it on the confirmation while it revokes and when it is refused, and gives it to the card that comes up", async () => {
      const { user, engine } = renderApp(<IdentityProofsSection />);
      let refuse!: (e: Error) => void, finish!: () => void;
      engine.on("removeIdentityProof", () => new Promise<void>((resolve, reject) => { finish = resolve; refuse = reject; }));
      act(() => engine.update({ identityProofs: [proofView({ id: "a" }), proofView({ id: "b", subject: "example.net" })] }));
      await user.click(cards()[1]);
      await user.click(screen.getByTestId("identity-proof-remove"));
      const confirm = screen.getByTestId("identity-proof-remove-confirm");
      await user.click(confirm);
      expect(confirm).not.toBeDisabled();
      expect(confirm).toHaveFocus();
      await act(async () => { refuse(new Error("offline")); });
      expect(confirm).toHaveFocus();
      expect(panel()).toHaveTextContent("offline");

      await user.click(confirm);
      await act(async () => { finish(); });
      act(() => engine.update({ identityProofs: [proofView({ id: "a" })] }));
      expect(ghostly()).toHaveFocus();
    });
  });

  describe("a proof whose provider published something (an AT Protocol record)", () => {
    const atproto = IDENTITY_PROVIDERS.find(p => p.id === "atproto")!;
    const bluesky = () => proofView({ id: "bsky", provider: "atproto", subject: "did:plc:z72i7hdynmk6r22z27h6tvur", key: "k".repeat(52),
      verified: { subject: "did:plc:z72i7hdynmk6r22z27h6tvur", source: "Record signed with the account's key, from pds.example.com", display: { name: "@alice.bsky.social", source: "Handle checked both ways", fetchedAt: now() } } });

    it("deletes the record first, from the click, then removes and revokes", async () => {
      const { user, engine } = renderApp(<IdentityProofsSection />);
      engine.on("removeIdentityProof", () => undefined);
      let finish!: () => void;
      const run = vi.spyOn(atproto.unpublish!, "run").mockImplementation((_proof, ctx) => { ctx.onProgress("Deleting the record on pds.example.com…"); return new Promise<void>(resolve => { finish = resolve; }); });
      act(() => engine.update({ identityProofs: [bluesky()] }));
      await user.click(cards()[0]);
      await user.click(screen.getByTestId("identity-proof-remove"));
      expect(screen.getByText(/Also deletes the record on your server/)).toBeInTheDocument();
      await user.click(screen.getByTestId("identity-proof-remove-confirm"));
      expect(run).toHaveBeenCalledWith({ id: "bsky", subject: "did:plc:z72i7hdynmk6r22z27h6tvur", key: "k".repeat(52) }, expect.anything());
      expect(screen.getByTestId("identity-proof-remove-progress")).toHaveTextContent("Deleting the record on pds.example.com…");
      // The proof stays until its record is gone.
      expect(engine.callsTo("removeIdentityProof")).toEqual([]);
      await act(async () => { finish(); });
      expect(engine.callsTo("removeIdentityProof")).toEqual([{ id: "bsky" }]);
      run.mockRestore();
    });

    it("says the record's take-down out loud, in a status line there before it starts", async () => {
      const { user, engine } = renderApp(<IdentityProofsSection />);
      engine.on("removeIdentityProof", () => undefined);
      let progress!: (line: string) => void;
      const run = vi.spyOn(atproto.unpublish!, "run").mockImplementation((_proof, ctx) => { progress = ctx.onProgress; return new Promise<void>(() => {}); });
      act(() => engine.update({ identityProofs: [bluesky()] }));
      await user.click(cards()[0]);
      await user.click(screen.getByTestId("identity-proof-remove"));
      const live = screen.getByTestId("identity-proof-remove-live");
      expect(live).toHaveAttribute("role", "status");
      expect(live).toHaveTextContent(/^$/);
      await user.click(screen.getByTestId("identity-proof-remove-confirm"));
      act(() => progress("Deleting the record on pds.example.com…"));
      expect(live).toHaveTextContent("Deleting the record on pds.example.com…");
      expect(screen.getByTestId("identity-proof-remove-live")).toBe(live);
      run.mockRestore();
    });

    it("when the record cannot be deleted, says so and can remove the proof without it", async () => {
      const { user, engine } = renderApp(<IdentityProofsSection />);
      engine.on("removeIdentityProof", () => undefined);
      const run = vi.spyOn(atproto.unpublish!, "run").mockRejectedValue(new Error("You declined on your server."));
      act(() => engine.update({ identityProofs: [bluesky()] }));
      await user.click(cards()[0]);
      await user.click(screen.getByTestId("identity-proof-remove"));
      await user.click(screen.getByTestId("identity-proof-remove-confirm"));
      expect(await screen.findByRole("alert")).toHaveTextContent("You declined on your server.");
      expect(screen.getByText(/contacts still see it revoked/)).toBeInTheDocument();
      expect(engine.callsTo("removeIdentityProof")).toEqual([]);
      await user.click(screen.getByTestId("identity-proof-remove-anyway"));
      expect(engine.callsTo("removeIdentityProof")).toEqual([{ id: "bsky" }]);
      expect(run).toHaveBeenCalledTimes(1);
      run.mockRestore();
    });
  });

  it("shows why a removal failed and keeps asking", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />);
    engine.on("removeIdentityProof", () => { throw new Error("The revocation could not be published"); });
    act(() => engine.update({ identityProofs: [proofView()] }));
    await user.click(screen.getByTestId("identity-proof-remove"));
    await user.click(screen.getByTestId("identity-proof-remove-confirm"));
    expect(await screen.findByRole("alert")).toHaveTextContent("The revocation could not be published");
    expect(screen.getByTestId("identity-proof-remove-confirm")).toBeInTheDocument();
    expect(cards()[0]).toHaveTextContent("Verified");
  });

  describe("the Ghostly card", () => {
    it("comes first with the profile's name and picture, Default, one key per chat and the chats, with and without proofs", () => {
      const { engine } = renderApp(<IdentityProofsSection />);
      act(() => engine.update({ settings: { nick: "Ghost", avatar: "data:image/jpeg;base64,AAAA" }, links: [linkView({ id: "l1", createdAt: Date.UTC(2026, 0, 2) }), linkView({ id: "l2", peerPubKeyZ32: "other", createdAt: Date.UTC(2026, 0, 5) })] }));
      const card = ghostly();
      expect(screen.getAllByRole("tab")[0]).toBe(card);
      expect(chosen()).toEqual([card]);
      expect(card).toHaveClass("id-card-ghostly");
      expect(within(card).getByTestId("id-card-name")).toHaveTextContent("Ghost");
      expect(card.querySelector(".id-card-photo img")).toHaveAttribute("src", "data:image/jpeg;base64,AAAA");
      expect(card).toHaveTextContent("Default");
      expect(within(card).getByTestId("identity-proof-subject")).toHaveTextContent("One key per chat");
      expect(card).toHaveTextContent("Used in 2 chats");
      // The first profile has no date of its own: since its first chat.
      expect(card).toHaveTextContent(`Since ${date(Date.UTC(2026, 0, 2) / 1000)}`);
      expect(card.querySelector("[data-deck=face]")).toHaveAttribute("data-status", "default");
      // Its panel: what it is, and where the name and picture are edited.
      const panelOf = screen.getByTestId("identity-ghostly-panel");
      expect(within(panelOf).getByTestId("identity-ghostly-name")).toHaveTextContent("Ghost");
      expect(within(panelOf).getByTestId("identity-panel-status")).toHaveTextContent("Default");
      expect(panelOf).toHaveTextContent("a key pair made for each chat");
      expect(screen.getByTestId("identity-ghostly-edit")).toHaveTextContent("Edit profile");
      // Still first, and still there, once proofs come.
      act(() => engine.update({ identityProofs: [proofView({ id: "a" })] }));
      expect(screen.getAllByRole("tab").map(t => t.dataset.testid)).toEqual(["identity-ghostly", "identity-proof"]);
    });

    it("shows the name's initial without a picture, and that name and picture are hidden when not shared", () => {
      const { engine } = renderApp(<IdentityProofsSection />);
      act(() => engine.update({ settings: { nick: "Ghost", avatar: undefined } }));
      expect(within(ghostly()).getByTestId("id-card-monogram")).toHaveTextContent("G");
      act(() => engine.update({ settings: { nick: "Ghost", shareProfile: false } }));
      expect(within(ghostly()).queryByTestId("id-card-monogram")).not.toBeInTheDocument();
      expect(within(ghostly()).getByTestId("id-card-name")).toHaveTextContent("Name and picture hidden");
    });

    it("its Edit profile opens the Profile page", async () => {
      const { user } = renderApp(<><IdentityProofsSection /><Where /></>);
      await user.click(screen.getByTestId("identity-ghostly-edit"));
      expect(screen.getByTestId("where")).toHaveTextContent("/profile");
    });
  });

  it("in Arabic, keeps how a proof was checked and who attests it each in its own direction", () => {
    // English in an Arabic paragraph, isolated: the bracket and the period stay with the words they belong to.
    const { engine } = renderApp(<IdentityProofsSection />, { language: "ar" });
    act(() => engine.update({ identityProofs: [proofView({ id: "a", provider: "oidc", subject: "https://accounts.google.com",
      verified: { subject: "https://accounts.google.com#1234", source: "Nostr signature (NIP-01, BIP-340)", attester: "accounts.google.com (OIDC)" } })] }));
    const line = within(panel()).getByText((_, el) => el?.tagName === "P" && !!el.textContent?.startsWith("Nostr signature"));
    expect([...line.querySelectorAll("bdi")].map(bdi => bdi.textContent)).toEqual(["Nostr signature (NIP-01, BIP-340)", "accounts.google.com (OIDC)", "accounts.google.com (OIDC)"]);
    expect(line.textContent).toMatch(/^Nostr signature \(NIP-01, BIP-340\)\. يقول accounts\.google\.com \(OIDC\) إن/);
    expect(line.textContent).not.toContain("{{");
  });

  it("says how a Nostr proof was checked in the app's language, still in its own direction", () => {
    const npub = "a".repeat(64);
    const { engine } = renderApp(<IdentityProofsSection />, { language: "ar" });
    act(() => engine.update({ identityProofs: [proofView({ id: "n", provider: "nostr", subject: npub, verified: { subject: npub, source: "Nostr signature (NIP-01, BIP-340)" } })] }));
    const how = within(panel()).getByText((_, el) => el?.tagName === "BDI" && !!el.textContent?.startsWith("توقيع Nostr"));
    expect(how).toHaveTextContent("توقيع Nostr (NIP-01, BIP-340)");
    expect(how.parentElement!.textContent).not.toContain("signature");
  });
});
