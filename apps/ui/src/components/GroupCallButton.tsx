import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { endOtherCalls, otherCallOn, setCallOn } from "@ghostly/react";
import type { GroupView } from "@ghostly/browser/shared/types";
import { useI18n } from "../contexts/I18nContext";
import { useSettings } from "../contexts/SettingsContext";
import { useBackCloses, useBackdropDismiss, useQuestionDialog } from "../hooks/useDismiss";
import { groupCallRelayConfig, NO_CALL_KEY, NO_SEALING, useGroupCall, type GroupCallSeal, type LivekitModule } from "../hooks/useGroupCall";
import { useGroupCallOccupancy } from "../hooks/useGroupCallOccupancy";
import { useGroupCallSupport } from "../hooks/useGroupCallSupport";
import { useGroupCallDevices } from "../hooks/useCallDevices";
import { useHandler } from "../hooks/useHandler";
import { useCallService } from "../lib/callService";
import { useCallOnLockScreen } from "../lib/callUnderLock";
import { askGroupCallPass, groupCallOf, groupCallProblem, passRefreshInMs, passRefused, type GroupCallPass } from "../lib/groupCallPass";
import { focus } from "../lib/connection";
import { askGroupCallKey, canSealCallMedia, groupCallSealed, groupCallSealProblem } from "../lib/groupCallPass";
import { useEngineValue } from "../lib/engineState";
import { working } from "../lib/focus";
import { authorName } from "../lib/groups";
import type { Problem } from "../lib/problemText";
import { InfoButton } from "./layout/Section";
import { GroupCallView } from "./GroupCallView";
import { Notice } from "./ui/Notice";

/** A refresh the node did not answer is asked again this much later, while the pass still holds. */
const REFRESH_RETRY_MS = 30_000;
/** A sealed call's key not yet here for the epoch the group names (its secret on the way) is asked again this often, so many times. */
const KEY_RETRY_MS = 2_000;
const KEY_RETRIES = 15;

/**
 * The group's call nodes (`${groupId} ${sfu}`) this app, while open, was told to join with "Hide my IP from contacts"
 * on: it asks once each, and again for another node the admin names.
 */
const joinedShowingIp = new Set<string>();

/**
 * Join call in the header of a group with a call node (WISP 602): asks the node for a pass, joins its room
 * (`useGroupCall`) and opens the call's window. One call at a time: on a 1:1 call, it asks to end that one first; a
 * 1:1 call answered while this one is on ends it (`callRegistry`). Where this app cannot join a group call (the Linux
 * Desktop, `useGroupCallSupport`), it shows off, with an ⓘ saying where to join from.
 *
 * Before joining, the node is asked whether the group's call is on (`useGroupCallOccupancy`): Join call, labelled in
 * the call's colour, only while someone is in it; a plain phone, Start call, while nobody is. Not known (a node without
 * the route, no answer), it stays Join call as before; in the call it is the call's own button.
 */
