import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { engine, linkOfPeer } from "@ghostly/browser/platform/engine";
import type { LinkView, ReceivedIdentityView } from "@ghostly/browser/shared/types";
import type { NostrContactView } from "@ghostly/browser/nostr/types";
import { useDialogFocus } from "../../hooks/useDismiss";
import { dateTime, providerOf, receivedRefusal, useEngineValue } from "../../lib/identities";
import { useI18n, type Translate } from "../../contexts/I18nContext";
import { Deck } from "../deck/Deck";
import { CardFlip, FlipTurnButton } from "../deck/Flip";
import { useCardFlip } from "../deck/useCardFlip";
import { NostrContactCard } from "../nostr/NostrContactCard";
import { useCopyKey } from "../../hooks/useCopyKey";
import { hasIdentityActivity } from "./activityNetworks";
import { contactBadges } from "./contactBadges";
import { ContactFacePicker } from "./ContactFacePicker";
import { useContactFace } from "./contactFace";
import { chipLinks } from "./contactLinks";
import { PeerAvatar } from "../Avatar";
import { PeerPresenceLine } from "../PresenceMarks";
import { AvatarOpener } from "../AvatarViewer";
import { usePeerAvatar } from "../../hooks/useAvatars";
import { IdCardFace, IdCardMark } from "./IdCardFace";
import { IdentityActivity, type ChipLink } from "./IdentityActivity";
import { contactGhostlyCard, GHOSTLY, idCardTone, machineLine, receivedIdCard, type IdCardContent } from "./idCard";
import { ProviderMark } from "./ProviderMark";
import { PublicProfileDetails } from "./PublicProfileDetails";
import "./composer-identities.css";
import "./contact-panel.css";
import { deckArrows } from "../deck/arrows";
import { ownDirection } from "../../lib/ownDirection";
import { problemLine } from "../../lib/problemText";
import { fillNames } from "../../lib/fillNodes";
import { isolate } from "../../lib/ownStatus";
import { sourceWords } from "../../lib/providerWords";
import { focusLost } from "../../lib/focus";
import { FocusSafeButton } from "../ui/FocusSafeButton";

type Entry = { id: typeof GHOSTLY; ghostly: true; card: IdCardContent } | { id: string; ghostly?: false; r: ReceivedIdentityView; card: IdCardContent };
type Received = Extract<Entry, { r: ReceivedIdentityView }>;

/** What the panel shows of the contact's chat: their Ghostly card, their identities and their Nostr keys. */
type PanelLink = Pick<LinkView, "id" | "peerNick" | "peerAvatar" | "peerPubKeyZ32" | "peerVerified" | "createdAt" | "nostr"> & {
  identities?: Pick<NonNullable<LinkView["identities"]>, "received" | "error">;
};
const panelLink = (l: LinkView | undefined): PanelLink | undefined => l && {
  id: l.id, peerNick: l.peerNick, peerAvatar: l.peerAvatar, peerPubKeyZ32: l.peerPubKeyZ32, peerVerified: l.peerVerified, createdAt: l.createdAt, nostr: l.nostr,
  identities: l.identities && { received: l.identities.received, error: l.identities.error },
};

/**
 * A contact's identities, beside the chat (the chat's column is `chat-pane`, contact-panel.css): a side panel in a wide
 * column, over the chat in a narrow one, a sheet from the bottom on a phone. Only the contact's: a deck of their ID
 * cards (the Identities page's cards, on the same deck), first their Ghostly identity, the name and picture they sent
 * and their key in this chat, then what they shared; a click turns a card over to how it was proven, when this app
 * checked it, until when it holds, and Check again. Under the deck, the chosen card's public profile, the people the
 * reader knows that it follows, and its recent posts (IdentityActivity.tsx), when its network has them. The reader's
 * own identities are shared from the composer (+ → Identity). Keys: beside the chat it is a region of the page (Tab
 * goes on to the chat, F6 between them, Escape from inside closes it); over the chat, a dialog that keeps Tab inside.
 */
