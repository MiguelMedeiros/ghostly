import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { identityRefusal } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import type { IdentityProofView, LinkView } from "@ghostly/browser/shared/types";
import { useOutsideDismiss } from "../../hooks/useDismiss";
import { useCopyKey } from "../../hooks/useCopyKey";
import { addableProviders, daysLeft, date, expiringSoon, providerLabel, sharedStatus, useEngineValue, useNewProof } from "../../lib/identities";
import { useI18n, type Translate } from "../../contexts/I18nContext";
import { fillNames, fillNodes } from "../../lib/fillNodes";
import { isolate } from "../../lib/ownStatus";
import { ComposerSheet, ComposerSheetHead, ForwardArrow } from "../ComposerSheet";
import { Deck } from "../deck/Deck";
import { CardFlip, FlipTurnButton } from "../deck/Flip";
import { useCardFlip } from "../deck/useCardFlip";
import { lazyPart } from "../LazyPart";
const AddIdentityDialog = lazyPart(
  () => import("./AddIdentityDialog").then((m) => m.AddIdentityDialog),
  { dialog: true, closeOf: (p) => p.onClose },
);
import { AddIdCardFace, IdCardFace, IdCardMark } from "./IdCardFace";
import { GHOSTLY, ghostlyCard, idCard, idCardTone, machineLine, type IdCardContent } from "./idCard";
import { ProviderMark } from "./ProviderMark";
import { useOwnProofClock } from "./proofClock";
import { PublicProfileDetails } from "./PublicProfileDetails";
import "./composer-identities.css";
import { useAppNavigation } from "../../hooks/useAppNavigation";
import { deckArrows } from "../deck/arrows";
import { ownDirection } from "../../lib/ownDirection";
import { problemLine } from "../../lib/problemText";

export { useSharedIdentityCount } from "./sharedIdentityCount";

type Shared = NonNullable<LinkView["identities"]>["shared"][number];
/** Shared in this chat, or about to be: what the card shows as shared. */
const isOn = (s?: Shared) => !!s && s.status !== "withdrawn" && s.status !== "withdrawal-pending";

/** The last card: a blank one that adds an identity. */
const ADD = "add";
type Entry =
  | { id: string; add?: false; ghostly?: false; proof: IdentityProofView; card: IdCardContent; on: boolean }
  | { id: typeof GHOSTLY; add?: false; ghostly: true; card: IdCardContent; on: true }
  | { id: typeof ADD; add: true; ghostly?: false };
type Proof = Extract<Entry, { proof: IdentityProofView }>;
type Ghostly = Extract<Entry, { ghostly: true }>;
/** How long the back says it is done before the card turns face up again, wearing (or no longer) the seal. */
export const DONE_MS = 1200;

/**
 * What the contact sees, as a sentence: "Alice sees your OpenPGP key …9F04 4120, your own key, valid until …". One
 * sentence per case, so each language orders it its own way; the category and validity are the card's own words.
 */
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
function seesLine(card: IdCardContent, contact: string, on: boolean, t: Translate): ReactNode {
  const params = { contact: isolate(contact), label: card.label, category: lower(card.category), validity: lower(card.validity) };
  const text = card.attested
    ? (on ? t("identities.picker.seesAccount", params) : t("identities.picker.willSeeAccount", params))
    : card.provider === "domain"
      ? (on ? t("identities.picker.seesDomain", params) : t("identities.picker.willSeeDomain", params))
      : (on ? t("identities.picker.sees", params) : t("identities.picker.willSee", params));
  return fillNodes(text, {
    short: <bdi dir="ltr">{card.short}</bdi>,
  });
}

/**
 * Which of this profile's identities this chat's contact sees, step for step as the payment picker pays: the
 * identities are ID cards in a stack (the Identities page's cards, on the same deck), a check seal on those shared
 * here, and under it one line saying what the chosen one shows the contact and one button in its colour, "Use …".
 * That turns the card over (deck/Flip.tsx, the payment card's turn): its back is what the contact sees and where it
 * stands in this chat, with Share or Stop sharing, through the same engine calls as the chat's Identities dialog.
 * Once done the back says so, then the card turns face up again. The last card adds an identity without leaving the
 * chat; removing or renewing one happens on the Identities page.
 */
