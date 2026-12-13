import { act, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkView, ProfileDidView, PublicGraphView, PublicProfileView } from "@ghostly/browser/shared/types";
import type { NostrOwnView } from "@ghostly/browser/nostr/types";
import { ComposerIdentityPicker } from "../../components/identities/ComposerIdentities";
import { ContactFacePicker } from "../../components/identities/ContactFacePicker";
import { setFaceChoice } from "../../components/identities/contactFace";
import { IdentityActivity } from "../../components/identities/IdentityActivity";
import { IdentityProofsSection } from "../../components/identities/IdentityProofsSection";
import { NostrSection } from "../../components/nostr/NostrSection";
import { deleteSession, saveSession } from "../../lib/storage";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { DAY, identitiesView, now, proofView, receivedView, sharedView } from "./views";

// covers: proofs.deck, proofs.composer, proofs.page, proofs.did, proofs.contact-face, proofs.nostr, app.i18n

const PEER = "p".repeat(52);
const DID = "did:dht:cyuoqaf7itop8ohww4yn5ojg13qaq83r9zihgqntc5i9zwrfdfoo";
const SSH_FP = `SHA256:${"A".repeat(43)}`;
const SSH_SHORT = `SHA256:${"A".repeat(8)}…${"A".repeat(4)}`;
const NPUB = `npub1${"q".repeat(58)}`;

const paired = (patch: Partial<LinkView> = {}) =>
  linkView({ peerPubKeyZ32: PEER, pairing: { status: "ready" } as LinkView["pairing"], identities: identitiesView(), ...patch });

/** Every element showing `text` inside `root` is a `<bdi>` (with `dir` when given). */
function isBdi(root: HTMLElement, text: string, dir?: string): boolean {
  const shown = within(root).queryAllByText(text);
  return shown.length > 0 && shown.every(el => el.tagName === "BDI" && (dir === undefined ? !el.hasAttribute("dir") : el.getAttribute("dir") === dir));
}