export function ContactIdentitiesPanel({ peerKey, name, card, onClose }: {
  peerKey: string; name: string;
  /** Opens on this card: a share of theirs tapped in the chat's timeline (one of mine opens the composer's picker instead). */
  card?: { side: "mine" | "theirs"; id: string };
  onClose: () => void;
}) {
  // What it shows of this contact's chat, and whose each chat is with the identities they shared (the names the
  // activity's chips show): not the whole state, nor the chat's whole view (their typing, presence, round trip time),
  // each of which drew the panel and every card again while it stayed open.
  const link = useEngineValue(state => panelLink(linkOfPeer(state?.links, peerKey)));
  const links = useEngineValue(state => chipLinks(state?.links));
  const { t, language } = useI18n();
  const ref = useRef<HTMLDivElement>(null), backdrop = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const beside = useBeside(backdrop);
  const besideNow = useRef(beside); besideNow.current = beside;
  useDialogFocus(ref, onClose, undefined, undefined, () => besideNow.current);
  // Over the chat now (an app opened beside it): a dialog, so it has the focus, as when it opens over the chat.
  useEffect(() => {
    if (!beside && ref.current && !ref.current.contains(document.activeElement)) ref.current.focus({ preventScroll: true });
  }, [beside]);
  const face = useContactFace(peerKey), sent = usePeerAvatar(peerKey);
  const photo = face?.photo ?? sent;
  // Not cut to the second: the proof clock ticks a millisecond past a proof's line, and the card must be past it too.
  const now = Date.now() / 1000;
  // Every identity with a mark, in the header's order (contactBadges.ts), then the ones no longer shared.
  const received = link?.identities?.received ?? [];
  const order = contactBadges(received, { now, t, language }).map(b => b.id);
  const rank = (r: ReceivedIdentityView) => { const i = order.indexOf(r.id); return i < 0 ? order.length : i; };
  const entries: Entry[] = [
    ...(link ? [{ id: GHOSTLY, ghostly: true, card: contactGhostlyCard(t, link, name) } as const] : []),
    ...[...received].sort((a, b) => rank(a) - rank(b)).map((r): Entry => ({ id: r.id, r, card: receivedIdCard(r, now, t, language) })),
  ];

  return (<>
    <div ref={backdrop} className="contact-panel-backdrop" aria-hidden="true" onClick={onClose} />
    {/* Beside the chat, a region of the page beside it (Tab goes on to the chat, F6 between them); over it, a dialog.
        A <div> with either role: `dialog` is not one an <aside> may take (ARIA in HTML), and checkers flagged it. */}
    <div ref={ref} tabIndex={-1} role={beside ? "complementary" : "dialog"} aria-modal={beside ? undefined : true} aria-labelledby={titleId} data-testid="chat-identities" className="contact-panel focus:outline-none">
      <div className="contact-panel-head">
        <div className="flex min-w-0 items-start gap-3">
          {/* Their picture as the chat shows it; with one, a click opens it large (AvatarViewer.tsx). */}
          <AvatarOpener src={photo} name={name} testId="chat-identities-avatar"
            className="relative flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-surface-hover text-lg [--ring:var(--theme-panel-header)]">
            <PeerAvatar peerPubKey={peerKey} label={name} photo={face?.photo} testId="chat-identities-picture" presence />
          </AvatarOpener>
          <div className="min-w-0">
            <h2 id={titleId} className="contact-panel-title">{fillNames(t("identities.contact.title"), { name })}</h2>
            {/* Whether they are online, in words (the dot is on their picture), and the status they set. */}
            <PeerPresenceLine peerKey={peerKey} testId="chat-identities-presence" className="mt-0.5 text-[13px]" />
            <p className="contact-panel-lead">{t("identities.contact.lead")}</p>
          </div>
        </div>
        <button type="button" aria-label={t("common.close")} data-testid="chat-identities-close" onClick={onClose} className="contact-panel-close">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
      </div>
      <div className="contact-panel-body">
        <ContactFacePicker peerKey={peerKey} received={received} />
        <section className="contact-panel-section" data-testid="chat-identities-received" aria-label={t("identities.contact.sharedBy", { name: isolate(name) })}>
          <h3 className="contact-panel-heading">{fillNames(t("identities.contact.sharedBy"), { name })}</h3>
          {link
            ? <TheirCards t={t} entries={entries} link={link} links={links} name={name} nostr={link.nostr ?? []} initial={card?.side === "theirs" ? card.id : undefined} />
            : <p className="contact-panel-note" data-testid="chat-identities-none">{fillNames(t("identities.ghostly.nothingElse"), { name })}</p>}
        </section>
        {link?.identities?.error && <p className="contact-panel-note" role="alert" dir={ownDirection(problemLine(link.identities.error, t))} data-testid="chat-identities-link-error">{problemLine(link.identities.error, t)}</p>}
        <p className="contact-panel-note" data-testid="chat-identities-share-yours">{t("identities.contact.shareYours")}</p>
      </div>
    </div>
  </>);
}