export function GroupCallButton({ group, loadLivekit }: { group: GroupView; loadLivekit?: () => Promise<LivekitModule> }) {
  const { t } = useI18n();
  const groupId = group.id;
  const ipShownTo = `${groupId} ${group.call?.sfu ?? ""}`;
  const id = useId();
  const [key] = useState(() => Symbol("group call"));
  /** The pass the room was joined with: it stays while in the room, since a new token would leave and join again. */
  const [joined, setJoined] = useState<GroupCallPass | null>(null);
  /**
   * The newest pass, asked again before it runs out, for joining the same room again while in the call (`newest`).
   * Join call never takes it: each asks the node, which applies what the admin did since (WISP 602 § Moderation).
   */
  const held = useRef<{ pass: GroupCallPass; until: number; sfu: string | undefined } | null>(null);
  const sfu = groupCallOf(group)?.sfu;
  const sfuNow = useRef(sfu);
  sfuNow.current = sfu;
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [askEnd, setAskEnd] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // "Hide my IP from contacts": the call goes through the node's TURN server only, once the person agreed to the node
  // seeing this device's IP; a node that gives no TURN server leaves Join call off.
  const relayOnly = useEngineValue((state) => state?.settings.relayOnly === true);
  const [askIp, setAskIp] = useState(false);
  const [noRelay, setNoRelay] = useState(false);
  const support = useGroupCallSupport();
  // A group whose call is sealed end to end (WISP 602): joined only with its key, never unsealed; a browser that
  // can't seal call media leaves Join call off, and says why.
  const sealed = groupCallSealed(group);
  const [canSeal] = useState(canSealCallMedia);
  const unsealable = sealed && !canSeal;
  const [seal, setSeal] = useState<GroupCallSeal | null>(null);
  // The admin took you out of the call (WISP 602 § Moderation): Join call stays off and says so while the node refuses
  // you a pass. Pressed, it asks the node once more, so an unban lets you back in.
  const [removed, setRemoved] = useState(false);
  const removedProblem: Problem = { tone: "error", title: t("calls.group.removed"), info: t("calls.group.removedInfo") };
  const cannot = !support.supported || (relayOnly && noRelay) || unsealable;
  const blocked = cannot || removed;
  const noRelayProblem: Problem = { tone: "error", title: t("calls.group.noRelay"), info: t("calls.group.noRelayInfo") };
  const noSealingProblem = groupCallSealProblem(NO_SEALING, t)!;
  const unsupported: Problem | null = support.reason === null ? null : { tone: "error", title: support.reason };
  // Hide my IP turned on in the room joins it again: with the newest pass for that room while it holds, as the first
  // may have run out.
  const newest = () => {
    const kept = held.current;
    return kept && kept.pass.url === joined?.url && kept.until > Date.now() ? kept.pass : null;
  };
  const call = useGroupCall({ url: joined?.url ?? "", token: joined?.token ?? "", iceServers: joined?.iceServers, relayOnly, e2ee: sealed ? seal : undefined, newest, loadLivekit });
  /** The group's call key for its newest epoch, before a sealed join; says why when it isn't here. */
  const takeKey = async (): Promise<boolean> => {
    setAsking(true);
    const key = await askGroupCallKey(groupId).catch(() => null).finally(() => setAsking(false));
    setSeal(key);
    if (!key) setProblem(groupCallSealProblem(NO_CALL_KEY, t));
    return !!key;
  };

  useEffect(() => { if (!relayOnly) setNoRelay(false); }, [relayOnly]);

  const hold = (pass: GroupCallPass, from: string | undefined) => { held.current = { pass, until: Date.now() + pass.expiresIn * 1000, sfu: from }; };
  /** The node the room was joined through: the in-call refresh asks only that one. */
  const joinedFrom = useRef<string | undefined>(undefined);
  const enter = (pass: GroupCallPass, from: string | undefined) => {
    // A 1:1 call answered while the pass was asked for: it ends first, as on pressing Join call, and the node is asked again then.
    if (otherCallOn(key)) return setAskEnd(true);
    joinedFrom.current = from;
    if (!relayOnly || groupCallRelayConfig(pass.iceServers).iceServers?.length) return setJoined(pass);
    setNoRelay(true);
    setProblem(noRelayProblem);
  };
  const join = useHandler(async () => {
    setProblem(null);
    if (unsealable) return setProblem(noSealingProblem);
    if (sealed && !(await takeKey())) return;

    setAsking(true);
    try {
      const from = sfu;
      const pass = await askGroupCallPass(groupId);
      setRemoved(false);
      hold(pass, from);
      enter(pass, from);
    } catch (cause) {
      setProblem(removed && passRefused(cause) ? removedProblem : groupCallProblem(cause, t));
    } finally {
      setAsking(false);
    }
  });
  const leave = useHandler(() => {
    setJoined(null);
    void call.leave();
  });
  const go = () => {
    if (otherCallOn(key)) setAskEnd(true);
    else void join();
  };
  // Pressed while in the call (its small window leaves the header in reach): the window opens whole again. Joining
  // anew would take a new pass, so the room was left and joined again in front of everyone.
  const [raised, setRaised] = useState(0);
  const press = () => {
    if (asking) return;
    if (joined) return setRaised((n) => n + 1);
    if (unsupported) return setProblem(problem ? null : unsupported);
    // Removed by the admin, it goes on as a join: the node is asked again, and while it refuses, its reason stays.
    if (cannot) return setProblem(unsealable ? noSealingProblem : noRelayProblem);
    if (relayOnly && !joinedShowingIp.has(ipShownTo)) setAskIp(true);
    else go();
  };
  // Not believed from the node: each tile is named by the group's roster, a key outside it said to be so.
  const inGroup = (identity: string) => group.members.some((m) => m.key === identity);
  const nameOf = (identity: string) => inGroup(identity) ? authorName(group, identity, t) : t("calls.group.notMember", { key: identity.slice(-6) });
  // Only the group's admin moderates its call; the node checks it again on its roster.
  const moderator = group.isAdmin ? { groupId, inGroup } : undefined;

  // The next pass is asked only of the node the room was joined through: another one the admin names meanwhile is
  // asked on the next Join call, after Hide my IP's question for it, never by this refresh on its own.
  useEffect(() => {
    if (!joined) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const from = sfuNow.current;
      if (from !== joinedFrom.current) {
        timer = setTimeout(ask, REFRESH_RETRY_MS);
        return;
      }
      try {
        const pass = await askGroupCallPass(groupId);
        if (!live) return;
        hold(pass, from);
        timer = setTimeout(ask, passRefreshInMs(pass.expiresIn));
      } catch {
        if (live) timer = setTimeout(ask, REFRESH_RETRY_MS);
      }
    };
    timer = setTimeout(ask, passRefreshInMs(joined.expiresIn));
    return () => { live = false; clearTimeout(timer); };
  }, [joined, groupId]);

  // A sealed call follows the group's epoch: each new one's key goes into the room (WISP 602 § End-to-end encryption).
  // The group's view can name the epoch a moment before its secret is here: the key is asked again until it is, and
  // once more when the view says the epoch can be read (`canSend`), however late its secret came after the retries.
  const epoch = group.epoch;
  const readable = group.canSend;
  useEffect(() => {
    if (!joined || !sealed) return;
    let live = true, tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const key = await askGroupCallKey(groupId).catch(() => null);
      if (!live) return;
      if (key) setSeal((had) => (had?.epoch === key.epoch ? had : key));
      if ((!key || (epoch !== undefined && key.epoch < epoch)) && ++tries < KEY_RETRIES) timer = setTimeout(ask, KEY_RETRY_MS);
    };
    void ask();
    return () => { live = false; clearTimeout(timer); };
  }, [joined, sealed, epoch, readable, groupId]);

  // Sealing turned on during the call in a browser that can't seal call media: the call ends with Join call's reason,
  // the unsealed room already left (`useGroupCall` waits for the key out of it, never joining it again unsealed).
  useEffect(() => {
    if (!joined || !unsealable) return;
    leave();
    setProblem(noSealingProblem);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only sealing turned on while in the call ends it
  }, [joined, unsealable]);

  // On the app's calls while in the room: a 1:1 call answered meanwhile ("End and answer") leaves it.
  const on = !!joined && (call.status === "connecting" || call.status === "connected");
  // The speaker, microphone and camera chosen in Settings, followed through the call as a 1:1 call does.
  const devices = useGroupCallDevices(call, on);
  useEffect(() => {
    if (!on) return;
    setCallOn(key, leave);
    return () => setCallOn(key, null);
  }, [on, key, leave]);

  // The Android app keeps the call going out of sight, as a 1:1 call (lib/callService.ts): from the join to the call's
  // end, muted or not, since from the background Android would refuse to start it again. Joined muted (past
  // GROUP_CALL_MUTED_ABOVE people) it held none until the first unmute, and nothing kept the call going out of sight. A start refused
  // before the microphone was allowed (Android 14 and up) is told again once it has been on. No group's name while the
  // app lock is on. Notifications are asked for once the join's own microphone ask is over (Android takes one at a time).
  const { settings } = useSettings();
  const [heard, setHeard] = useState(false);
  useEffect(() => { if (!on) setHeard(false); else if (call.local.mic) setHeard(true); }, [on, call.local.mic]);
  useCallService(on ? { name: group.name || t("group.chat.unnamed"), video: call.local.camera, heard, asking: call.joinAsking } : null, leave,
    settings.lockScreen.enabled && !!settings.lockScreen.passwordHash);

  // While locked, the lock screen shows this call as the group's header names it, its time, and Mute and Leave call
  // through this call's own controls, with no password (WISP 601 § Locked). Its time counts from when it connected; with
  // its path to the node lost, it says Reconnecting in place of the time, as a 1:1 call's does.
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  useEffect(() => {
    if (!on) setConnectedAt(null);
    else if (call.status === "connected") setConnectedAt((at) => at ?? Date.now());
  }, [on, call.status]);
  useCallOnLockScreen(on ? {
    id: groupId, name: group.name || t("group.chat.unnamed"), named: true, photo: group.picture, group: true,
    state: call.status === "connected" ? (call.reconnecting ? "reconnecting" : "connected") : "connecting", startedAt: connectedAt, muted: !call.local.mic,
    mutedByAdmin: !!call.local.byAdmin?.mic, toggleMute: () => void call.toggleMic(), end: leave,
  } : null);

  // The room closed (the node dropped you) or would not take you: the window goes, and a failed join says why. Taken
  // out by the admin, the pass held is dropped (the node bans the key) and Join call says why; pushed out by this
  // profile joining from elsewhere, it says that.
  useEffect(() => {
    if (call.status === "failed") setProblem(groupCallSealProblem(call.error?.message, t, call.error?.cause) ?? groupCallProblem(call.error?.cause ?? call.error?.message, t));
    if (call.status === "left" && call.removedByAdmin) {
      held.current = null;
      setRemoved(true);
      setProblem(removedProblem);
    }
    if (call.status === "left" && call.joinedElsewhere) setProblem({ tone: "error", title: t("calls.group.elsewhere"), info: t("calls.group.elsewhereInfo") });
    if (call.status === "failed" || call.status === "left") setJoined(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the status moving there ends it
  }, [call.status]);

  // Whether the group's call is on, asked of its node while I'm not in it (WISP 602 § Occupancy). Nobody in it: Start
  // call, a plain phone. Someone in it: Join call, saying how many to a hover and a screen reader (never who: the node
  // doesn't say). Not known: Join call, as before the route.
  const occupancy = useGroupCallOccupancy(groupId, group.call, !joined && support.supported);
  const look = joined ? "joined" : !occupancy ? "unknown" : occupancy.count > 0 ? "on" : "off";
  const inCall = look === "on" ? t("calls.group.inCall", { count: occupancy!.count }) : null;
  const label = look === "off" ? t("calls.group.start") : t("calls.group.join");
  const described = [problem && `${id}-problem`, inCall && `${id}-in-call`].filter(Boolean).join(" ") || undefined;

  const canShareScreen = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
  return (
    <div className="relative flex shrink-0 items-center">
      {/* A phone with its label, in the call's colour (as Answer): a camera alone read as "start a video call". The label
          folds away in a header under 640 px, the phone in its pill staying: under it, beside Share link's label, it
          left a long group name 35 px in Portuguese at 540. In forced colors the tint is dropped: its border, see-through until then, keeps the pill, in the room it always
          took, so nothing beside it moves. With nobody in the call, the phone alone, as a 1:1 chat's call button. A thumb's
          44 px on any touch screen (`touch:`), a phone on its side too, as the header's Share and ⋮. */}
      <button ref={button} type="button" onClick={press} {...working(asking)} {...(blocked && { "aria-disabled": true })} data-testid="group-call-join" data-call={look}
        title={inCall ?? label} aria-label={label} aria-describedby={described}
        className={look === "off"
          ? `inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center rounded-full border border-transparent text-text-secondary transition-colors hover:bg-surface-hover hover:text-accent aria-disabled:opacity-40 forced-colors:border-[color:ButtonText] forced-colors:aria-disabled:border-[color:GrayText] touch:min-h-[44px] touch:min-w-[44px] ${focus}`
          : `inline-flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-transparent bg-accent/15 px-[11px] text-sm font-semibold text-accent transition-colors hover:bg-accent/20 hover:text-accent-hover aria-disabled:opacity-40 forced-colors:border-[color:ButtonText] forced-colors:aria-disabled:border-[color:GrayText] touch:min-h-[44px] touch:min-w-[44px] touch:px-[9px] ${focus}`}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
        </svg>
        {look !== "off" && <span className="whitespace-nowrap @max-[640px]/group-head:hidden">{label}</span>}
      </button>
      {inCall && <span id={`${id}-in-call`} hidden data-testid="group-call-in-call">{inCall}</span>}
      {unsupported && <InfoButton open={!!problem} onToggle={press} controls={`${id}-problem`} testId="group-call-unsupported-info" />}
      {/* On a phone Join call is not the header's last button: from its edge the box ran past the screen's side. It
          lies across the width under the header there, as the connection panels do. */}
      {problem && <div id={`${id}-problem`} data-testid="group-call-problem" className="absolute end-0 top-full max-md:fixed max-md:left-[max(0.5rem,env(safe-area-inset-left))] max-md:right-[max(0.5rem,env(safe-area-inset-right))] max-md:top-[calc(3.5rem_+_env(safe-area-inset-top))] max-md:w-auto z-40 mt-2 w-[min(18rem,calc(100vw-1rem))] max-h-[calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))] overflow-y-auto rounded-xl border border-border bg-panel-header p-3 shadow-xl">
        <Notice problem={problem} testId="group-call-problem-notice" />
        <div className="mt-2 flex flex-wrap justify-end gap-2 text-xs">
          <button type="button" onClick={() => { setProblem(null); button.current?.focus(); }} className={`min-h-8 rounded-md px-2 text-text-secondary hover:bg-surface-hover touch:min-h-11 ${focus}`}>{t("common.close")}</button>
          {/* It goes with the box as it asks again: the focus on Join call first, as Close's, or it fell to the page. */}
          {!blocked && <button type="button" onClick={() => { button.current?.focus(); void join(); }} data-testid="group-call-retry" className={`min-h-8 rounded-md px-2 font-semibold text-accent hover:bg-surface-hover touch:min-h-11 ${focus}`}>{t("calls.group.retry")}</button>}
        </div>
      </div>}
      {joined && <GroupCallView call={call} groupName={group.name || t("group.chat.unnamed")} canShareScreen={canShareScreen} nameOf={nameOf} raised={raised} moderator={moderator} connected={call.status === "connected"} devices={devices}
        error={call.error} onToggleMic={() => void call.toggleMic()} onToggleCamera={() => void call.toggleCamera()} onToggleScreen={() => void call.toggleScreen()} onLeave={leave} />}
      {askIp && <HideIpDialog onClose={() => setAskIp(false)} onConfirm={() => { setAskIp(false); joinedShowingIp.add(ipShownTo); go(); }} />}
      {askEnd && <EndOtherCallDialog onClose={() => setAskEnd(false)} onConfirm={() => { setAskEnd(false); endOtherCalls(key); void join(); }} />}
    </div>
  );
}

