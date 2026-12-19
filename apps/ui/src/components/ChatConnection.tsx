import { useOutsideDismiss } from "../hooks/useDismiss";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { useCopyKey } from "../hooks/useCopyKey";
import { useFocusBack } from "../hooks/useFocusBack";
import { usePanelRoom } from "../hooks/usePanelRoom";
import { useSaidSettled } from "../hooks/useSaidSettled";
import { Link } from "react-router-dom";
import type { PairedTransport } from "@ghostly/core";
import type { LinkView } from "@ghostly/browser/shared/types";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { dots, focus, transportName, type ConnectionKind } from "../lib/connection";
import { CONTACT, connectionSummary, lasting, liveAttemptText, namedReason, transportWaitText } from "../lib/transportEvents";
import { clockTime, formatAt } from "../lib/time";
import { fillNames, fillNodes, listNodes } from "../lib/fillNodes";
import { ConnectionIcon } from "./ConnectionIcon";
import { PairingDetail } from "./pairing/PairingDetail";
import { PairingGlyph } from "./pairing/PairingGlyph";
import { usePairingWords } from "./pairing/words";
import { useI18n } from "../contexts/I18nContext";
import { statusWords } from "../lib/contactStatus";
import { useNow, type PairingProgressState } from "../hooks/usePairingProgress";
import { PAIRING_STEPS, SLOW_AFTER_MS, failureReason, formatElapsed, pairingDetail } from "../lib/pairingProgress";
import { TransportOptions } from "./TransportOptions";
import { ConnectionHistory } from "./TransportTimeline";
import { DiscoveryHealth } from "./DiscoveryHealth";
import { DirectBlockedHint } from "./DirectBlockedHint";
import { ClockOffHint } from "./ClockOffHint";
import { rawError } from "../lib/errorText";
import { othersName } from "../lib/groups";
import { problemText, problemLine } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { useWindowAway } from "../lib/windowAway";
import { useOnline } from "../hooks/useOnline";
import { useEngineReconnecting, useEngineValue } from "../lib/engineState";
import { focusLost } from "../lib/focus";
import { FocusSafeButton } from "./ui/FocusSafeButton";

const name = transportName;
/**
 * How long after a live link closed the chat on the DHT is not said to be "retrying live". A contact choosing DHT only
 * closes the link first, and this side learns why from its DHT envelope, read at the open chat's pace (10 s,
 * `ACTIVE_DHT_POLL_MS`) and a relay's answer after: about 10 s in the lab. A real short attempt meanwhile goes unsaid.
 */
const CLOSED_QUIET_MS = 15_000;

/** When the chat's last live link closed, if nothing was live since: none for a stretch that ended before this app started. */
function liveClosedAt(history: LinkView["transportHistory"]): number | undefined {
  for (let i = (history?.length ?? 0) - 1; i >= 0; i--) {
    const e = history![i];
    if (e.kind === "live") return undefined;
    if (e.kind === "down") return e.restart ? undefined : e.at;
  }
  return undefined;
}

/** What the connection's label says, before it is put in words: the icon's kind is read from it, not from the words. */
type LabelState = "status" | "offline" | "issue" | "publication" | "discovery" | "dhtByYou" | "dhtByContact" | "held" | "heldPlain" | "switching" | "dhtWaiting"
  | "waiting" | "onDht" | "dhtPlain" | "connected" | "confirm" | "pairing" | "noContact" | "waitingContact" | "connecting";
/** Labels said aloud even while the pairing scene speaks for the connection: troubles of its own the scene does not tell. */
const SAID_BESIDE_SCENE = new Set<LabelState>(["offline", "issue", "publication", "discovery"]);

/**
 * The chat's one connection control, beside the call buttons: an icon, by shape before colour (the transport's own
 * mark when live; otherwise DHT only, held for the contact, on its way, failed or offline), its state in the tooltip
 * and the accessible name. Its panel is short: the state and round trip, the choice (Automatic, a transport or DHT
 * only; the checked one is chosen, the one in use is marked, and they are not always the same), and Fallback. The rest
 * is under Details: what the chat waits for, discovery help, how contacts are found (the DHT directly or a relay) and
 * each relay's health, the live path and why, per-transport errors, contact verification, both keys, the connection
 * history and notes. A chat made with a v0.4 code (`paired` false) has no choices: its status (`status`, as
 * `contactStatus` says it) and the keys.
 *
 * It is the header's only connection element: while a first pairing is on its way (`pairing`), the icon is the
 * pairing scene in small, its name says the stage, and the panel says how far it got, with a way to the scene.
 *
 * On a phone held upright (`phone`) the header keeps the name and three buttons, this one, a call and ⋮: it is as
 * large as the two beside it there, a 44px target.
 *
 * While a call is on in the chat (`callOn`), DHT only is off, with why: it closes the live link the call's hang-up
 * crosses, and the call would talk on with no way to end it from either side. A contact's call that only rings in does
 * not keep it off (a contact who called again as soon as one was declined kept the chat on its direct link): DHT only
 * declines it first (`declineRingIn`), while the live link is there for the decline to cross.
 */