/**
 * Whether the panel sits beside the chat rather than over it: its backdrop is shown only over it (contact-panel.css,
 * by the chat's column width and the screen's, and whether an app sits beside the chat), so this follows the column as
 * it is resized, and the chat's column as an app beside it opens or closes (the page keeps its size then).
 */
function useBeside(backdrop: RefObject<HTMLElement | null>) {
  const [beside, setBeside] = useState(false);
  useLayoutEffect(() => {
    const element = backdrop.current, pane = element?.parentElement;
    if (!element || !pane) return;
    const check = () => setBeside(getComputedStyle(element).display === "none");
    check();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(check);
    observer.observe(pane);
    const column = pane.querySelector(":scope > .chat-column");
    if (column) observer.observe(column);
    return () => observer.disconnect();
  }, [backdrop]);
  return beside;
}

/** The contact's ID cards: a deck, then the chosen card turned over. */
function TheirCards({ t, entries, link, links, name, nostr, initial }: { t: Translate; entries: Entry[]; link: PanelLink; links: readonly ChipLink[]; name: string; nostr: NostrContactView[]; initial?: string }) {
  // The card shown first: the one tapped in the timeline, else their first shared identity, else their Ghostly card.
  const [chosen, setChosen] = useState<string | undefined>(initial ?? entries.find(e => !e.ghostly)?.id);
  const { side, flipped, turn, turnBack } = useCardFlip();
  // Until the turned card is still (deck/Flip.tsx), its back's buttons wait: a click on a card still swinging round
  // reaches nothing (#762, the payment sheet's #776), and Check again seemed to do nothing.
  const [atRest, setAtRest] = useState(false);
  const turning = !atRest;
  const root = useRef<HTMLDivElement>(null);
  const entry = entries.find(e => e.id === chosen) ?? entries[0];
  const tone = (e: Entry) => idCardTone({ provider: e.card.provider, subject: e.card.bound, attested: e.card.attested });
  // Turned over, the keys go to the back's way back; face up again, to the chosen card once the deck is back (after the
  // turn: until then the back is there, with the focus on its Cards), unless the person went elsewhere meanwhile.
  const turned = useRef(false);
  useEffect(() => {
    if (side === "back") { turned.current = true; if (flipped) root.current?.querySelector<HTMLElement>("[data-testid=chat-identity-cards]")?.focus({ preventScroll: true }); }
    else if (turned.current) { turned.current = false; if (focusLost()) root.current?.querySelector<HTMLElement>('[role=radio][tabindex="0"]')?.focus({ preventScroll: true }); }
  }, [side, flipped]);
  const showing = side === "back" ? entry : undefined;
  return (
    <div ref={root} className={`contact-cards ${tone(entry)}`} data-side={showing ? "back" : "cards"}>
      {showing ? <CardFlip className="contact-identity" flipped={flipped} onSettle={setAtRest} tone={tone(showing)}
        front={<IdCardFace card={showing.card} />}
        back={showing.ghostly
          ? <TheirGhostlyBack t={t} card={showing.card} link={link} name={name} turning={turning} onCards={turnBack} />
          : <TheirCardBack t={t} entry={showing} linkId={link.id} name={name} nostr={nostr.find(v => v.subject === showing.r.subject)} turning={turning} onCards={turnBack} />} />
      : <>
        <Deck<Entry> compact cards={entries} selected={entry.id} onSelect={setChosen} onChoose={id => { setChosen(id); turn(); }}
          kind="radios" label={t("identities.contact.deckLabel", { name: isolate(name) })} name="contact-identity-deck" arrows={deckArrows(t)} className="id-deck" size={{ max: 300, share: .78 }}
          testId={e => (e.ghostly ? "chat-identity-ghostly" : "chat-identity-received")}
          face={(e, { after }) => <IdCardFace card={e.card} after={after} />}
          mark={e => <IdCardMark provider={e.card.provider} subject={e.card.bound} />}
          tone={tone} />
        {entries.length === 1
          ? <p className="contact-panel-note" data-testid="chat-identities-none">{fillNames(t("identities.ghostly.nothingElse"), { name })}</p>
          : <p className="contact-panel-hint">{t("identities.contact.tapHint")}</p>}
        {!entry.ghostly && (entry.card.status === "verified" || entry.card.status === "expiring") && hasIdentityActivity(entry.r.provider) &&
          <IdentityActivity key={entry.id} provider={entry.r.provider} subject={entry.r.verified.subject} profile={entry.r.publicProfile} links={links} />}
      </>}
    </div>
  );
}