/** "Join with Hide my IP on?": the group's call server, which its admin chose, sees this device's IP; asked once. */
function HideIpDialog({ onClose, onConfirm }: { onClose(): void; onConfirm(): void }) {
  const { t } = useI18n();
  const id = useId();
  const [info, setInfo] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null), cancel = useRef<HTMLButtonElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useBackCloses(onClose);
  useQuestionDialog(dialog, cancel);
  return createPortal(<dialog ref={dialog} {...backdrop} onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose(); }} aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`}
    data-testid="group-call-hide-ip" className="m-auto w-[calc(100%_-_2rem)] max-w-sm rounded-2xl border border-border bg-sidebar-bg p-5 text-text-primary shadow-2xl backdrop:bg-black/60">
    <h2 id={`${id}-title`} className="text-base font-semibold">{t("calls.group.hideIpTitle")}</h2>
    <div className="mt-2 flex items-start gap-1.5">
      <p id={`${id}-body`} className="m-0 min-w-0 flex-1 text-sm text-text-muted">{t("calls.group.hideIpBody")}</p>
      <InfoButton open={info} onToggle={() => setInfo(!info)} controls={`${id}-info`} testId="group-call-hide-ip-info" className="mt-0.5" />
    </div>
    {info && <p id={`${id}-info`} data-testid="group-call-hide-ip-info-text" className="mt-2 border-s-2 border-border ps-2 text-xs text-text-secondary">{t("calls.group.hideIpInfo")}</p>}
    <div className="mt-5 flex flex-wrap justify-end gap-2">
      <button ref={cancel} onClick={onClose} data-testid="group-call-hide-ip-cancel" className="min-h-11 rounded-lg px-4 text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent">{t("common.cancel")}</button>
      <button onClick={onConfirm} data-testid="group-call-hide-ip-confirm"
        className="min-h-11 rounded-lg px-4 text-sm font-semibold text-accent hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent">{t("calls.group.joinAnyway")}</button>
    </div>
  </dialog>, document.body);
}

/** "End your call?": joining the group's call ends the 1:1 call on now, as answering another call does. */
function EndOtherCallDialog({ onClose, onConfirm }: { onClose(): void; onConfirm(): void }) {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null), cancel = useRef<HTMLButtonElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useBackCloses(onClose);
  useQuestionDialog(dialog, cancel);
  return createPortal(<dialog ref={dialog} {...backdrop} onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose(); }} aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`}
    data-testid="group-call-end-other" className="m-auto w-[calc(100%_-_2rem)] max-w-sm rounded-2xl border border-border bg-sidebar-bg p-5 text-text-primary shadow-2xl backdrop:bg-black/60">
    <h2 id={`${id}-title`} className="text-base font-semibold">{t("calls.group.endOtherTitle")}</h2>
    <p id={`${id}-body`} className="mt-2 text-sm text-text-muted">{t("calls.group.endOtherBody")}</p>
    <div className="mt-5 flex flex-wrap justify-end gap-2">
      <button ref={cancel} onClick={onClose} className="min-h-11 rounded-lg px-4 text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent">{t("common.cancel")}</button>
      <button onClick={onConfirm} data-testid="group-call-end-other-confirm"
        className="min-h-11 rounded-lg px-4 text-sm bg-danger/15 text-danger-ink hover:bg-danger/25 forced-colors:border forced-colors:border-[color:ButtonText] focus-visible:ring-2 focus-visible:ring-danger">{t("calls.group.endAndJoin")}</button>
    </div>
  </dialog>, document.body);
}

// Re-exported so the group-call buttons are found together; the P2P one is wired into a screen in a later change.
export { P2PGroupCallButton } from "./P2PGroupCallButton";