export function ComposerIdentityPicker({ peerKey, contact, initial, onClose, onShared, anchorRef }: {
  peerKey: string; contact: string; onClose: () => void;
  /** Opens on this identity of mine (a share of mine tapped in the chat's timeline). */
  initial?: string;
  /** An identity was shared: the sheet's work is done (the chat's timeline shows the share). Closes it by default. */
  onShared?: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
}) {
  const nav = useAppNavigation();
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  // While an identity is being added, its dialog is the one on top: a click in it does not close the picker.
  useOutsideDismiss(ref, !adding, onClose, anchorRef);
  // Closing gives the focus back to the button that opened it.
  useEffect(() => {
    const anchor = anchorRef?.current;
    return () => { if (anchor?.isConnected) anchor.focus({ preventScroll: true }); };
  }, [anchorRef]);
  return <IdentityPicker peerKey={peerKey} contact={contact} initial={initial} onManage={() => { onClose(); nav.open("/identities"); }} onAdding={setAdding} onShared={onShared ?? onClose} head focusOnOpen
    frame={({ side, tone }, children) => (
      <ComposerSheet ref={ref} tabIndex={-1} role="dialog" aria-label={t("identities.mine.deckLabel")} data-testid="composer-identities" data-side={side}
        className={`composer-identities ${tone} focus:outline-none`}>{children}</ComposerSheet>
    )} />;
}

/** What the picker reads of the engine's state: the profile's proofs and Ghostly card, and this chat's link. */
function pickerView(state: NonNullable<typeof engine.state>, peerKey: string) {
  const link = state.links.find(l => l.peerPubKeyZ32 === peerKey);
  return {
    identityProofs: state.identityProofs ?? [],
    me: { nick: state.settings.nick, avatar: state.settings.avatar, shareProfile: state.settings.shareProfile !== false },
    link: link && {
      id: link.id, myPubKeyZ32: link.myPubKeyZ32, identities: link.identities,
      connected: link.dataLink === "open" && link.pairing?.status === "ready",
    },
  };
}

/**
 * The identity picker itself: in the composer's sheet (ComposerIdentityPicker). `frame` wraps it, wearing the chosen
 * card's colour; `head` shows the sheet's title over the cards. With
 * `focusOnOpen` the keys start on the chosen card as it opens (the sheet); the panel keeps its own focus.
 *
 * The first card is the profile's Ghostly identity, what the contact sees in any case: its name and picture, and
 * this chat's key. Its back shows the key in full, to copy, and "Share only this" takes every other identity back
 * from this contact, which is the picker's default state.
 */