/**
 * The contact's Ghostly card turned over: the name and picture as they sent them (not a proof), their key in this
 * chat in full, to copy, whether it is verified (codes compared), and since when the chat exists.
 */
function TheirGhostlyBack({ t, card, link, name, turning, onCards }: { t: Translate; card: IdCardContent; link: PanelLink; name: string; turning: boolean; onCards: () => void }) {
  const { copied, failed, copy, status } = useCopyKey(card.subject);
  return (
    <div className="id-card-back contact-card-back" data-testid="chat-identity-back" data-provider={GHOSTLY} data-status={card.status}>
      <div className="id-card-back-band">
        <span className="id-card-back-title">{t("identities.ghostly.theirs")}</span>
        <FlipTurnButton testId="chat-identity-cards" label={t("identities.contact.backToCards", { name })} onClick={onCards} />
      </div>
      <div className="id-card-back-body">
        <div className="id-card-back-sees">
          {card.photo ? <img src={card.photo} alt="" className="h-10 w-10 shrink-0 rounded-xl object-cover" /> : <ProviderMark provider={GHOSTLY} />}
          <span className="id-card-back-who">
            <span className="id-card-back-name">{card.label}{card.name && <> · <bdi>{card.name}</bdi></>}</span>
            <span className="id-card-back-subject" title={card.subject} data-testid="chat-identity-received-subject"><bdi dir="ltr">{card.short}</bdi></span>
            <span className="id-card-back-meta">{card.category}</span>
          </span>
        </div>
        <code dir="ltr" className="block text-left break-all select-all rounded-lg bg-black/30 p-2 text-[11px] leading-4 text-white/85" data-testid="chat-identity-key">{card.subject}</code>
        <dl className="contact-card-facts">
          <dt>{t("identities.contact.name")}</dt>
          <dd>{t("identities.ghostly.nameAsSaid")}</dd>
          <dt>{t("identities.contact.key")}</dt>
          <dd data-testid="chat-identity-received-status" data-status={link.peerVerified ? "verified" : "unverified"}>{card.statusLabel}. {link.peerVerified ? t("identities.ghostly.verifiedExplain") : t("identities.ghostly.notVerifiedExplain")}</dd>
          {card.issued && <><dt>{t("identities.contact.since")}</dt><dd>{card.validity}</dd></>}
        </dl>
        <div className="flex flex-wrap gap-2">
          {status}
          <FocusSafeButton type="button" className="contact-card-action" data-testid="chat-identity-copy-key" disabled={turning} onClick={copy}>{copied ? t("identities.ghostly.copied") : t("identities.ghostly.copyKey")}</FocusSafeButton>
        </div>
        {failed && <p role="alert" className="id-card-back-note" data-testid="chat-identity-copy-error">{t("identities.add.copyError")}</p>}
      </div>
      <span className="id-card-mrz id-card-back-mrz" aria-hidden="true">{card.mrz ?? machineLine(card.label, card.subject)}</span>
    </div>
  );
}

