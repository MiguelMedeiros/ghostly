import { act, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ProfileDidView } from "@ghostly/browser/shared/types";
import { IdentityProofsSection } from "../../components/identities/IdentityProofsSection";
import { renderApp as render } from "../render";
import { DAY, now, proofView } from "./views";
import { formatAt } from "../../lib/time";

// covers: did.dht.public-links, did.dht.profile

const renderApp = (...args: Parameters<typeof render>) => { const shown = render(...args); document.documentElement.dataset.reduceMotion = "true"; return shown; };

const DID = "did:dht:cyuoqaf7itop8ohww4yn5ojg13qaq83r9zihgqntc5i9zwrfdfoo";
const didView = (patch: Partial<ProfileDidView> = {}): ProfileDidView => ({ id: DID, listed: [], alsoKnownAs: [], upToDate: false, ...patch });
const identities = () => screen.getAllByTestId("did-identity");
const switches = () => screen.getAllByTestId("did-list");
/** Proofs that arrive after the page mounted bring their card up (useNewProof): back to the Ghostly card. */
const ghostlyCard = (user: ReturnType<typeof renderApp>["user"]) => user.click(screen.getByTestId("identity-ghostly"));

/** Identities → Yours → the Ghostly card's details: the profile's public DID and what it lists. */
describe("Public DID", () => {
  it("shows the profile's did:dht with Copy and a QR code, and whether it is published", async () => {
    const { engine, user } = renderApp(<IdentityProofsSection />);
    expect(screen.queryByTestId("did-section")).not.toBeInTheDocument();
    act(() => engine.update({ did: didView() }));
    const section = screen.getByTestId("did-section");
    expect(within(section).getByTestId("did-id")).toHaveTextContent(DID);
    expect(within(section).getByTestId("did-id")).toHaveAttribute("dir", "ltr");
    expect(section).toHaveTextContent("Public DID");
    expect(section).toHaveTextContent("no chat uses it");
    expect(screen.getByTestId("did-published")).toHaveTextContent("Not published");
    expect(screen.getByTestId("did-status")).toHaveTextContent("Publishing…");

    await user.click(screen.getByTestId("did-copy"));
    expect(await navigator.clipboard.readText()).toBe(DID);
    expect(screen.getByTestId("did-copy")).toHaveTextContent("Copied");

    expect(screen.queryByTestId("did-qr")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("did-qr-toggle"));
    expect(screen.getByTestId("did-qr").querySelector("svg")).toBeInTheDocument();
    expect(screen.getByTestId("did-qr-toggle")).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByTestId("did-qr-toggle"));
    expect(screen.queryByTestId("did-qr")).not.toBeInTheDocument();

    const at = Date.UTC(2026, 8, 25, 12, 0);
    act(() => engine.update({ did: didView({ published: { at, versionId: "1790000000" }, upToDate: true }) }));
    expect(screen.getByTestId("did-published")).toHaveTextContent("Published");
    // The text is read with its spaces made plain: compare it with the time's spaces made plain too (where the engine
    // writes a plain space before "AM", formatAt keeps them together with a no-break one).
    expect(screen.getByTestId("did-status")).toHaveTextContent(`Published ${formatAt(at, { dateStyle: "medium", timeStyle: "short" }, "en").replace(/\s+/g, " ")}`);
    act(() => engine.update({ did: didView({ published: { at, versionId: "1790000000" }, upToDate: false }) }));
    expect(screen.getByTestId("did-status")).toHaveTextContent("Publishing the change…");
    act(() => engine.update({ did: didView({ published: { at, versionId: "1790000000" }, error: "Publish failed on every relay" }) }));
    expect(screen.getByTestId("did-status")).toHaveTextContent("Could not publish: Can't reach the relays. Trying again in a few minutes.");
    act(() => engine.update({ did: didView(), settings: { online: false } }));
    expect(screen.getByTestId("did-status")).toHaveTextContent("Not published while the network is off.");
  });

  it("keeps a published document Published when only its refresh failed, and says offline while the device has no network", () => {
    const at = Date.UTC(2026, 8, 25, 12, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at + 30 * 60_000);
    try {
      const { engine } = renderApp(<IdentityProofsSection />);
      const time = formatAt(at, { dateStyle: "medium", timeStyle: "short" }, "en").replace(/\s+/g, " ");
      // The hourly refresh of an unchanged document failed: it is still out there, so it stays Published, with a muted note.
      act(() => engine.update({ did: didView({ published: { at, versionId: "1790000000" }, upToDate: true, error: "Publish failed on every relay" }) }));
      expect(screen.getByTestId("did-published")).toHaveTextContent(/^Published$/);
      expect(screen.getByTestId("did-status")).toHaveTextContent(`Published ${time}. The last refresh did not go out; trying again in a few minutes.`);
      expect(screen.getByTestId("did-status")).not.toHaveTextContent("Could not publish");
      expect(screen.getByTestId("did-status")).toHaveAttribute("data-tone", "muted");

      // Never published, and the device has no network: offline, not a relay error.
      const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      try {
        act(() => { engine.update({ did: didView({ error: "Publish failed on every relay" }) }); window.dispatchEvent(new Event("offline")); });
        expect(screen.getByTestId("did-published")).toHaveTextContent("Not published");
        expect(screen.getByTestId("did-status")).toHaveTextContent("Not published while the network is off.");
      } finally { onLine.mockRestore(); act(() => { window.dispatchEvent(new Event("online")); }); }
    } finally { vi.useRealTimers(); }
  });

  it("turns Not published with the red line once the last good put is older than Mainline keeps it", () => {
    const at = Date.UTC(2026, 8, 25, 12, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at + 3 * 60 * 60_000);
    try {
      const { engine } = renderApp(<IdentityProofsSection />);
      // Three hours of failed refreshes with the relays out of reach: resolvers no longer find the document.
      act(() => engine.update({ did: didView({ published: { at, versionId: "1790000000" }, upToDate: true, error: "Publish failed on every relay" }) }));
      expect(screen.getByTestId("did-published")).toHaveTextContent("Not published");
      expect(screen.getByTestId("did-status")).toHaveTextContent("Could not publish: Can't reach the relays. Trying again in a few minutes.");
      expect(screen.getByTestId("did-status")).toHaveAttribute("data-tone", "error");
      // The same with the network off in Settings: nothing is tried, so it says so instead of the relay error.
      act(() => engine.update({ settings: { online: false } }));
      expect(screen.getByTestId("did-published")).toHaveTextContent("Not published");
      expect(screen.getByTestId("did-status")).toHaveTextContent("Not published while the network is off.");
    } finally { vi.useRealTimers(); }
  });

  it("after the device clock is set back, a last good put dated ahead of now counts as long ago, not as just now", () => {
    const at = Date.UTC(2026, 8, 25, 12, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    // Put at 12:00, then the clock went back a day while every refresh failed: how long Mainline kept it is unknown.
    vi.setSystemTime(at - 24 * 60 * 60_000);
    try {
      const { engine } = renderApp(<IdentityProofsSection />);
      act(() => engine.update({ did: didView({ published: { at, versionId: "1790000000" }, upToDate: true, error: "Publish failed on every relay" }) }));
      expect(screen.getByTestId("did-published")).toHaveTextContent("Not published");
      expect(screen.getByTestId("did-status")).toHaveTextContent("Could not publish: Can't reach the relays. Trying again in a few minutes.");
      expect(screen.getByTestId("did-status")).toHaveAttribute("data-tone", "error");
    } finally { vi.useRealTimers(); }
  });

  it("with the network off in Settings, a published document whose last refresh failed does not promise another try", () => {
    const at = Date.UTC(2026, 8, 25, 12, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at + 30 * 60_000);
    try {
      const { engine } = renderApp(<IdentityProofsSection />);
      const time = formatAt(at, { dateStyle: "medium", timeStyle: "short" }, "en").replace(/\s+/g, " ");
      act(() => engine.update({ did: didView({ published: { at, versionId: "1790000000" }, upToDate: true, error: "Publish failed on every relay" }), settings: { online: false } }));
      expect(screen.getByTestId("did-published")).toHaveTextContent(/^Published$/);
      expect(screen.getByTestId("did-status")).toHaveTextContent(`Published ${time}.`);
      expect(screen.getByTestId("did-status")).not.toHaveTextContent("trying again");
    } finally { vi.useRealTimers(); }
  });

  it("warns that listed identities are public for good, and has nothing to list without identities that have an address", async () => {
    const { engine, user } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ did: didView(), identityProofs: [proofView({ id: "ssh", provider: "ssh", subject: "SHA256:abc" })] }));
    await ghostlyCard(user);
    expect(screen.getByTestId("did-warning")).toHaveTextContent("Public to everyone, for good");
    // The why behind the ⓘ.
    await user.click(screen.getByTestId("did-warning-info"));
    expect(screen.getByText(/some resolvers keep copies/)).toBeInTheDocument();
    expect(screen.getByTestId("did-none")).toBeInTheDocument();
    expect(screen.queryByTestId("did-list")).not.toBeInTheDocument();
  });

  it("offers a switch per identity, off by default, that lists it and takes it out", async () => {
    const { engine, user } = renderApp(<IdentityProofsSection />);
    engine.on("setDidListed", () => undefined);
    act(() => engine.update({ did: didView(), identityProofs: [
      proofView({ id: "domain", provider: "domain", subject: "example.com", publicUri: "https://example.com" }),
      proofView({ id: "ssh", provider: "ssh", subject: "SHA256:abc" }),
      proofView({ id: "github", provider: "ssh-github", subject: "octocat", verified: { subject: "octocat", source: "SSH signature" }, publicUri: "https://github.com/octocat" }),
    ] }));
    await ghostlyCard(user);
    expect(identities().map(i => i.dataset.proofId)).toEqual(["domain", "github"]);
    expect(identities()[0]).toHaveTextContent("https://example.com");
    expect(switches().map(s => s.getAttribute("aria-checked"))).toEqual(["false", "false"]);
    expect(switches()[1]).toHaveAccessibleName(/^List GitHub \(SSH key\) .*octocat publicly in my DID$/);

    await user.click(switches()[1]);
    expect(engine.callsTo("setDidListed")).toEqual([{ id: "github", listed: true }]);
    act(() => engine.update({ did: didView({ listed: ["github"], alsoKnownAs: ["https://github.com/octocat"] }) }));
    expect(switches().map(s => s.getAttribute("aria-checked"))).toEqual(["false", "true"]);
    await user.click(switches()[1]);
    expect(engine.callsTo("setDidListed")).toEqual([{ id: "github", listed: true }, { id: "github", listed: false }]);
  });

  it("keeps the keyboard focus on a switch while its listing is saved, and takes no second press then", async () => {
    let release!: () => void;
    const { engine, user } = renderApp(<IdentityProofsSection />);
    engine.on("setDidListed", () => new Promise<void>((resolve) => { release = resolve; }));
    act(() => engine.update({ did: didView(), identityProofs: [
      proofView({ id: "domain", provider: "domain", subject: "example.com", publicUri: "https://example.com" }),
      proofView({ id: "github", provider: "ssh-github", subject: "octocat", verified: { subject: "octocat", source: "SSH signature" }, publicUri: "https://github.com/octocat" }),
    ] }));
    await ghostlyCard(user);
    const toggle = switches()[1];
    toggle.focus();
    await user.keyboard(" ");
    expect(engine.callsTo("setDidListed")).toEqual([{ id: "github", listed: true }]);
    // Busy, not disabled: a disabled button would drop the focus to the page, and the next Tab would start from the top.
    expect(toggle).toHaveFocus();
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute("aria-busy", "true");
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    await user.keyboard(" ");
    expect(engine.callsTo("setDidListed")).toHaveLength(1);
    // The other switch waits for this call to end.
    expect(switches()[0]).toBeDisabled();
    await act(async () => { release(); });
    act(() => engine.update({ did: didView({ listed: ["github"], alsoKnownAs: ["https://github.com/octocat"] }) }));
    expect(switches()[1]).not.toHaveAttribute("aria-busy");
    expect(switches()[1]).toHaveAttribute("aria-checked", "true");
    expect(switches()[1]).toHaveFocus();
    expect(switches()[0]).toBeEnabled();
  });

  it("says why a listing was refused, and keeps an expired identity out until it is renewed", async () => {
    const { engine, user } = renderApp(<IdentityProofsSection />);
    engine.on("setDidListed", () => { throw new Error("Your DID has no room for another identity (1000 bytes). Take one out first."); });
    act(() => engine.update({ did: didView({ listed: ["old"] }), identityProofs: [
      proofView({ id: "domain", provider: "domain", subject: "example.com", publicUri: "https://example.com" }),
      proofView({ id: "old", provider: "domain", subject: "old.example", publicUri: "https://old.example", expiresAt: now() - DAY }),
      proofView({ id: "gone", provider: "domain", subject: "gone.example", publicUri: "https://gone.example", expiresAt: now() - DAY }),
    ] }));
    await ghostlyCard(user);
    await user.click(switches()[0]);
    expect(await screen.findByTestId("did-error")).toHaveTextContent("no room for another identity");
    // Listed but expired: still on, so it can be taken out; not listed and expired: cannot be turned on.
    expect(identities()[1]).toHaveTextContent("Expired: not listed until you renew it");
    expect(switches()[1]).toBeEnabled();
    expect(switches()[1]).toHaveAttribute("aria-checked", "true");
    expect(switches()[2]).toBeDisabled();
  });
});