export function IdentityPicker({ peerKey, contact, initial, onManage, onAdding, onShared, frame, head = false, focusOnOpen = false }: {
  peerKey: string; contact: string; initial?: string; onManage: () => void; onAdding?: (adding: boolean) => void;
  /** Called once an identity was shared: the composer's sheet closes, the chat's timeline shows the share. */
  onShared?: () => void;
  frame: (place: { side: "cards" | "back"; tone: string }, children: ReactNode) => ReactNode; head?: boolean; focusOnOpen?: boolean;
}) {
  // Only what the picker shows of the engine's state: it stays open over the chat while a file moves (up to 20 states
  // a second), and drew itself again on each.
  const state = useEngineValue(s => s && pickerView(s, peerKey));
  // Drawn again when a proof expires or enters its last days: an expired one leads to Manage (proofClock.ts).
  useOwnProofClock();
  const { t } = useI18n();
  // The contact's name in a line of text (a label, a button, a hint): isolated, so in Arabic "Bob!" is not drawn "!Bob".
  const named = isolate(contact);
  const link = state?.link;
  const ids = link?.identities;
  const mine = state?.identityProofs ?? [];
  const [chosen, setChosen] = useState<string | undefined>(initial);
  const [adding, setAddingState] = useState(false);
  const setAdding = (on: boolean) => { setAddingState(on); onAdding?.(on); };
  const [busy, setBusy] = useState(""), [error, setError] = useState("");
  /** The call in flight stops a share (else it shares). */
  const [stopping, setStopping] = useState(false);
  /** What the back last did, said on it until the card turns face up again. */
  const [done, setDone] = useState<"shared" | "stopped" | "only" | null>(null);
  const { side, flipped, turn, turnBack } = useCardFlip();
  /**
   * The turned card is still (deck/Flip.tsx): until then its back's buttons wait, faded out, so that a click cannot
   * land on a card still swinging round and reach nothing (as a payment card's Request could, #762).
   */
  const [atRest, setAtRest] = useState(false);
  const turning = !atRest;
  const ref = useRef<HTMLDivElement>(null), actionRef = useRef<HTMLButtonElement>(null), doneRef = useRef<HTMLParagraphElement>(null);
  useNewProof(state, setChosen);
  // On the cards, the keys start on the chosen one (as the sheet opens, after adding one, back from its back): the
  // dialog replaces the sheet while it is open, since a phone's sheet sits above any dialog. Once a card has turned and
  // is still, on its action (not before: a face-down back, and a button waiting for the turn, take no focus).
  const opened = useRef(false);
  useEffect(() => {
    if (adding) return;
    const first = !opened.current; opened.current = true;
    if (side === "cards") { if (!first || focusOnOpen) ref.current?.querySelector<HTMLElement>('[role=radio][tabindex="0"]')?.focus({ preventScroll: true }); }
    else if (atRest) actionRef.current?.focus({ preventScroll: true });
  }, [adding, side, atRest, focusOnOpen]);
  useEffect(() => {
    if (!done) return;
    // The action that had the keys is gone: they wait on the line saying it is done, in the sheet, until the card turns.
    doneRef.current?.focus({ preventScroll: true });
    const timer = setTimeout(turnBack, DONE_MS);
    return () => clearTimeout(timer);
  }, [done, turnBack]);
  useEffect(() => { if (side === "cards") setDone(null); }, [side]);
  // Not cut to the second: the proof clock ticks a millisecond past a proof's line, and the card must be past it too.
  const now = Date.now() / 1000;
  const connected = !!link?.connected;
  const unsupported = connected && !ids?.support;
  const providers = addableProviders().map(p => p.id);
  const canAdd = providers.length > 0;
  const manage = onManage;
  /** `on`: stop sharing it here. Else share it, or share it again after the contact's app could not verify it. */
  const toggle = (p: IdentityProofView, on: boolean) => {
    if (!link || busy) return;
    setBusy(p.id); setStopping(on); setError("");
    void engine.call(on ? "withdrawIdentityProof" : "shareIdentityProof", { linkId: link.id, id: p.id })
      .then(() => { if (!on && onShared) onShared(); else setDone(on ? "stopped" : "shared"); }, e => setError(problemLine(e, t))).finally(() => setBusy(""));
  };

  const ghostly: Ghostly | undefined = state && link ? {
    id: GHOSTLY, ghostly: true, on: true,
    card: ghostlyCard(t, state.me, { chat: { key: link.myPubKeyZ32, contact: named } }),
  } : undefined;
  const proofs = mine.map((proof): Proof => {
    const shared = ids?.shared.find(s => s.id === proof.id);
    const on = isOn(shared);
    const card = idCard(proof, { now, refusedBy: on && shared?.status === "rejected" ? [contact] : [], t });
    return { id: proof.id, proof, on, card: { ...card, shared: on ? t("identities.ghostly.sharedWith", { contact: named }) : t("identities.picker.notSharedWith", { contact: named }) } };
  });
  /** The other identities the contact sees now: what "Share only this" on the Ghostly card takes back. */
  const others = proofs.filter(p => p.on);
  const entries: Entry[] = [
    ...(ghostly ? [ghostly] : []),
    ...proofs,
    ...(canAdd || mine.length === 0 ? [{ id: ADD, add: true } as const] : []),
  ];
  const entry = entries.find(e => e.id === chosen) ?? entries[0];
  const tone = (e: Entry) => (e.add ? "id-card-add" : idCardTone({ provider: e.card.provider, subject: e.card.bound, attested: e.card.attested }));
  const expired = (e: Entry) => !e.add && !e.ghostly && !e.on && e.proof.expiresAt <= now;
  /** Why this identity cannot be shared here now. Stopping is always possible; the Ghostly identity is always seen. */
  const why = (e: Entry) => {
    if (e.add || e.ghostly || e.on) return undefined;
    if (expired(e)) return t("identities.card.expiredOn", { date: date(e.proof.expiresAt, t.language) });
    if (ids?.contactProviders && !ids.contactProviders.includes(e.proof.provider)) return t("identities.picker.cannotVerify", { contact: named, provider: providerLabel(e.proof.provider, t) });
    if (unsupported) return t("identities.picker.cannotReceive", { contact: named });
    if (!ids) return t("identities.picker.connectFirst");
    return undefined;
  };
  const select = (id: string) => { setChosen(id); setError(""); };
  const use = (id: string) => {
    if (id === ADD) { setAdding(true); return; }
    setChosen(id); setError(""); setDone(null); turn();
  };
  const backToCards = () => { setError(""); turnBack(); };
  /** The Ghostly card's action: every other identity shared here is taken back, so the contact sees only it. */
  const shareOnlyGhostly = () => {
    if (!link || busy || others.length === 0) return;
    setBusy(GHOSTLY); setError("");
    void Promise.all(others.map(p => engine.call("withdrawIdentityProof", { linkId: link.id, id: p.id })))
      .then(() => setDone("only"), e => setError(problemLine(e, t))).finally(() => setBusy(""));
  };
  // The card turned over, while it is still there (an identity removed elsewhere meanwhile gives the cards back).
  const showing = side === "back" && !entry.add ? entry : undefined;

  if (adding) return createPortal(<AddIdentityDialog onClose={() => setAdding(false)} />, document.body);
  const blocked = why(entry);
  return (
    frame({ side: showing ? "back" : "cards", tone: tone(entry) }, <div ref={ref} className="identity-picker">
      {showing ? <CardFlip className="composer-identity" flipped={flipped} onSettle={setAtRest} tone={tone(showing)}
        front={<IdCardFace card={showing.card} shared={showing.on} />}
        back={showing.ghostly
          ? <GhostlyBack t={t} card={showing.card} contact={contact} others={others.length} busy={busy} turning={turning} done={done} error={error} actionRef={actionRef} doneRef={doneRef} onShareOnly={shareOnlyGhostly} onCards={backToCards} />
          : <IdentityBack t={t} entry={showing} contact={contact} now={now} busy={busy} turning={turning} stopping={stopping} done={done} error={error} actionRef={actionRef} doneRef={doneRef}
            status={ids?.shared.find(s => s.id === showing.id)} onShare={() => toggle(showing.proof, false)} onStop={() => toggle(showing.proof, true)} onCards={backToCards} />} />
      : <>
        {head && <ComposerSheetHead title={t("identities.mine.deckLabel")} who={t("identities.picker.shownTo", { contact: named })} />}
        <Deck<Entry> compact cards={entries} selected={entry.id} onSelect={select} onChoose={use}
          kind="radios" label={t("identities.mine.deckLabel")} name="composer-identity-deck" arrows={deckArrows(t)} className="id-deck" size={{ max: 250, share: .62 }}
          testId={e => (e.add ? "composer-identity-add" : e.ghostly ? "composer-identity-ghostly" : "composer-identity")} blocked={why}
          face={(e, { after }) => (e.add ? <AddIdCardFace first={mine.length === 0} providers={providers} /> : <IdCardFace card={e.card} after={after} shared={e.on} />)}
          mark={e => <IdCardMark provider={e.add ? undefined : e.card.provider} subject={e.add ? undefined : e.card.bound} />}
          tone={tone} />
        {entry.add ? <>
          <p className="composer-sheet-hint" data-testid={mine.length === 0 ? "composer-identities-empty" : undefined}>
            {mine.length === 0 ? `${t("identities.ghostly.noOthers")} ` : ""}{canAdd ? t("identities.ghostly.addHint") : t("identities.mine.cannotAdd")}
          </p>
          {canAdd && <button type="button" data-testid="composer-identities-add" className="composer-sheet-action" onClick={() => setAdding(true)}>{mine.length === 0 ? t("identities.ghostly.addOne") : t("identities.ghostly.addAnother")}<ForwardArrow /></button>}
        </> : <>
          <p className="composer-sheet-hint" data-testid="composer-identity-hint" data-blocked={blocked ? true : undefined}>
            {blocked ?? (entry.ghostly
              ? fillNodes(t("identities.ghostly.hintSees", { contact: named }), {
                name: <bdi>{entry.card.name ?? ""}</bdi>,
                key: <bdi dir="ltr">{entry.card.short}</bdi>,
              })
              : seesLine(entry.card, contact, entry.on, t))}
          </p>
          {expired(entry)
            ? <button type="button" data-testid="composer-identity-use" data-action="manage" className="composer-sheet-action" onClick={manage}>{t("identities.picker.manage")}<ForwardArrow /></button>
            : <button type="button" data-testid="composer-identity-use" className="composer-sheet-action" disabled={!!blocked} onClick={() => use(entry.id)}>
              {entry.card.attested ? t("identities.picker.useAccount") : t("identities.picker.use", { label: entry.card.label })}<ForwardArrow />
            </button>}
        </>}
        {ids?.error && <p role="alert" dir={ownDirection(problemLine(ids.error, t))} className="px-1 m-0 text-xs text-danger" data-testid="composer-identities-error">{problemLine(ids.error, t)}</p>}
        {mine.length > 0 && <button type="button" data-testid="composer-identities-manage" onClick={manage} className="composer-identities-manage">{t("identities.picker.manageAll")}</button>}
      </>}
    </div>)
  );
}