describe("in Arabic, Identities and Nostr isolate mixed-direction labels, names, short keys and URLs", () => {
  afterEach(() => {
    deleteSession("chat-bob");
    setFaceChoice(PEER, "none");
  });

  it("carries dir=rtl on translated ID card fields inside the LTR deck, including Ghostly subjectWords", () => {
    const { engine } = renderApp(<IdentityProofsSection />, { language: "ar" });
    document.documentElement.dataset.reduceMotion = "true";
    const ssh = proofView({
      id: "ssh-1",
      provider: "ssh",
      subject: SSH_FP,
      verified: { subject: SSH_FP, source: "SSH signature" },
      expiresAt: now() + 3 * DAY,
      sharedWith: 1,
    });
    const github = proofView({
      id: "gh-1",
      provider: "ssh-github",
      subject: "octo-cat",
      verified: { subject: "octo-cat", source: "github.com" },
    });
    act(() => engine.update({ settings: { nick: "Alice!" }, identityProofs: [ssh, github] }));

    const ghostlyTab = screen.getByTestId("identity-ghostly");
    const ghostlyWords = within(ghostlyTab).getByTestId("identity-proof-subject").querySelector("bdi")!;
    expect(ghostlyWords).toHaveAttribute("dir", "rtl");

    const [sshTab, ghTab] = screen.getAllByTestId("identity-proof");
    expect(isBdi(sshTab!, "مفتاح SSH", "rtl"), "SSH card label").toBe(true);
    expect(isBdi(ghTab!, "GitHub (مفتاح SSH)", "rtl"), "GitHub SSH card label").toBe(true);
    expect(sshTab!.querySelector('.id-card-status-text > bdi[dir="rtl"]')).not.toBeNull();
    expect(sshTab!.querySelector('.id-card-field-category > bdi[dir="rtl"]')).not.toBeNull();
    expect(sshTab!.querySelector('.id-card-field-validity > bdi[dir="rtl"]')).not.toBeNull();
    expect(sshTab!.querySelector('.id-card-field-shared > bdi[dir="rtl"]')).not.toBeNull();
  });

  it("isolates the Ghostly name, refused-by contact names and shared-chat contact name on Identities -> Yours", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />, { language: "ar" });
    document.documentElement.dataset.reduceMotion = "true";
    saveSession({
      id: "chat-bob",
      profile: "paired-chat/1",
      mySeedB64: "seed",
      peerPubKeyB64: PEER,
      encKeyB64: "enc",
      messages: [],
      createdAt: Date.now(),
      nick: "Bob!",
      label: "Bob!",
      nickSource: "profile",
    });
    const ssh = proofView({
      id: "ssh-1",
      provider: "ssh",
      subject: SSH_FP,
      verified: { subject: SSH_FP, source: "SSH signature" },
      sharedWith: 1,
    });
    const link = paired({
      identities: identitiesView({
        shared: [sharedView({ id: "ssh-1", provider: "ssh", subject: SSH_FP, status: "rejected", error: "expired" })],
      }),
    });
    act(() => engine.update({ settings: { nick: "Alice!" }, identityProofs: [ssh], links: [link] }));

    expect(isBdi(screen.getByTestId("identity-proof-refused"), "Bob!"), "refusedBy name").toBe(true);
    expect(isBdi(screen.getByTestId("identity-shared-chat"), "Bob!"), "shared-chat name").toBe(true);

    await user.click(screen.getByTestId("identity-ghostly"));
    expect(isBdi(screen.getByTestId("identity-ghostly-name"), "Alice!"), "Ghostly row name").toBe(true);
  });

  it("isolates Public DID short subjects and publicUri left to right, and isolates the switch aria-label in RTL", async () => {
    const { user, engine } = renderApp(<IdentityProofsSection />, { language: "ar" });
    document.documentElement.dataset.reduceMotion = "true";
    const did: ProfileDidView = { id: DID, listed: [], alsoKnownAs: [], upToDate: false };
    const openpgpFp = "0123456789ABCDEF0123456789ABCDEF01234567";
    const openpgp = proofView({
      id: "pgp-1",
      provider: "openpgp",
      subject: openpgpFp,
      verified: { subject: openpgpFp, source: "OpenPGP signature" },
      publicUri: `openpgp4fpr:${openpgpFp}`,
    });
    const domain = proofView({
      id: "dom-1",
      provider: "domain",
      subject: "example.com",
      verified: { subject: "example.com", source: "DNS TXT record" },
      publicUri: "https://example.com/",
    });
    act(() => engine.update({ did, identityProofs: [openpgp, domain] }));
    await user.click(screen.getByTestId("identity-ghostly"));

    const rows = screen.getAllByTestId("did-identity");
    expect(isBdi(rows[0]!, "…89AB CDEF 0123 4567", "ltr"), "DID short fingerprint").toBe(true);
    expect(isBdi(rows[0]!, `openpgp4fpr:${openpgpFp}`, "ltr"), "DID OpenPGP URI").toBe(true);
    expect(isBdi(rows[1]!, "https://example.com/", "ltr"), "DID domain trailing-slash URI").toBe(true);
    expect(screen.getAllByTestId("did-list")[0]!.getAttribute("aria-label")).toContain("\u2066…89AB CDEF 0123 4567\u2069");
  });

  it("isolates short keys and profile names in ComposerIdentityPicker hints", async () => {
    const { user, engine } = renderApp(<ComposerIdentityPicker peerKey={PEER} contact="Bob!" onClose={vi.fn()} />, { language: "ar" });
    document.documentElement.dataset.reduceMotion = "true";
    const ssh = proofView({
      id: "ssh-1",
      provider: "ssh",
      subject: SSH_FP,
      verified: { subject: SSH_FP, source: "SSH signature", display: { name: "alice!", source: "SSH key", fetchedAt: now() } },
    });
    act(() => engine.update({ settings: { nick: "Alice!" }, links: [paired()], identityProofs: [ssh] }));

    const hint = screen.getByTestId("composer-identity-hint");
    expect(hint.textContent).toContain("\u2068Bob!\u2069");
    expect(isBdi(hint, SSH_SHORT, "ltr"), "seesLine short key").toBe(true);

    screen.getByTestId("composer-identity").focus();
    await user.keyboard("{ArrowLeft}");
    const ghostlyHint = screen.getByTestId("composer-identity-hint");
    expect(ghostlyHint.textContent).toContain("\u2068Bob!\u2069");
    expect(isBdi(ghostlyHint, "Alice!"), "hintSees name").toBe(true);
    expect(ghostlyHint.querySelector('bdi[dir="ltr"]')).not.toBeNull();
  });

  it("isolates the nickname in ContactFacePicker, chip aria-label in IdentityActivity, and own name/npub in NostrSection", async () => {
    const pubkyKey = "o".repeat(52);
    const profile: PublicProfileView = { found: true, name: "Carol!", handle: "@carol", hosts: ["nexus.pubky.app"], fetchedAt: now() - 60 };
    saveSession({
      id: "chat-bob",
      profile: "paired-chat/1",
      mySeedB64: "seed",
      peerPubKeyB64: PEER,
      encKeyB64: "enc",
      messages: [],
      createdAt: Date.now(),
      nick: "Bob!",
      label: "Bob!",
      nickSource: "profile",
    });
    setFaceChoice(PEER, { provider: "pubky", subject: pubkyKey });
    const rec = receivedView({
      id: "pubky-1",
      provider: "pubky",
      subject: pubkyKey,
      verified: { subject: pubkyKey, source: "File on the homeserver" },
      publicProfile: profile,
    });
    renderApp(<ContactFacePicker peerKey={PEER} received={[rec]} />, { language: "ar" });
    expect(isBdi(screen.getByTestId("contact-face-hint"), "Bob!"), "ContactFacePicker nickname").toBe(true);

    const graph: PublicGraphView = {
      compared: true,
      followsYou: false,
      youFollow: false,
      hosts: [],
      fetchedAt: now(),
      contacts: [{ linkId: "link-1", follows: true, followedBy: false }],
    };
    const actView = renderApp(
      <IdentityActivity provider="pubky" subject={pubkyKey} profile={profile} links={[linkView({ id: "link-1", peerPubKeyZ32: PEER })]} />,
      { language: "ar" },
    );
    actView.engine.on("loadPublicPosts", () => ({ posts: [], more: false, hosts: [], fetchedAt: now() }));
    actView.engine.on("loadPublicGraph", () => graph);
    const chips = await screen.findByTestId("contact-activity-chips");
    const chip = within(chips).getByTestId("contact-activity-contact");
    expect(chip.getAttribute("aria-label")).toContain("\u2068Bob!\u2069");

    const own: NostrOwnView = {
      subject: "a".repeat(64),
      npub: NPUB,
      loading: false,
      profile: {
        found: true,
        profile: { name: "alice!", handle: "alice", hasPicture: false, eventAt: now() - 30, eventId: "e1" },
        relays: ["wss://relay.damus.io"],
        fetchedAt: now() - 30,
        stale: false,
      },
    };
    renderApp(<NostrSection />, { language: "ar" });
    act(() => fakeEngine.update({ nostr: { own: [own], settings: { relays: ["wss://relay.damus.io"], autoLoadProfiles: false, publish: false } } }));
    expect(isBdi(screen.getByTestId("nostr-own"), "alice!"), "Nostr own name").toBe(true);
    expect(isBdi(screen.getByTestId("nostr-own"), `${NPUB.slice(0, 12)}…${NPUB.slice(-4)}`, "ltr"), "Nostr own short npub").toBe(true);
  });
});