/**
 * A contact's card turned over: what it proves and how (their own key, or a provider that says so), when this app
 * checked it and until when it holds, Check again, and a public profile when the provider has one. A Nostr card's
 * back holds what the key published, loaded on request.
 */
function TheirCardBack({ t, entry, linkId, name, nostr, turning, onCards }: { t: Translate; entry: Received; linkId: string; name: string; nostr?: NostrContactView; turning: boolean; onCards: () => void }) {
  const { r, card } = entry;
  const provider = providerOf(r.provider);
  const [busy, setBusy] = useState(""), [error, setError] = useState("");
  /** Check again answered (not thrown), with the record as it was at the press: the reply comes before the new state
   *  (50 ms or more), so the check counts as done once the record differs, or a second after the reply (a check in the
   *  same second as the last, with the same result, leaves the record as it was). */
  const [rechecked, setRechecked] = useState<{ checkedAt: number; status: string; error?: string; settled?: boolean } | null>(null);
  const act = (key: string, work: () => Promise<unknown>) => { setBusy(key); setError(""); setRechecked(null); void work().catch(e => setError(problemLine(e, t))).finally(() => setBusy("")); };
  const recheckIn = !!rechecked && (!!rechecked.settled || r.checkedAt !== rechecked.checkedAt || r.status !== rechecked.status || r.error !== rechecked.error);
  useEffect(() => {
    if (!rechecked || rechecked.settled) return;
    const timer = setTimeout(() => setRechecked(x => x && { ...x, settled: true }), 1000);
    return () => clearTimeout(timer);
  }, [rechecked]);
  const ok = card.status === "verified" || card.status === "expiring";
  const canCheck = r.status !== "withdrawn" && r.status !== "revoked" && r.status !== "previous-key";
  const status = r.status === "unconfirmed" ? (r.error ? fillNames(t("identities.contact.unconfirmedWhy", { status: card.statusLabel }), { error: receivedRefusal(r.error, t) }) : t("identities.contact.unconfirmed", { status: card.statusLabel }))
    : r.status === "revoked" ? t("identities.contact.revoked", { status: card.statusLabel }) : card.statusLabel;
  return (
    <div className="id-card-back contact-card-back" data-testid="chat-identity-back" data-provider={r.provider} data-status={card.status}>
      <div className="id-card-back-band">
        <span className="id-card-back-title">{t("identities.contact.howChecked")}</span>
        <FlipTurnButton testId="chat-identity-cards" label={t("identities.contact.backToCards", { name })} onClick={onCards} />
      </div>
      <div className="id-card-back-body">
        <div className="id-card-back-sees">
          <ProviderMark provider={r.provider} subject={card.bound} />
          <span className="id-card-back-who">
            <span className="id-card-back-name">{card.label}{card.name && <> · <bdi>{card.name}</bdi></>}</span>
            {/* A domain whole, wrapped: its end names who owns it, and the face shows only that end. */}
            {r.provider === "domain"
              ? <span className="id-card-back-subject id-card-back-subject-whole" data-testid="chat-identity-received-subject"><bdi dir="ltr">{card.subject}</bdi></span>
              : <span className="id-card-back-subject" title={card.subject} data-testid="chat-identity-received-subject"><bdi dir="ltr">{card.short}</bdi></span>}
            <span className="id-card-back-meta">{card.category}</span>
            {/* A name the evidence or a lookup carried, and who wrote it: a holder's own words are not a proof. */}
            {card.name && <span className="id-card-back-meta id-card-back-meta-whole" data-testid="chat-identity-received-name-source">{fillNames(t("identities.contact.nameFrom"), { source: card.profile?.found && card.profile.name ? t("identities.contact.theirProfile") : sourceWords(r.provider, r.display?.source ?? r.verified.display?.source ?? "", t) })}</span>}
          </span>
        </div>
        {card.lookup && <PublicProfileDetails provider={r.provider} profile={card.profile} testId="chat-identity-public-profile" />}
        <dl className="contact-card-facts">
          <dt>{t("identities.contact.proves")}</dt>
          <dd>{card.attested ? (r.verified.attester ? fillNames(t("identities.contact.attested"), { attester: r.verified.attester }) : t("identities.contact.attestedByProvider")) : t("identities.contact.holderOnly")}</dd>
          <dt>{t("identities.contact.how")}</dt>
          <dd><bdi>{sourceWords(r.provider, r.verified.source, t)}</bdi></dd>
          <dt>{t("identities.contact.checked")}</dt>
          <dd data-testid="chat-identity-checked">{r.checkedAt !== r.verifiedAt ? t("identities.contact.checkedAgain", { time: dateTime(r.verifiedAt, t.language), last: dateTime(r.checkedAt, t.language) }) : t("identities.contact.checkedOnce", { time: dateTime(r.verifiedAt, t.language) })}</dd>
          <dt>{t("identities.contact.validity")}</dt>
          <dd>{card.validity}</dd>
          <dt>{t("identities.contact.status")}</dt>
          <dd data-testid="chat-identity-received-status" data-status={card.status}>{status}</dd>
        </dl>
        {/* Check again said out loud (it runs over the network, seconds): Checking…, then what it found, confirmed or
            not; a thrown error is the alert's below. Always there, so its first words are heard, also when the check
            finds a revocation (Check again is gone then). */}
        <p role="status" data-testid="chat-identity-recheck-live" className="sr-only">
          {busy === "recheck" || (rechecked && !recheckIn) ? t("identities.contact.checking") : recheckIn ? (ok ? t("identities.contact.rechecked", { status: card.statusLabel }) : status) : ""}
        </p>
        <div className="flex flex-wrap gap-2">
          {canCheck && <FocusSafeButton type="button" className="contact-card-action" data-testid="chat-identity-recheck" disabled={turning} aria-disabled={!!busy || undefined}
            onClick={() => { if (!busy) act("recheck", () => engine.call("recheckIdentityProof", { linkId, id: r.id }).then(() => setRechecked({ checkedAt: r.checkedAt, status: r.status, error: r.error }))); }}>{busy === "recheck" ? t("identities.contact.checking") : t("identities.contact.recheck")}</FocusSafeButton>}
          {provider?.lookupDisplay && ok && <FocusSafeButton type="button" className="contact-card-action" data-testid="chat-identity-lookup" disabled={turning} aria-disabled={!!busy || undefined}
            onClick={() => { if (!busy) act("lookup", () => engine.call("lookupIdentityDisplay", { linkId, id: r.id })); }}>{busy === "lookup" ? t("identities.contact.lookingUp") : r.provider === "openpgp" ? t("identities.contact.lookupOpenpgp") : provider.lookupLabel ?? t("identities.contact.showProfile")}</FocusSafeButton>}
        </div>
        {/* What Check again does, only where there is one: a withdrawn or revoked card is not checked again. */}
        {canCheck && <p className="id-card-back-note">{provider?.recheck ? t("identities.contact.recheckNoteRepeat") : t("identities.contact.recheckNote")}{provider?.lookupDisplay && ok ? ` ${t("identities.contact.lookupNote")}` : ""}</p>}
        {error && <p role="alert" dir={ownDirection(error)} className="m-0 text-xs id-card-back-bad" data-testid="chat-identities-error">{error}</p>}
        {r.provider === "nostr" && ok && nostr && <div className="contact-card-nostr"><NostrContactCard linkId={linkId} view={nostr} name={name} compact turning={turning} /></div>}
      </div>
      <span className="id-card-mrz id-card-back-mrz" aria-hidden="true">{machineLine(card.label, card.subject)}</span>
    </div>
  );
}