export function ChatConnection({ peerKey, contact: shownName, paired = true, myKey, status, pairing, scene = false, testIdPrefix = "", phone, callOn = false, declineRingIn }: {
  peerKey: string;
  /**
   * The contact's name as the chat shows it (a name given on this device first), or none when it shows only their key.
   * Without it, the name the contact shared.
   */
  contact?: string;
  paired?: boolean;
  /** This side's key in the chat. */
  myKey?: string;
  /** The contact's status (`contactStatus`): what a v0.4-code chat's icon and panel say, and `data-status` for any chat. */
  status?: string;
  /** A first pairing not live yet (`usePairingProgress`), and how to bring its scene into view, while there is one. */
  pairing?: { progress: PairingProgressState; onShow?(): void };
  /** The pairing scene is in the chat, its "connected" moment included: it says each step aloud, so the label does not. */
  scene?: boolean;
  /** Before its control's test ids, where a second copy is on screen (a mini-app's header: `app-`), so the chat's stay unique. */
  testIdPrefix?: string;
  /** A phone's header: as large as the call and ⋮ beside it. */
  phone?: boolean;
  /** A call is on in this chat (placed, answered or connected), until it ends; not one that only rings in. */
  callOn?: boolean;
  /** Declines the contact's call that only rings in this chat, while one does: DHT only does it first. */
  declineRingIn?: () => void;
}) {
  // What it shows of the engine's state, compared by content: the whole state drew the chat's header on every change.
  const { link, ghostlyOnline, relayOnly, directBlocked, clockOffMs, discovery } = useEngineValue((state) => ({
    link: paired ? state?.links.find(l => l.peerPubKeyZ32 === peerKey) : undefined,
    ghostlyOnline: state?.settings.online ?? true,
    relayOnly: state?.settings.relayOnly === true,
    directBlocked: state?.transport?.directBlocked,
    clockOffMs: state?.transport?.clockOffMs,
    discovery: state?.transport?.discovery,
  }));
  const pair = link?.pairing;
  const [menuOpen, setMenuOpen] = useState(false);
  const nav = useAppNavigation();
  const [error, setError] = useState("");
  // A refused "The codes match" (the connection changed or closed after the code was shown): said beside the code,
  // never as the chat's connection failure.
  const [verifyError, setVerifyError] = useState("");
  const [busy, setBusy] = useState(false), [comparing, setComparing] = useState(false);
  // A Reconnect waits for the contact's app, up to the engine's 90 s: it is not the panel's `busy`, which held every
  // choice, Fallback and Reconnect itself off for that long, the focus dropped to the page. A choice made meanwhile
  // takes over (`dial` moves on), and the dial it ended is not said as a connection issue.
  const [dialing, setDialing] = useState(false);
  const [dialedFromHeader, setDialedFromHeader] = useState(false);
  const [trackedPeer, setTrackedPeer] = useState(peerKey);
  const dial = useRef(0), dialingRef = useRef(false);
  if (trackedPeer !== peerKey) {
    setTrackedPeer(peerKey);
    setDialing(false);
    setDialedFromHeader(false);
    setError("");
  }
  useLayoutEffect(() => {
    dial.current++;
    dialingRef.current = false;
  }, [peerKey]);
  const root = useRef<HTMLDetailsElement>(null), trigger = useRef<HTMLElement>(null), panel = useRef<HTMLDivElement>(null);
  usePanelRoom(panel, menuOpen);
  // Offline either way: Ghostly's own switch, or a device with no network. The banner says the second; what the relays
  // answer meanwhile (nothing reachable, cooling down) is that and nothing more, so it is no connection issue.
  const id = useId(), deviceOnline = useOnline(), online = ghostlyOnline && deviceOnline;
  // An extension tab that lost its peer (the Reconnecting notice): the link it was last told of is stale, live or
  // failed. The chat is said to be on its way until the peer is back, and its connection says what it is then.
  const peerLost = useEngineReconnecting();
  const dht = link?.deliveryMode === "dht", textDht = link?.textDelivery === "dht", ready = online && !peerLost && pair?.status === "ready" && link?.dataLink === "open" && !!pair.transport;
  if (dialedFromHeader && (ready || !online)) setDialedFromHeader(false);
  // Messages held for the contact (WISP 404): they take the DHT's place for text while nothing is live.
  const holding = !ready && !peerLost && link?.textDelivery === "hold";
  // A failed Reconnect (the contact's app was down) is over once the chat is live again by itself, or dials anew.
  // One that failed while live (a transport choice) stays: it is about that choice.
  const recovering = ready || (link?.dataLink !== undefined && link.dataLink !== "idle");
  const [wasRecovering, setWasRecovering] = useState(recovering);
  if (recovering !== wasRecovering) { setWasRecovering(recovering); if (recovering) setError(""); }
  const connectionFailure = error || (!dialing && online && !peerLost ? pair?.transitionError || (pair?.status === "error" ? pair.error : "") || ((dht || textDht) ? link?.dhtDelivery?.error : "") : "");
  const discoveryFailure = !ready && !dialing && online && !peerLost ? link?.discoveryError : "";
  const failure = connectionFailure || discoveryFailure;
  const { t, language } = useI18n();
  // The failure in a few words (lib/problemText.ts): the engine's English, relay addresses and codes go behind an ⓘ.
  // One the app retries by itself (the relays' budget, a session dropped) is a wait: never red.
  const problem = failure ? problemText(failure, t, "connect") : undefined;
  const failing = !!failure && problem?.tone !== "wait";
  const preferred = link?.preferredTransport ?? "webrtc/1";
  const pinned = !!link?.peerParticipationKey, canCompare = !!pair?.code && !!pair.peerKey && (pair.status === "ready" || pair.status === "waiting");
  const awaitingJoin = !pinned && !pair?.peerKey && link?.dataLink === "idle";
  const clock = (at: number) => clockTime(at, language);
  // The contact's name, as the header and the chat's lines say it; none when the chat has only their key, and the
  // Details text then says "your contact" in sentences of its own: a fallback name dropped into a sentence read "No
  // attempt of Your contact's", "L'app di Il tuo contatto". A contact named as the app calls me is quoted
  // (`othersName`): their "“You” chose Iroh" is not my "You chose Iroh".
  const contactName = shownName || link?.peerNick;
  const contact = contactName ? othersName(contactName, t) : undefined;
  // Their name in the waiting and not-live boxes: its own <bdi>, put where the line has `CONTACT`.
  const named = (text: string) => fillNames(text, { contact: contact ?? "" });
  // A chosen transport not reached yet (WISP 100): waited for, never a connection issue. `waitOff`: nothing else may
  // carry the chat meanwhile (Fallback off), so it is on the DHT; otherwise it stays live where it is.
  const wait = !dht ? link?.transportWait : undefined, waitOff = !!wait && !wait.live;
  const waitText = wait ? transportWaitText(wait, contact && CONTACT, clock, t) : undefined;
  // Why a pinned chat is not live (WISP 100): what the last attempt tried, or that the contact's app dials. Not for DHT
  // only, this side's or the contact's: no attempt comes then, and the DHT only choice says whose it is.
  const notLive = paired && pinned && !dht && link?.dhtDelivery?.peerMode !== "dht" && !ready ? liveAttemptText(link?.liveAttempt, link?.liveDialer, contact && CONTACT, clock, t) : undefined;
  const words = usePairingWords();
  // A first pairing on its way: its stage names the connection until the chat is live, on the DHT or failed.
  // It reads the same view as the scene (`progress.view`): the same words, the same step, the same clock.
  const progress = paired ? pairing?.progress : undefined, stage = progress?.view.stage;
  const pairingOn = !!progress && stage !== "live" && stage !== "on-dht" && stage !== "failed";
  const pairingFailed = stage === "failed";
  const ticking = pairingOn && online;
  // The clock of a pairing ticks for someone looking: not while the window is hidden or behind others.
  const away = useWindowAway();
  const now = useNow(ticking && !away);
  // `now` only ticks; a stage that began after its last tick still reads from the clock. The time shown is the
  // pairing's, as the scene's is; the stage's own only decides when it is slow.
  const at = Math.max(now, Date.now());
  const inStage = progress ? Math.max(0, at - progress.since) : 0;
  const sincePairing = progress ? Math.max(0, at - progress.startedAt) : 0;
  const stageWords = progress ? words.stage(stage!, progress.role, progress.peerSeen) : "";
  const slow = ticking && inStage >= SLOW_AFTER_MS[stage!] ? words.slow(stage!, progress?.peerSeen) : "";
  const pairingReason = pairingFailed ? words.reason(failureReason(progress?.reason)) : "";
  const onDhtWhy = stage === "on-dht" ? words.onDht(progress?.reason) : "";
  const steps = progress ? PAIRING_STEPS[progress.role] : [];
  const step = pairingOn ? progress.view.step + 1 : 0;
  const pairingLabel = t("pairing.indicator", { stage: stageWords });
  // A live link that closed just now: the contact may have chosen DHT only, and its envelope says so in a few seconds.
  // Until then the chat is on the DHT, plainly; "retrying live" once the bound is past. With messages held, they are
  // held, plainly, and no Reconnect: "Away" once the bound is past, as the contact may well be online.
  const closedAt = textDht || holding ? liveClosedAt(link?.transportHistory) : undefined;
  const quietUntil = closedAt === undefined ? 0 : closedAt + CLOSED_QUIET_MS;
  const [, redraw] = useState(0);
  useEffect(() => {
    const left = quietUntil - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => redraw(n => n + 1), left);
    return () => window.clearTimeout(timer);
  }, [quietUntil]);
  const justClosed = Date.now() < quietUntil;
  // Hide my IP on, and no transport this app can run (the Linux Desktop with no HyperDHT relay: no WebRTC, its own Iroh
  // and HyperDHT left out for contacts): nothing goes live until that changes. On the DHT plainly, no Reconnect, and why.
  const liveOff = paired && relayOnly && link?.runnableTransports?.length === 0;
  // While the scene is on, the icon tells the same pairing, whatever carries texts meanwhile (the DHT, from the moment the
  // contact is pinned): the two never disagree. Only a failure says more (the relays, the connection). Once the scene
  // has given the chat back, the connection speaks for itself.
  const labelState: LabelState = !paired ? "status" : !online ? "offline" : peerLost ? "connecting" : connectionFailure ? "issue"
    : discoveryFailure ? (discoveryFailure.startsWith("Could not publish discovery:") && !discoveryFailure.includes("Could not read discovery:") ? "publication" : "discovery")
    : pairingOn || pairingFailed ? "pairing"
    : dht ? "dhtByYou" : (textDht || holding) && link?.dhtDelivery?.peerMode === "dht" ? "dhtByContact" : holding ? (justClosed ? "heldPlain" : "held")
    : waitOff && pair?.transitionTarget ? "switching" : waitOff ? (textDht ? "dhtWaiting" : "waiting") : textDht ? (justClosed || liveOff ? "dhtPlain" : "onDht")
    : pair?.transitionTarget ? "switching" : ready ? "connected" : pair?.status === "confirm" ? "confirm"
    : stage === "on-dht" ? "onDht" : awaitingJoin ? "noContact"
    : !link?.peerOnline && link?.dataLink === "idle" ? "waitingContact" : "connecting";
  // A v0.4-code chat's status is English (`contactStatus`); its kind is read from that, its words translated.
  const rawStatus = status ?? "Connecting";
  const label = (() => {
    switch (labelState) {
      case "status": return statusWords(rawStatus, t);
      case "offline": return t("connection.state.offline");
      case "issue": return t("connection.state.issue");
      case "publication": return t("connection.state.publicationUnavailable");
      case "discovery": return t("connection.state.discoveryUnavailable");
      case "dhtByYou": return t("connection.state.dhtByYou");
      case "dhtByContact": return t("connection.state.dhtByContact");
      case "held": return t("connection.state.held");
      case "heldPlain": return t("connection.state.heldPlain");
      case "switching": return t("connection.state.switching", { transport: name(pair?.transitionTarget) });
      case "dhtWaiting": return t("connection.state.dhtWaitingFor", { transport: name(wait?.transport) });
      case "waiting": return t("connection.waitingFor", { transport: name(wait?.transport) });
      case "onDht": return t("connection.state.onDht");
      case "dhtPlain": return t("connection.state.onDhtPlain");
      case "connected": return t(link?.transportRelayed ? "connection.state.connectedRelayed" : "connection.state.connected", { transport: name(pair?.transport) });
      case "confirm": return t("connection.state.confirmPeer");
      case "pairing": return pairingLabel;
      case "noContact": return t("connection.state.noContact");
      case "waitingContact": return t("connection.state.waitingContact");
      case "connecting": return t("connection.state.connectingDots");
    }
  })();
  const shownLabel = dialing && !ready && online && !peerLost ? t("connection.panel.reconnecting") : label;
  // What the live region says: where the connection settles, once it held for SAID_QUIET_MS. Said at every change, a
  // link that flapped read each drop and each return ("On DHT", "Connected · WebRTC", ten times in 20 s), and every
  // reload read "Connected · Iroh (relayed)" before the move to WebRTC a moment later. A trouble of its own (offline, a
  // connection issue, the relays) is said at once, and so is anything while the region is muted for the scene.
  const muted = scene && !SAID_BESIDE_SCENE.has(labelState);
  const spoken = useSaidSettled(shownLabel, muted || SAID_BESIDE_SCENE.has(labelState));
  const kind: ConnectionKind = !paired ? (/^Connected/.test(rawStatus) ? "connected" : /issue|unavailable|mismatch/.test(rawStatus) ? "failure" : rawStatus === "Offline" ? "offline" : "waiting")
    : !online ? "offline" : peerLost ? "waiting" : failing ? "failure" : failure ? "waiting" : labelState === "pairing" ? (pairingFailed ? "failure" : "waiting") : waitOff && (pair?.transitionTarget || !textDht) ? "waiting" : dht || textDht || labelState === "onDht" || labelState === "dhtByContact" ? "dht" : ready && !pair?.transitionTarget ? "connected" : "waiting";
  const connecting = kind === "waiting" && (labelState === "connecting" || !!pair?.transitionTarget);
  // On the DHT while a live link is tried underneath: the DHT mark, with a dot that breathes.
  const retrying = kind === "dht" && labelState === "onDht" && !(stage === "on-dht" && progress?.reason === "chosen");
  // The pairing scene in small, while its stage is the label: this side, the contact and a packet between them.
  const glyph = pairingOn && labelState === "pairing";
  const elapsed = glyph && ticking ? formatElapsed(sincePairing) : "";
  const direction = stage === "answering" && progress?.role === "joiner" ? "in" : "out";
  // Live, or live and moving to another transport: the transport's own mark, and what it is at a glance.
  const liveOn = ready && !dht && !textDht ? pair?.transport : undefined;
  const iconKind: ConnectionKind = liveOn && !failure ? "connected" : kind;
  const summary = liveOn ? connectionSummary(link, Date.now(), undefined, t) : undefined;
  // The state line's round trip, once live and not moving: isolated, so its number stays by its unit, not by a Latin transport name.
  const rtt = liveOn && !failure && !pair?.transitionTarget ? link?.transportRttMs : undefined;
  const keyOfMine = myKey || link?.myPubKeyZ32;
  const [tip, setTip] = useState(false);
  const close = () => {
    if (root.current?.open) {
      root.current.open = false;
      setMenuOpen(false);
      if (!dialingRef.current) setDialedFromHeader(false);
      trigger.current?.focus();
    }
  };
  useOutsideDismiss(root, menuOpen, close);
  // Focus gone to a control outside (a Tab past its end): it closes and leaves the focus there. On a phone the panel
  // covers the messages, and the control would be under it. A press on its text (a click, a drag to select a relay)
  // moves the focus nowhere, or to what holds the panel (the page's <main tabIndex={-1}>, App.tsx): it stays.
  const focusLeft = (e: FocusEvent<HTMLElement>) => {
    if (!root.current?.open || !(e.relatedTarget instanceof Node) || root.current.contains(e.relatedTarget) || e.relatedTarget.contains(root.current)) return;
    root.current.open = false; setMenuOpen(false);
    if (!dialingRef.current) setDialedFromHeader(false);
  };
  // The choice or button pressed is disabled while its work runs, which drops the focus to the page: it gets it back.
  const focusBack = useFocusBack(busy);
  // The error as it came: the failure line says it in a few words, its English behind the ⓘ.
  const said = (e: unknown) => e instanceof Error ? rawError(e) || t("connection.panel.updateFailed") : t("connection.panel.updateFailed");
  const canReconnect = !dht && !peerLost && link?.dhtDelivery?.peerMode !== "dht"
    && labelState !== "heldPlain" && !liveOff && !ready && !awaitingJoin
    && !(pairingFailed && progress?.retryable === false)
    && !pair?.keyMismatch && pair?.status !== "confirm"
    && online && !!link;
  const engineConnecting = (labelState === "connecting" && link?.dataLink !== undefined && link.dataLink !== "idle" && pair?.status !== "error") || !!pair?.transitionTarget;
  const activeDial = dialing || engineConnecting || pairingOn || busy;
  async function reconnect(linkId: string) {
    if (dialingRef.current) return;
    const round = ++dial.current;
    dialingRef.current = true;
    setDialing(true); setError("");
    try { await engine.call("connect", { linkId }); } catch (e) { if (dial.current === round) setError(said(e)); }
    finally { if (dial.current === round) { dialingRef.current = false; setDialing(false); } }
  }
  // A press on the header dials instead of opening the panel: its name and tooltip say so before the press. They said
  // "Connection options: Waiting for contact", and a screen reader's press opened nothing.
  const pressReconnects = !menuOpen && canReconnect && !activeDial && !dialedFromHeader && !error;
  const tryHeaderReconnect = () => {
    if (root.current?.open || !canReconnect || activeDial || dialingRef.current || dialedFromHeader || error || !link) return false;
    setDialedFromHeader(true);
    void reconnect(link.id);
    return true;
  };
  // Reconnect is there only while the chat is not live: when the contact comes back with the focus on it (pressed or
  // tabbed to), it goes from under the focus, which fell to the page. The state line, which then says the chat is
  // live, takes it. Its ref is let go before it leaves the page, the focus still on it then; a focus elsewhere stays.
  const stateLine = useRef<HTMLDivElement>(null), reconnectButton = useRef<HTMLButtonElement | null>(null), reconnectLeft = useRef(false);
  const reconnectRef = useCallback((el: HTMLButtonElement | null) => {
    if (!el && reconnectButton.current && reconnectButton.current === document.activeElement) reconnectLeft.current = true;
    reconnectButton.current = el;
  }, []);
  useLayoutEffect(() => {
    if (!reconnectLeft.current) return;
    reconnectLeft.current = false;
    if (root.current?.open && focusLost()) stateLine.current?.focus({ preventScroll: true });
  });
  // Verify goes from under the focus as the code and The codes match take its place: that button takes it. The codes
  // match, accepted, goes with the code: the line that now says the contact is verified takes it. A focus moved meanwhile stays.
  const matchButton = useRef<HTMLButtonElement>(null), trustLine = useRef<HTMLSpanElement>(null);
  const verifyLeft = useRef<"verify" | "match" | null>(null);
  useLayoutEffect(() => {
    const left = verifyLeft.current;
    if (!left || (left === "verify" && !matchButton.current)) return;
    verifyLeft.current = null;
    if (root.current?.open && focusLost()) (left === "verify" ? matchButton : trustLine).current?.focus({ preventScroll: true });
  });
  async function run(action: () => Promise<unknown>, fail = setError) {
    focusBack();
    dial.current++; dialingRef.current = false; setDialing(false);
    setBusy(true); fail("");
    try { await action(); } catch (e) { fail(said(e)); }
    finally { setBusy(false); }
  }
  // The header shows only the icon: the label is in its tooltip, its accessible name and the panel.
  // `toggle` is queued, and React can take a while to handle it: the click and Escape act at once instead.
  return <div className="relative shrink-0">
  <details ref={root} onToggle={e => { const open = e.currentTarget.open; setMenuOpen(open); if (!open && !dialingRef.current) setDialedFromHeader(false); }} onBlur={focusLeft} onKeyDown={e => {
    if (e.key !== "Escape") return;
    if (root.current?.open) { e.stopPropagation(); close(); } else if (tip) { e.stopPropagation(); setTip(false); }
  }} className="relative" data-testid={`${testIdPrefix}connection-menu`}>
    <summary ref={trigger} onClickCapture={e => {
      if (tryHeaderReconnect()) { e.preventDefault(); return; }
      setTip(false); setMenuOpen(!root.current?.open);
    }} onKeyDown={e => {
      if (e.target !== e.currentTarget || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      if (tryHeaderReconnect()) return;
      setTip(false);
      const next = !root.current?.open;
      if (root.current) root.current.open = next;
      setMenuOpen(next);
    }} onKeyUp={e => {
      if (e.target === e.currentTarget && e.key === " ") e.preventDefault();
    }} data-testid={`${testIdPrefix}connection-options`} data-state={kind} data-transport={liveOn ?? (holding ? "hold" : undefined)} data-relayed={liveOn && link?.transportRelayed ? "" : undefined}
      data-pairing={stage} data-status={status} data-reconnecting={dialing || undefined} data-busy={glyph || connecting || retrying || dialing || undefined} aria-label={t(pressReconnects ? "connection.panel.reconnectWith" : "connection.panel.titleWith", { label: shownLabel })} aria-describedby={`${id}-tip`}
      onPointerEnter={e => { if (e.pointerType !== "touch") setTip(true); }} onPointerLeave={() => setTip(false)}
      onFocus={e => { if (e.currentTarget.matches(":focus-visible")) setTip(true); }} onBlur={() => setTip(false)}
      className={`relative flex cursor-pointer list-none items-center justify-center rounded-full transition-colors ${phone ? "h-[44px] w-[44px]" : "p-2 touch:h-[44px] touch:w-[44px] touch:p-0"} hover:bg-surface-hover [&::-webkit-details-marker]:hidden ${focus} ${kind === "failure" ? "text-danger" : kind === "offline" ? "text-text-muted hover:text-accent" : "text-text-secondary hover:text-accent"}`}>
      {glyph ? <PairingGlyph stage={stage!} direction={direction} size={phone ? 20 : 18} /> : <span className={`flex ${dialing ? "motion-safe:animate-pulse" : ""}`}><ConnectionIcon kind={iconKind} transport={liveOn} holding={holding} size={phone ? 20 : 18} weight={2} /></span>}
      {!glyph && (dots[kind] || retrying || dialing) && <span aria-hidden="true" data-testid="connection-dot" className={`pointer-events-none absolute end-1 top-1 h-2 w-2 rounded-full ring-2 ring-panel-header ${phone ? "end-2 top-2" : "touch:end-2 touch:top-2"} ${dots[kind] ?? "bg-text-muted"} ${connecting || retrying || dialing ? "motion-safe:animate-pulse" : ""}`} />}
    </summary>
    <div ref={panel} role="dialog" aria-label={t("connection.panel.title")} className="absolute end-0 top-full max-md:fixed max-md:left-[max(0.5rem,env(safe-area-inset-left))] max-md:right-[max(0.5rem,env(safe-area-inset-right))] max-md:top-[calc(3.5rem_+_env(safe-area-inset-top))] max-md:w-auto z-40 mt-2 w-[min(20rem,calc(100vw-1rem))] max-h-[min(70dvh,var(--panel-room,calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))))] overflow-y-auto rounded-xl border border-border bg-panel-header p-3 text-xs leading-5 text-text-muted shadow-xl">
      <div ref={stateLine} tabIndex={-1} className={`flex items-center gap-2 rounded-md px-1 font-medium text-text-primary ${focus}`} data-testid="connection-state">
        {glyph ? <PairingGlyph stage={stage!} direction={direction} size={16} /> : <ConnectionIcon kind={iconKind} transport={liveOn} holding={holding} size={16} weight={1.7} />}
        <span className="min-w-0 break-words">{shownLabel}{rtt !== undefined && <span className="font-normal text-text-secondary"> · <bdi data-testid="connection-rtt">{t("connection.ms", { ms: rtt })}</bdi></span>}{elapsed && <span className="font-normal tabular-nums text-text-secondary"> · {elapsed}</span>}</span>
      </div>
      {liveOff && <p data-testid="connection-live-off" className="mt-1 px-1">{t("connection.option.relayOnlyHyperdht")}</p>}
      {progress && (pairingOn || pairingFailed || onDhtWhy) && <div data-testid="connection-pairing" data-stage={stage} className="mt-1 space-y-0.5 px-1">
        {step > 0 && <p data-testid="connection-pairing-step">{t("pairing.stepOf", { n: step, total: steps.length })}{progress.attempt > 1 && ` · ${t("pairing.attempt", { n: progress.attempt })}`}</p>}
        {slow && <p className="text-text-secondary">{slow}</p>}
        {pairingReason && !failure && <p className="break-words text-danger">{pairingReason}</p>}
        {onDhtWhy && <p>{onDhtWhy}</p>}
        {pairing?.onShow && <button type="button" data-testid="connection-show-pairing" className={`-mx-1 min-h-9 rounded-md px-1 touch:min-h-[44px] text-accent hover:bg-surface-hover ${focus}`}
          onClick={() => { close(); pairing.onShow?.(); }}>{t("pairing.showProgress")}</button>}
      </div>}
      {problem && <Notice problem={problem} testId="connection-failure" className="mt-1.5 px-1" />}
      {paired && online && !dht && directBlocked && <DirectBlockedHint />}
      {online && clockOffMs !== undefined && <ClockOffHint ms={clockOffMs} />}
      {/* min-w-0: a fieldset is never narrower than its content by default, so a long one-line "In use" mark (Arabic at
          a larger text size) made the rows wider than the panel, and the panel cut off their radios and Fallback. */}
      {paired && <fieldset disabled={busy || !ghostlyOnline || !link} className="mt-2 min-w-0">
        <legend className="sr-only">{t("connection.panel.legend")}</legend>
        {link && <TransportOptions link={link} live={ready} disabled={busy || !ghostlyOnline} dhtBlocked={callOn ? t("connection.option.dhtCallOn") : undefined} relayOnly={relayOnly}
          onChoose={choice => { if (choice === "dht") declineRingIn?.(); void run(() => engine.call("setChatTransport", { linkId: link.id, transport: choice })); }} />}
        <label className="connection-switch-row mt-1 flex min-h-11 items-center justify-between gap-2 rounded-lg px-2.5"><span className="text-text-primary">{t("connection.panel.fallback")}</span>
          <span className="connection-switch"><input type="checkbox" role="switch" aria-label={t("connection.panel.fallback")} aria-checked={link?.transportFallback??true} checked={link?.transportFallback??true} disabled={!link || dht}
            onChange={e => link && void run(() => engine.call("setTransportPreference", {linkId:link.id,preferred,fallback:e.target.checked}))} /><span className="connection-switch-track" aria-hidden="true" /></span>
        </label>
      </fieldset>}
      <div className="mt-1 border-t border-border pt-1">
        {/* Its own row: beside Details it took a column down the whole open Details, and host names broke mid-word.
            Not while the contact keeps the chat on DHT only either: the engine refuses the dial, and the refusal read as a connection issue.
            Nor in the seconds after a live link closed with messages held: the contact may have chosen it and not said so yet.
            Nor with no transport this app can run: no dial can connect. Nor while the tab lost its peer: nothing dials. */}
        {canReconnect && link && <FocusSafeButton className={`-mx-1 min-h-9 rounded-md px-2 touch:min-h-[44px] text-accent hover:bg-surface-hover disabled:opacity-40 aria-disabled:opacity-40 ${focus}`} disabled={busy}
          ref={reconnectRef} aria-disabled={dialing || undefined} data-testid="connection-reconnect"
          onClick={() => void reconnect(link.id)}>{t(dialing ? "connection.panel.reconnecting" : "connection.panel.reconnect")}</FocusSafeButton>}
        {/* my-1 on a phone: Reconnect above and a key or Verify first in the open Details are 44 px too, and touching at
            a fractional y the browser gave their shared pixel row to one of them (Details 56 × 43 in Arabic). */}
        <details className="text-[11px]" data-testid="connection-details">
          <summary data-testid="connection-details-summary" className={`w-fit cursor-pointer rounded-md px-1 py-2 touch:my-1 touch:min-h-[44px] touch:min-w-[44px] touch:py-[12px] text-text-secondary ${focus}`}>{t("connection.panel.details")}</summary>
          <div className="space-y-2 px-1 pb-2">
            {wait && waitText && <div data-testid="connection-waiting" data-reason={wait.reason} data-transport={wait.transport} className="rounded-lg bg-surface-hover px-2.5 py-2 leading-4">
              <p className="font-medium text-text-primary">{waitText.label}</p>
              <p className="mt-0.5 break-words" data-testid="connection-waiting-why">{named(waitText.why)}</p>
              <p className="mt-0.5">{waitText.meanwhile}</p>
              {waitText.automatic && link && <FocusSafeButton type="button" data-testid="connection-waiting-automatic" disabled={busy || !ghostlyOnline}
                className={`mt-1.5 min-h-9 rounded-md px-2 touch:min-h-[44px] text-accent hover:bg-surface disabled:opacity-40 ${focus}`}
                onClick={() => void run(() => engine.call("setChatTransport", { linkId: link.id, transport: "auto" }))}>{t("connection.panel.useAutomatic")}</FocusSafeButton>}
            </div>}
            {progress && (pairingOn || pairingFailed) && <div data-testid="connection-pairing-details" className="rounded-lg bg-surface-hover px-2.5 py-2 leading-4">
              <div className="font-medium text-text-primary">{stageWords}<PairingDetail detail={pairingDetail(progress)} testId="connection-pairing-detail" className="mt-0.5 font-normal text-text-secondary" /></div>
              <ol aria-label={t("pairing.steps")} className="mt-1 flex flex-wrap gap-x-2">
                {steps.map((s, i) => <li key={s} data-step={s} aria-current={i === step - 1 ? "step" : undefined}
                  className={i === step - 1 ? "text-text-primary" : i < step - 1 ? "text-accent" : undefined}>{words.step(s)}</li>)}
              </ol>
            </div>}
            {notLive && <div data-testid="connection-not-live" data-side={link?.liveAttempt?.side ?? "none"} className="rounded-lg bg-surface-hover px-2.5 py-2 leading-4">
              <p className="font-medium text-text-primary">{notLive.label}</p>
              {notLive.lines.map(line => <p key={line} className="mt-0.5 break-words">{named(line)}</p>)}
            </div>}
            {discoveryFailure && <p data-testid="discovery-help">{awaitingJoin && `${t("connection.panel.noContactYet")} `}{(() => {
              // The link sits where the sentence puts it, in every language.
              const [before, after = ""] = t("connection.panel.discoveryHelp").split("{{link}}");
              return <>{before}<Link className={`text-accent underline ${focus}`} to="/settings/network" onClick={(e) => { e.preventDefault(); nav.open("/settings/network"); }}>{t("connection.panel.relaySettings")}</Link>{after}</>;
            })()}</p>}
            {summary && <dl data-testid="connection-summary" className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-0.5">
              <dt>{t("connection.detail.transport")}</dt><dd className="min-w-0 text-text-primary">{summary.name}</dd>
              {summary.relays && <><dt>{t("connection.panel.path")}</dt><dd data-testid="connection-relayed" className="min-w-0 text-text-primary break-words">{summary.relays.length ? fillNodes(t("connection.panel.relayedVia"), { relays: listNodes(summary.relays, t) }) : t("connection.panel.relayed")}</dd></>}
              {summary.rttMs !== undefined && <><dt>{t("connection.detail.roundTrip")}</dt><dd className="text-text-primary">{t("connection.ms", { ms: summary.rttMs })}</dd></>}
              {summary.since !== undefined && <><dt>{t("connection.panel.liveSince")}</dt><dd className="text-text-primary">{clock(summary.since)} ({lasting(Date.now() - summary.since, t)})</dd></>}
              <dt>{t("connection.detail.why")}</dt><dd className="min-w-0 break-words text-text-primary">{summary.why}</dd>
            </dl>}
            <DiscoveryHealth status={discovery} />
            {!dht && Object.entries(link?.transportErrors ?? {}).map(([transport, reason]) => {
              const said = problemText(reason, t, "connect");
              return <Notice key={transport} testId="connection-transport-error" className="" title={namedReason(name(transport as PairedTransport), said.title, t)} next={said.next} details={said.detail} />;
            })}
            {(pinned || pair?.keyMismatch) && <div data-testid="pair-trust">
              {pair?.keyMismatch ? <p role="alert" className="text-danger">{t("connection.panel.keyMismatch")}</p> : <>
                <div className="flex min-h-9 items-center justify-between gap-2">
                  <span ref={trustLine} tabIndex={-1} data-testid={link?.peerVerified ? "pair-verified" : undefined} className={`flex items-center gap-1.5 outline-none ${link?.peerVerified ? "text-accent" : "text-text-secondary"}`}>
                    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z"/>{link?.peerVerified && <path d="m8 12 3 3 5-6"/>}</svg>
                    {link?.peerVerified ? t("connection.panel.verified") : t("connection.panel.notVerified")}
                  </span>
                  {!link?.peerVerified && canCompare && !comparing && <button data-testid="pair-verify" aria-label={t("connection.panel.verifyContact")} className={`min-h-9 rounded-md px-2 touch:min-h-[44px] touch:min-w-[44px] text-accent hover:bg-surface-hover ${focus}`} onClick={()=>{setVerifyError("");verifyLeft.current="verify";setComparing(true);}}>{t("connection.panel.verify")}</button>}
                </div>
                {comparing && canCompare && !link?.peerVerified && <div className="rounded-lg bg-surface-hover p-3">
                  <code data-testid="pair-code" className="block select-all break-words text-sm tracking-widest text-text-primary">{pair?.code}</code>
                  <p className="mt-1">{t("connection.panel.compare")}</p>
                  <FocusSafeButton ref={matchButton} data-testid="pair-verify-confirm" disabled={busy} className={`mt-2 min-h-9 touch:min-h-[44px] rounded-lg bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] px-3 text-panel-header ${focus}`}
                    onClick={() => link && pair?.code && void run(async () => {await engine.call("confirmPair", {linkId:link.id,code:pair.code!});verifyLeft.current="match";setComparing(false);}, setVerifyError)}>{t("connection.panel.codesMatch")}</FocusSafeButton>
                  {verifyError && <Notice problem={problemText(verifyError, t)} tone="warning" testId="pair-verify-error" className="mt-1.5" />}
                </div>}
              </>}
            </div>}
            {link?.dhtDelivery?.foreignKeySeenAt && <p data-testid="connection-foreign-key">
              {t("connection.panel.foreignKey", { time: clock(link.dhtDelivery.foreignKeySeenAt) })}
            </p>}
            <dl data-testid="connection-keys" className="space-y-1">
              {keyOfMine && <KeyRow label={t("connection.panel.keyYou")} value={keyOfMine} testId="connection-key-you" />}
              <KeyRow label={t("connection.panel.keyContact")} value={peerKey} testId="connection-key-contact" />
            </dl>
            {!!link?.transportHistory?.length && <ConnectionHistory events={link.transportHistory} contact={contact} />}
            {paired && <p>{t("connection.panel.fallbackNote")}</p>}
            {pair?.transitionTarget && <p>{t("connection.panel.preparing", { transport: name(pair.transitionTarget), current: name(pair.transport) })}</p>}
            {online && !dht && !textDht && link?.dhtDelivery?.error && <p>{t("connection.panel.offlineText", { error: problemLine(link.dhtDelivery.error, t, "connect") })}</p>}
            {pinned && !pair?.keyMismatch && <p>{link?.peerVerified ? t("connection.panel.pinnedVerified") : t("connection.panel.pinnedUnverified")}</p>}
            {(dht || textDht) && <div data-testid="dht-delivery-details">
              <p>{t("connection.panel.dhtText", { bytes: link?.dhtDelivery?.maxTextBytes ?? 256 })}</p>
              <p className="mt-1">{t("connection.panel.dhtAvailability")}</p>
              {!link?.dhtDelivery?.authenticated && <p className="mt-1">{t("connection.panel.dhtUnauthenticated")}</p>}
              {link?.dhtDelivery?.pendingUntil && <p className="mt-1">{t("connection.panel.receiptPending", { time: formatAt(link.dhtDelivery.pendingUntil, { timeStyle: "medium" }, language) })}</p>}
            </div>}
          </div>
        </details>
      </div>
    </div>
  </details>
  <span role="tooltip" id={`${id}-tip`} data-testid="connection-tooltip" className={`pointer-events-none absolute end-0 top-full z-50 mt-1.5 w-max max-w-[min(16rem,55vw)] rounded-md border border-border bg-surface-alt px-2 py-1 text-[11px] leading-4 text-text-primary shadow-lg motion-safe:transition-opacity ${tip && !menuOpen ? "opacity-100" : "invisible opacity-0"}`}>
    {shownLabel}{elapsed && ` · ${elapsed}`}{summary && !failure && <span data-testid="connection-tooltip-detail" className="mt-0.5 block text-text-secondary">{summary.detail}</span>}
    {slow && <span className="mt-0.5 block text-text-secondary">{slow}</span>}
    {onDhtWhy && <span className="mt-0.5 block text-text-secondary">{onDhtWhy}</span>}
    {problem && problem.title !== shownLabel && <span className={`mt-0.5 block break-words ${failing ? "text-danger" : "text-text-secondary"}`}>{problem.title}</span>}
    {pairingReason && !failure && <span className="mt-0.5 block break-words text-danger">{pairingReason}</span>}
    {pressReconnects && <span data-testid="connection-tooltip-press" className="mt-0.5 block text-text-secondary">{t("connection.panel.pressToReconnect")}</span>}
  </span>
  {/* Off, not emptied, while the scene speaks: the scene going away then says nothing new. A failure the scene does not
      tell (the relays, the connection, offline) is still said here. */}
  <span className="sr-only" aria-live={muted ? "off" : "polite"}>{spoken}</span>
  </div>;
}

/**
 * A key in full, copied by a click, as the chat's Tech Info has it. Named by its key until a copy, then by what its
 * label says (Copied, Not copied), which `status` also says.
 */
function KeyRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  const { copied, failed, copy, status } = useCopyKey(value, { sayFailed: true });
  const { t } = useI18n();
  return (
    <div className="grid grid-cols-[5.5rem_1fr] gap-x-3">
      <dt>{label}</dt>
      <dd className="min-w-0">
        {status}
        <button type="button" data-testid={testId} onClick={copy} title={t("chat.message.copyHint")} aria-label={copied || failed ? undefined : t("connection.panel.copyKey", { label, value })}
          className={`break-all rounded bg-transparent p-0 text-start font-mono transition-colors hover:text-accent touch:min-h-[44px] touch:min-w-[44px] ${copied ? "text-accent" : "text-text-secondary"} ${focus}`}>
          {copied ? t("common.copied") : failed ? t("common.notCopied") : value}
        </button>
      </dd>
    </div>
  );
}