/**
 * What the back last did, said out loud: always there (empty and out of sight until then), so its first words are
 * heard; a live region inserted along with its text is often skipped. Once done it stands in the actions' place, and
 * holds the keys until the card turns face up.
 */
function DoneLine({ doneRef, text }: { doneRef: RefObject<HTMLParagraphElement | null>; text: string }) {
  return (
    <p ref={doneRef} role="status" tabIndex={text ? -1 : undefined} className={text ? "id-card-back-done focus:outline-none" : "sr-only"} data-testid="composer-identity-done">
      {text && <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
      {text}
    </p>
  );
}

/**
 * The Ghostly card turned over: what the contact sees in any case (the name and picture, this chat's key in full,
 * to copy), whether they also see other identities, and "Share only this", which takes those back.
 */
function GhostlyBack({ t, card, contact, others, busy, turning, done, error, actionRef, doneRef, onShareOnly, onCards }: {
  t: Translate; card: IdCardContent; contact: string; others: number; busy: string;
  /** The card is still turning: its buttons wait, out of sight. */
  turning: boolean; done: "shared" | "stopped" | "only" | null; error: string;
  actionRef: RefObject<HTMLButtonElement | null>; doneRef: RefObject<HTMLParagraphElement | null>; onShareOnly: () => void; onCards: () => void;
}) {
  const { copied, failed, copy, status: copyStatus } = useCopyKey(card.subject);
  const working = busy === GHOSTLY;
  const named = isolate(contact);
  const state = others === 0 ? t("identities.ghostly.onlyThis", { contact: named }) : others === 1 ? t("identities.ghostly.alsoSeesOne", { contact: named }) : t("identities.ghostly.alsoSees", { contact: named, count: others });
  return (
    <div className="id-card-back" data-testid="composer-identity-back" data-ghostly="true">
      <div className="id-card-back-band">
        {!done && <FlipTurnButton testId="composer-identity-change-card" label={t("identities.picker.chooseAnother")} onClick={onCards} />}
        <span className="id-card-back-title">{fillNames(t("identities.picker.whatSees"), { contact })}</span>
      </div>
      <div className="id-card-back-body">
        <div className="id-card-back-sees" data-testid="composer-identity-sees">
          {card.photo ? <img src={card.photo} alt="" className="h-10 w-10 shrink-0 rounded-xl object-cover" /> : <ProviderMark provider={GHOSTLY} />}
          <span className="id-card-back-who">
            <span className="id-card-back-name">{card.label}{card.name && <> · <bdi>{card.name}</bdi></>}</span>
            <span className="id-card-back-subject" title={card.subject}><bdi dir="ltr">{card.short}</bdi></span>
            <span className="id-card-back-meta">{card.category} · {card.validity}</span>
          </span>
        </div>
        <code dir="ltr" className="block text-left break-all select-all rounded-lg bg-black/30 p-2 text-[11px] leading-4 text-white/85" data-testid="composer-identity-key">{card.subject}</code>
        {copyStatus}
        {/* Once done, the line saying so stands for it: the engine's state catches up a moment later. */}
        {!done && <p className="id-card-back-state"><span data-testid="composer-identity-status">{state}</span></p>}
        <DoneLine doneRef={doneRef} text={done ? t("identities.ghostly.doneOnly") : ""} />
        {!done && <div className="id-card-back-actions id-card-back-actions-row" data-turning={turning || undefined}>
          {/* While a call runs the button stays focusable (a disabled button would drop the keyboard's focus). */}
          {others > 0 && <button ref={actionRef} type="button" data-testid="composer-identity-share" className="composer-sheet-action flex-1" disabled={turning}
            aria-disabled={!!busy || undefined} aria-busy={working || undefined} onClick={onShareOnly}>
            {working ? t("identities.ghostly.stopping") : <>{t("identities.ghostly.shareOnly")}<ForwardArrow /></>}
          </button>}
          <button ref={others > 0 ? undefined : actionRef} type="button" data-testid="composer-identity-copy-key" data-variant="secondary" className="composer-sheet-action flex-1" disabled={turning} onClick={copy}>
            {copied ? t("identities.ghostly.copied") : t("identities.ghostly.copyKey")}
          </button>
        </div>}
        {failed && <p role="alert" className="id-card-back-note" data-testid="composer-identity-copy-error">{t("identities.add.copyError")}</p>}
        {error && <p role="alert" dir={ownDirection(error)} className="m-0 text-xs id-card-back-bad" data-testid="composer-identities-error">{error}</p>}
      </div>
      <span className="id-card-mrz id-card-back-mrz" aria-hidden="true">{card.mrz ?? machineLine(card.label, card.subject)}</span>
    </div>
  );
}

/**
 * The chosen identity's card, turned over: what the contact sees (its mark, the identity, who stands behind it and
 * until when), where it stands in this chat, and Share or Stop sharing. Once done, a line saying so in its place.
 */
function IdentityBack({ t, entry, contact, now, busy, turning, stopping, done, error, status, actionRef, doneRef, onShare, onStop, onCards }: {
  t: Translate; entry: Proof; contact: string; now: number; busy: string;
  /** The card is still turning: its buttons wait, out of sight. */
  turning: boolean; stopping: boolean; done: "shared" | "stopped" | "only" | null; error: string; status?: Shared;
  actionRef: RefObject<HTMLButtonElement | null>; doneRef: RefObject<HTMLParagraphElement | null>; onShare: () => void; onStop: () => void; onCards: () => void;
}) {
  const { proof: p, card, on } = entry;
  const named = isolate(contact);
  // The contact's app could not verify it: the way on is to share it again (a new check), not to stop first.
  const retry = on && status?.status === "rejected";
  /** The main action stops the share. */
  const stops = on && !retry;
  // Why the contact's app refused it, only in words this app writes itself (identityRefusal).
  const why = status?.status === "rejected" ? identityRefusal(status.error) : undefined;
  const state = status && status.status !== "withdrawn"
    ? (why ? t("identities.picker.rejectedWhy", { status: sharedStatus(status.status, t), error: problemLine(why, t) }) : sharedStatus(status.status, t))
    : t("identities.shared.notShared");
  const days = daysLeft(p.expiresAt, now);
  const warn = p.expiresAt > now && expiringSoon(p, now) ? (days === 1 ? t("identities.card.expiresInOne") : t("identities.card.expiresIn", { count: days })) : "";
  const tone = status?.status === "rejected" ? "id-card-back-bad" : status?.status === "accepted" && on ? "id-card-back-ok" : undefined;
  const working = busy === p.id;
  return (
    <div className="id-card-back" data-testid="composer-identity-back">
      <div className="id-card-back-band">
        {!done && <FlipTurnButton testId="composer-identity-change-card" label={t("identities.picker.chooseAnother")} onClick={onCards} />}
        <span className="id-card-back-title">{fillNames(t("identities.picker.whatSees"), { contact })}</span>
      </div>
      <div className="id-card-back-body">
        <div className="id-card-back-sees" data-testid="composer-identity-sees">
          <ProviderMark provider={p.provider} subject={card.bound} />
          <span className="id-card-back-who">
            <span className="id-card-back-name">{card.label}{card.name && <> · <bdi>{card.name}</bdi></>}</span>
            <span className="id-card-back-subject" title={card.subject}><bdi dir="ltr">{card.short}</bdi></span>
            <span className="id-card-back-meta">{card.category} · {card.validity}</span>
          </span>
        </div>
        {card.lookup && <PublicProfileDetails provider={p.provider} profile={card.profile} compact testId="composer-identity-public-profile" />}
        {/* Once done, the line saying so stands for it: the engine's state catches up a moment later. */}
        {!done && <p className="id-card-back-state">
          <span data-testid="composer-identity-status" className={tone}>{state}</span>
          {warn && <span data-testid="composer-identity-expiring" className="id-card-back-warn"> · {warn}</span>}
        </p>}
        <DoneLine doneRef={doneRef} text={!done ? "" : done === "shared" ? t("identities.ghostly.sharedWith", { contact: named }) : t("identities.picker.noLongerSees", { contact: named })} />
        {!done && <div className="id-card-back-actions" data-turning={turning || undefined}>
          {/* While a call runs the button stays focusable (a disabled button would drop the keyboard's focus). */}
          <button ref={actionRef} type="button" data-testid="composer-identity-share" data-variant={stops ? "secondary" : undefined} className="composer-sheet-action" disabled={turning}
            aria-disabled={!!busy || undefined} aria-busy={(working && stopping === stops) || undefined} onClick={stops ? onStop : onShare}>
            {working && stopping === stops ? (stops ? t("identities.ghostly.stopping") : t("identities.picker.sharing")) : stops ? t("identities.stopSharing") : retry ? <>{t("identities.picker.shareAgain")}<ForwardArrow /></> : <>{t("identities.picker.shareWith", { contact: named })}<ForwardArrow /></>}
          </button>
          {retry ? <button type="button" data-testid="composer-identity-stop" className="composer-identities-manage" disabled={turning} aria-disabled={!!busy || undefined} aria-busy={(working && stopping) || undefined} onClick={onStop}>{working && stopping ? t("identities.ghostly.stopping") : t("identities.stopSharing")}</button>
            : on && <p className="id-card-back-note">{fillNames(t("identities.picker.stopNote"), { contact })}</p>}
        </div>}
        {error && <p role="alert" dir={ownDirection(error)} className="m-0 text-xs id-card-back-bad" data-testid="composer-identities-error">{error}</p>}
      </div>
      <span className="id-card-mrz id-card-back-mrz" aria-hidden="true">{machineLine(card.label, card.subject)}</span>
    </div>
  );
}
