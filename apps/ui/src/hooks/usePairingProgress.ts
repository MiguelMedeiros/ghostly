import { useCallback, useEffect, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { LinkView } from "@ghostly/browser/shared/types";
import { contactArrived, deriveStage, pairingView, reportedProgress, stepIndex, type PairingProgress, type PairingRole, type PairingStage } from "../lib/pairingProgress";
import { loadSettings } from "../lib/settings";
import { playSound, warmSound } from "../lib/sounds";
import { problemLine } from "../lib/problemText";
import { useEngineValue } from "../lib/engineState";
import { useT } from "../contexts/I18nContext";

/** How long the "connected" moment stays before the chat takes over. The chat is live, and usable, all along. */
export const CELEBRATE_MS = 1800;
/**
 * Texts go over the DHT and no live attempt is under way for this long: the chat is on the DHT, and the scene gives
 * it back. The engine waits as long after a pin over the DHT before it says so itself (`DHT_PIN_GRACE_MS`).
 */
export const DHT_FLOOR_MS = 10_000;
/** When this page started (ms since the epoch). */
const pageStart = () => (typeof performance !== "undefined" && performance.timeOrigin) || 0;
/** A chat whose link is not in the engine yet is a new one only if it was made this recently. */
const NEW_CHAT_MS = 60 * 60_000;

export interface PairingProgressState extends PairingProgress {
  linkId?: string;
  /** Read off the link's other fields, because the engine does not report progress itself. */
  derived: boolean;
  /**
   * What the scene and the connection icon both show (`pairingView`): the stage in words and the step reached, which
   * only moves forward. `stage` above is the engine's, which steps back between attempts.
   */
  view: { stage: PairingStage; step: number };
}

export interface PairingPresence {
  progress: PairingProgressState | null;
  /** A first pairing not live yet, or its short "connected" moment: the connection icon tells the pairing. */
  show: boolean;
  /**
   * The scene itself is on: `show`, until the pairing goes on the DHT, where the chat takes over (WISP 400). It does not
   * come back: a live link that comes up later is the chat's connection, told by the icon and the timeline. Only an
   * invite someone else used first, learnt after, brings it back: that chat has nobody to wait for.
   */
  scene: boolean;
  celebrating: boolean;
  retry(): Promise<void>;
  retrying: boolean;
  retryError: string;
}

/**
 * What the pairing reads of a link. The rest changes all the time with nothing of it here (each poll, the contact typing,
 * the last message's time), and the open chat that shows the pairing was drawn again, its message rows too, on each.
 */
const pairingLink = (link: LinkView | undefined) => link && {
  id: link.id, createdAt: link.createdAt, status: link.status, dataLink: link.dataLink, pairing: link.pairing, pairingProgress: link.pairingProgress,
  discoveryError: link.discoveryError, peerOnline: link.peerOnline, peerParticipationKey: link.peerParticipationKey, textDelivery: link.textDelivery,
  dhtDelivery: link.dhtDelivery && { peerMode: link.dhtDelivery.peerMode },
};

/**
 * The pairing progress of the paired chat with `peerKey`, and whether its scene is on. Only a chat's first
 * pairing gets the scene: a contact already paired reconnects under the header's connection control. The
 * scene's "connected" moment comes with one short sound, unless sounds are off, or `muted` for this chat.
 */
export function usePairingProgress(peerKey: string | undefined, { inviter, enabled, createdAt, muted = false }: { inviter: boolean; enabled: boolean; createdAt?: number; muted?: boolean }): PairingPresence {
  const t = useT();
  // What it reads of the chat's link, and the online switch, compared by content: the whole state drew the chat on every
  // engine state, and the whole link on each poll of it.
  const { loaded, link, online } = useEngineValue((state) => ({
    loaded: !!state,
    link: pairingLink(peerKey ? state?.links.find(l => l.peerPubKeyZ32 === peerKey) : undefined),
    online: state?.settings.online ?? true,
  }));
  const reported = reportedProgress(link);

  // Everything latched below belongs to one chat: another chat in this place starts over.
  const owner = useRef(peerKey);
  const role = useRef<PairingRole | null>(null);
  const first = useRef<boolean | null>(null);
  const since = useRef<{ stage: PairingStage; at: number; linked: boolean } | null>(null);
  const wasLive = useRef<boolean | null>(null);
  const shown = useRef(false);
  const celebrated = useRef(false);
  /** Until when the "connected" moment shows (ms since the epoch), decided in the render that sees live. */
  const celebrateUntil = useRef<number | null>(null);
  /** The first pairing went live in front of this page: the connected sound is owed. */
  const soundOwed = useRef(false);
  /** The pairing went on the DHT: the chat took over from the scene. */
  const aside = useRef(false);
  /** The furthest step shown: the scene and the icon never step back. */
  const reached = useRef(-1);
  /**
   * Since when texts have gone over the DHT with no live attempt under way; `waited`, the `since` whose wait's timer
   * ran out; `on` once that is the chat's state.
   */
  const floor = useRef<{ since: number | null; waited: number | null; on: boolean }>({ since: null, waited: null, on: false });
  if (owner.current !== peerKey) {
    owner.current = peerKey;
    role.current = first.current = since.current = wasLive.current = celebrateUntil.current = null;
    shown.current = celebrated.current = soundOwed.current = aside.current = false;
    reached.current = -1;
    floor.current = { since: null, waited: null, on: false };
  }

  // The role is what this device did first; the invite code is forgotten once the contact shows up.
  role.current ??= reported?.role ?? (inviter ? "inviter" : "joiner");

  // Decided once the link is there to decide from: never paired yet. Until then (a chat just joined), a new chat is,
  // and a scene already on stays on: a fast handshake can pin the contact before the link reaches this page.
  // Only a chat made since this page loaded: after a reload or a restart, the engine can be a moment behind with its
  // links, and a chat made a minute before (paired since) would show the scene for a reconnect. That one waits for its link.
  const made = createdAt ?? Date.now();
  const provisional = loaded && made >= pageStart() && Date.now() - made < NEW_CHAT_MS;
  // Someone else used the invite first: the pairing never happened, though the look-up pinned the inviter. After a
  // restart too, and once the chat was on the DHT, the scene says so: nobody will answer this chat.
  const taken = reported?.stage === "failed" && reported.reason === "taken";
  // After a reload the engine lists the chat before its link is up, with no pairing yet: a chat decided paired from that
  // first look, then said taken, never paired either.
  if (enabled && link && (first.current === null || taken)) first.current = first.current || shown.current || !link.peerParticipationKey || taken;
  const firstPairing = first.current ?? provisional;
  if (!link && firstPairing) shown.current = true;

  const derived = deriveStage(link, reported?.role ?? role.current, online);
  const engineStage: PairingStage = reported?.stage ?? derived.stage;
  // The chat can already deliver over the DHT (WISP 400) while the engine's pairing still says it is looking up the
  // invite: the contact chose DHT only, or an app with no stream transport in common (a Desktop without WebRTC before
  // its native link) carries texts on the DHT. Then the chat is usable, and honestly on the DHT: the pairing is
  // on-dht for the scene and the icon. A live attempt under way (`dataLink` not idle) keeps the steps for as long.
  const contactChoseDht = link?.dhtDelivery?.peerMode === "dht";
  const onFloor = !!link && link.textDelivery === "dht" && (contactChoseDht || link.dataLink === "idle")
    && engineStage !== "live" && engineStage !== "failed" && engineStage !== "on-dht";
  if (!onFloor) floor.current.since = floor.current.waited = null;
  else if (floor.current.since === null) floor.current.since = Date.now();
  // The wait ends by its timer, not by a reading of the clock: a clock set back during it (the system's time corrected)
  // kept the steps up for as long, over a chat whose texts already went over the DHT.
  if (onFloor && (contactChoseDht || floor.current.waited === floor.current.since)) floor.current.on = true;
  const floorWait = onFloor && !floor.current.on ? floor.current.since : null;
  const [, setFloorTick] = useState(0);
  useEffect(() => {
    if (floorWait === null) return;
    const timer = window.setTimeout(() => {
      floor.current.waited = floorWait;
      setFloorTick(n => n + 1);
    }, DHT_FLOOR_MS);
    return () => window.clearTimeout(timer);
  }, [floorWait]);
  const onDhtNow = floor.current.on && engineStage !== "live" && engineStage !== "failed";
  const stage: PairingStage = onDhtNow ? "on-dht" : engineStage;
  const mounted = useRef(Date.now());
  if (!reported && (since.current?.stage !== stage || (link && !since.current.linked))) {
    // The first stage seen on the link began when the link did; later ones begin when they are seen.
    since.current = { stage, linked: !!link, at: since.current?.linked ? Date.now() : link?.createdAt || mounted.current };
  }
  const [attempt, setAttempt] = useState(1);
  useEffect(() => { setAttempt(1); }, [peerKey]);

  // Decided in the render that sees the stage, not in an effect after it: a scene that waited for an effect to say
  // "celebrating" was gone for a frame when the pairing went live and then came back, its words and motion restarted.
  if (enabled && firstPairing) {
    const live = stage === "live";
    if (stage === "on-dht") aside.current = true;
    // The connected moment comes once, when the first pairing goes live in front of this page. Live already when the
    // chat opened (a restart), or live again after a drop or a transport switch: connection state, quiet like its
    // timeline. A pairing on the DHT gave the chat back already: its first live link is heard, and the scene stays away.
    if (live && !celebrated.current) {
      celebrated.current = true;
      const fresh = wasLive.current === false;
      soundOwed.current = fresh;
      celebrateUntil.current = fresh && !aside.current ? Date.now() + CELEBRATE_MS : null;
    }
    wasLive.current = live;
  }
  const until = celebrateUntil.current;
  // The timer ends the moment, not a reading of the clock: a timer can fire a moment before Date.now() reaches `until`,
  // and a moment read as not over yet would then stay until something else made the chat render again.
  const [ended, setEnded] = useState<number | null>(null);
  useEffect(() => {
    if (until === null) return;
    const timer = window.setTimeout(() => setEnded(until), Math.max(0, until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [until]);
  // Heard as the scene bursts: in the commit that shows it. Reduced motion stills the scene, not the sound: that is the
  // sound setting's.
  // Its file is fetched while the pairing is on its way: fetched and decoded only when the moment came, the sound came
  // after the scene had burst.
  const soundAhead = enabled && firstPairing && !celebrated.current && !muted;
  useEffect(() => {
    if (soundAhead && loadSettings().notifications.soundEnabled) warmSound("connected");
  });
  useEffect(() => {
    if (!soundOwed.current) return;
    soundOwed.current = false;
    if (!muted && loadSettings().notifications.soundEnabled) playSound("connected");
  });
  const celebrating = until !== null && ended !== until;
  const done = celebrated.current && !celebrating;

  const engineBase: PairingProgress = reported
    ?? { role: role.current, ...derived, since: since.current!.at, startedAt: link?.createdAt || mounted.current, attempt };
  const base: PairingProgress = onDhtNow && engineBase.stage !== "on-dht"
    ? { ...engineBase, stage: "on-dht", reason: contactChoseDht ? "chosen" : "waiting", retryable: !contactChoseDht }
    : engineBase;
  // An engine that reports no progress can lose the contact again (its packet went stale): the invite card comes back
  // (`contactArrived`), and the steps go back to the wait with it rather than say the contact is still there.
  if (!contactArrived(base)) reached.current = Math.min(reached.current, stepIndex(base.role, base.stage, base.peerSeen));
  const view = pairingView(base.role, base.stage, base.peerSeen, reached.current);
  reached.current = view.step;

  const [retrying, setRetrying] = useState(false), [retryError, setRetryError] = useState("");
  const linkId = link?.id;
  const retry = useCallback(async () => {
    if (!linkId) return;
    setRetrying(true); setRetryError(""); setAttempt(n => n + 1);
    try { await engine.call("connect", { linkId }); }
    catch (cause) { setRetryError(problemLine(cause, t)); }
    finally { setRetrying(false); }
  }, [linkId, t, setAttempt]);

  if (!enabled) return { progress: null, show: false, scene: false, celebrating: false, retry, retrying, retryError };
  const progress: PairingProgressState = { ...base, linkId, derived: !reported, view };
  const show = firstPairing && !done && (stage !== "live" || celebrating);
  return { progress, show, scene: show && stage !== "on-dht" && (!aside.current || taken), celebrating, retry, retrying, retryError };
}

/** The clock, once a second while `running`: for elapsed times that tick on screen. */
export function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}
