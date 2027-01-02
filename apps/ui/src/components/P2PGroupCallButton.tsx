import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { callRtcConfig } from "@ghostly/core";
import { endOtherCalls, otherCallOn, setCallOn } from "@ghostly/react";
import { usableIceServers } from "@ghostly/browser/shared/ice";
import type { GroupMemberView, GroupView } from "@ghostly/browser/shared/types";
import { useI18n } from "../contexts/I18nContext";
import { useSettings } from "../contexts/SettingsContext";
import { useBackCloses, useBackdropDismiss, useQuestionDialog } from "../hooks/useDismiss";
import type { GroupCall } from "../hooks/useGroupCall";
import { useGroupCallSupport } from "../hooks/useGroupCallSupport";
import { useGroupCallDevices } from "../hooks/useCallDevices";
import { useHandler } from "../hooks/useHandler";
import { turnServerSet } from "../lib/callNoPath";
import { useCallService } from "../lib/callService";
import { useCallOnLockScreen } from "../lib/callUnderLock";
import { focus } from "../lib/connection";
import { useEngineValue } from "../lib/engineState";
import { authorName } from "../lib/groups";
import { namesText } from "../lib/listText";
import type { Problem } from "../lib/problemText";
import { InfoButton } from "./layout/Section";
import { GroupCallView } from "./GroupCallView";
import { Notice } from "./ui/Notice";

/** How many people a call with no call node holds (WISP 603): each one's device links to every other one's. */
export const P2P_GROUP_CALL_MAX = 8;

/** How the call's connections are made, from this profile's settings (Settings, Network) as they are at this draw. */
export interface P2PGroupCallOptions {
  /** "Hide my IP from contacts": every connection goes through `iceServers`' TURN servers alone (`iceTransportPolicy: "relay"`). */
  relayOnly: boolean;
  /**
   * The ICE servers to connect with, whole: the apps' STUN servers and the profile's own, or under `relayOnly` the
   * profile's TURN servers alone (never empty then: the call is not joined without one).
   */
  iceServers: RTCIceServer[];
  /**
   * The engine took this side out of the call, or kept its join out: the call is left and says why (`P2PGroupCallOut`),
   * as WISP 603 asks of an app that gives way ("tells its person the call is full"). A person's own Leave says nothing.
   */
  takenOut(why: P2PGroupCallOut): void;
}

/**
 * Why the engine took this side out of the call: `full`, the others hold every place (a join that crossed this one took
 * its place, or the call filled before this join); `elsewhere`, another page of the same engine is in the call (another
 * tab of the extension); `hubs`, the private group runs on hubs now, where the engine keeps everyone out of the call
 * (the engine's `GroupP2PCallRefusal`); `refused`, a join it did not take for another reason (the group's secret not
 * there for a moment).
 */
export type P2PGroupCallOut = "full" | "elsewhere" | "hubs" | "refused";

/**
 * The call itself, asked for on every draw as a hook is: `active` from Join call or Start call until it is left (by
 * Leave call, by another call answered, or by the call ending). It is the same `GroupCall` a call node's room gives
 * (`useGroupCall`), so `GroupCallView` draws either.
 */
export type CreateP2PGroupCall = (active: boolean, options: P2PGroupCallOptions) => GroupCall;

/**
 * What the call reads of its group: who is in it and how each is named (`authorName`), its call, and whether it runs
 * on hubs (no call there yet). Not who is typing, nor each member's `missing`, `online` or edge, which change all
 * through a call and draw nothing in it.
 */
export type P2PGroupCallGroup = Pick<GroupView, "id" | "name" | "picture" | "profile" | "status" | "myKey" | "formerNames" | "p2pCall" | "hubs"> & {
  members: Pick<GroupMemberView, "key" | "me" | "nick">[];
};

export interface P2PGroupCallButtonProps {
  group: P2PGroupCallGroup;
  /** Who is in the group's call now, as the group's own presence says (never a server): Join call says how many. */
  occupants: ReadonlyArray<{ key: string; name: string }>;
  /** The call has no room for another: left out, it is full at `max` people. */
  full?: boolean;
  /**
   * This side is in the call already from another page on the same engine (another tab of the extension): this one
   * says so, off, instead of Join call. Joining here too would only be refused.
   */
  elsewhere?: boolean;
  /** At most this many in the call. */
  max?: number;
  createCall: CreateP2PGroupCall;
  /** The group is off screen: the call rides along in its small window (`GroupCallView`'s `pinned`). */
  pinned?: boolean;
  /** Back to the group from the small window, while `pinned`. */
  onReturnToChat?: () => void;
  /**
   * The call ended by itself while `pinned` (it could not connect, Hide my IP turned on, or the engine took this side
   * out of it): why, said where the person is. The header's notice under the button is out of sight then, and goes
   * with the button once the call is off.
   */
  onEndedAway?: (why: Problem) => void;
}

/**
 * Start call or Join call in the header of a group whose call has no call node: everyone's devices link directly
 * (WISP 603), up to `max` people. Nobody in the call: Start call, a plain phone. Someone in it: Join call (N), in the
 * call's colour, saying who to a hover and a screen reader. Full: Call is full (8/8), off, saying why when pressed.
 * In the call from another tab (one engine serves every tab of the extension): says so, off, and where to go when
 * pressed (its label is hidden in a narrow header).
 *
 * One call at a time, as a node's group call (`GroupCallButton`): on another call it asks to end that one first, and
 * a call answered while this one is on ends it (`callRegistry`). With "Hide my IP from contacts" on, the call goes
 * through the profile's own TURN servers alone; with none set, Join call is off and says where to add one. Everything
 * is read again at each join: the settings, whether the call has room and whether this profile is still in the group.
 */
export function P2PGroupCallButton({ group, occupants, full, elsewhere = false, max = P2P_GROUP_CALL_MAX, createCall, pinned = false, onReturnToChat, onEndedAway }: P2PGroupCallButtonProps) {
  const { t } = useI18n();
  const groupId = group.id;
  const id = useId();
  const [key] = useState(() => Symbol("p2p group call"));
  const [active, setActive] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [askEnd, setAskEnd] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const appSupport = useGroupCallSupport();
  // A private group on hubs (past 16 members, WISP 902 § Hubs): a member keeps edges with its hubs alone, and the
  // call's frames go on edges only, so two members that are not hubs would never see each other in it. Off, saying
  // why, as an app that cannot call; the engine refuses the join there too (`GroupP2PCallRefusal`). A call this side
  // is in when the group moves onto hubs ends, saying why (below).
  const hubsProblem: Problem = { tone: "warning", title: t("calls.group.p2p.hubs"), next: t("calls.group.p2p.hubsInfo") };
  const onHubs: Problem | null = group.hubs && !active && appSupport.supported ? hubsProblem : null;
  // The call ended for it (the group moved onto hubs, or the engine refused this side for it): one notice, whichever
  // of the two came first.
  const hubsEnded: Problem = { ...hubsProblem, title: t("calls.group.p2p.hubsEnded") };
  const support = onHubs ? { supported: false, reason: null } : appSupport;
  const unsupported: Problem | null = onHubs ?? (support.reason === null ? null : { tone: "error", title: support.reason });

  // "Hide my IP from contacts": the call goes through the profile's TURN servers (Settings, Network) and nothing
  // else. Those servers are this profile's own, so nobody else is told this device's IP and nothing is asked first.
  const relayOnly = useEngineValue((state) => state?.settings.relayOnly === true);
  const profileServers = useEngineValue((state) => state?.settings.iceServers);
  // Why the engine took this side out (`P2PGroupCallOut`), until the call is left for it (below).
  const [out, setOut] = useState<P2PGroupCallOut | null>(null);
  const options = useMemo<P2PGroupCallOptions>(
    () => ({ relayOnly, iceServers: callRtcConfig(usableIceServers(profileServers), { relayOnly }).iceServers ?? [], takenOut: setOut }),
    [relayOnly, profileServers],
  );
  const noTurn = relayOnly && options.iceServers.length === 0;
  const noTurnProblem: Problem = { tone: "error", title: t("calls.group.noRelay"), next: t("calls.group.p2p.noTurnInfo") };
  // Whether the call on now was joined with Hide my IP on: one joined with it off made connections with this device's
  // own addresses, which turning it on cannot take back.
  const joinedRelayOnly = useRef(false);

  const count = occupants.length;
  const isFull = full ?? count >= max;
  const fullProblem: Problem = { tone: "warning", title: t("calls.group.p2p.full", { n: count, max }), next: t("calls.group.p2p.fullInfo") };
  const member = group.status === "active";
  // In the call from another tab: nothing to join here (the engine would keep this tab's session out).
  const away = elsewhere && !active;
  const awayProblem: Problem = { tone: "warning", title: t("calls.group.p2p.otherTabTitle"), next: t("calls.group.p2p.otherTabInfo") };
  const blocked = !member || !support.supported || noTurn || away || (!active && isFull);

  const call = createCall(active, options);

  const leave = useHandler(() => {
    setActive(false);
    void call.leave();
  });
  // Whatever was asked before (another call's question, the info): the join goes by the settings and the call as
  // they are now, and joins nothing they would not let in.
  const join = useHandler(() => {
    setProblem(null);
    if (!member || away) return;
    if (unsupported) return setProblem(unsupported);
    if (noTurn) return setProblem(noTurnProblem);
    if (isFull) return setProblem(fullProblem);
    if (otherCallOn(key)) return setAskEnd(true);
    joinedRelayOnly.current = relayOnly;
    setActive(true);
  });
  // Pressed while in the call (its small window leaves the header in reach): the window opens whole again.
  const [raised, setRaised] = useState(0);
  const press = () => {
    if (active) return setRaised((n) => n + 1);
    if (away) return setProblem(problem ? null : awayProblem);
    if (unsupported) return setProblem(problem ? null : unsupported);
    if (noTurn) return setProblem(problem ? null : noTurnProblem);
    if (isFull) return setProblem(problem ? null : fullProblem);
    join();
  };

  // The other tab left the call (as its notice asked): what the notice said is no longer true, so it goes.
  useEffect(() => {
    if (!away) setProblem((p) => (p?.title === awayProblem.title ? null : p));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only `away` ending closes it
  }, [away]);

  // Why the call ended by itself: under the button, or with its group off screen, where the person is (`onEndedAway`).
  const ended = (why: Problem) => {
    if (pinned && onEndedAway) onEndedAway(why);
    else setProblem(why);
  };

  // Hide my IP turned on during a call joined without it (TURN server or not), or with no TURN server left, or this
  // profile out of the group: the call is left at once, never going on direct or after leaving the group. Joined again,
  // it goes through the TURN server alone, as a 1:1 call does (`relayOnlyNow`).
  useEffect(() => {
    if (!active) return;
    if (noTurn) {
      leave();
      ended(noTurnProblem);
    } else if (relayOnly && !joinedRelayOnly.current) {
      leave();
      ended({ tone: "error", title: t("calls.group.p2p.relayOnlyNow"), next: t("calls.group.p2p.relayOnlyNowNext") });
    } else if (!member) leave();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only what lets this device in changing ends the call
  }, [active, noTurn, relayOnly, member]);

  // The group moved onto hubs during the call: its frames no longer reach the members this device has no edge with, and
  // the engine says this side's leave at its next heartbeat. The call ends at once, saying why, rather than fall apart.
  const movedOntoHubs = !!group.hubs;
  useEffect(() => {
    if (!active || !movedOntoHubs) return;
    leave();
    ended(hubsEnded);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the group moving onto hubs ends it
  }, [active, movedOntoHubs]);

  // The call ended by itself (left from elsewhere) or could not connect: the window goes, and a failed one says so,
  // with the next step a 1:1 call's note gives (`CallNoPathNotice`): a TURN server, or a look at the one set.
  useEffect(() => {
    if (!active) return;
    if (call.status === "failed") ended({ tone: "error", title: t("calls.noPath"), next: t(turnServerSet(profileServers) ? "calls.noPathTurnSet" : "calls.noPathNext") });
    if (call.status === "failed" || call.status === "left") setActive(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the status moving there ends it
  }, [call.status]);

  // The engine took this side out: the call is left, and says why as one that could not connect does. Full, it says
  // every place is taken (the others hold them), whatever this draw counts yet. A person's own Leave says nothing.
  useEffect(() => {
    if (!out) return;
    setOut(null);
    if (!active) return;
    leave();
    ended(out === "elsewhere" ? awayProblem : out === "full" ? { ...fullProblem, title: t("calls.group.p2p.full", { n: max, max }) }
      : out === "hubs" ? hubsEnded : { tone: "warning", title: t("calls.group.p2p.refused"), next: t("calls.group.p2p.refusedInfo") });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the engine's word ends it
  }, [out]);

  // On the app's calls from the join to the leave: a call answered meanwhile ("End and answer") leaves this one.
  useEffect(() => {
    if (!active) return;
    setCallOn(key, leave);
    return () => setCallOn(key, null);
  }, [active, key, leave]);

  const on = active && (call.status === "connecting" || call.status === "connected");
  // The speaker, microphone and camera chosen in Settings, followed through the call as a 1:1 call does.
  const devices = useGroupCallDevices(call, on);
  const groupName = group.name || t("group.chat.unnamed");

  // Kept going out of sight on Android, and shown on the lock screen with Mute and Leave call, as a node's group call.
  const { settings } = useSettings();
  const [heard, setHeard] = useState(false);
  useEffect(() => { if (!on) setHeard(false); else if (call.local.mic) setHeard(true); }, [on, call.local.mic]);
  useCallService(on ? { name: groupName, video: call.local.camera, heard, asking: call.joinAsking } : null, leave,
    settings.lockScreen.enabled && !!settings.lockScreen.passwordHash);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  useEffect(() => {
    if (!on) setConnectedAt(null);
    else if (call.status === "connected") setConnectedAt((at) => at ?? Date.now());
  }, [on, call.status]);
  useCallOnLockScreen(on ? {
    id: groupId, name: groupName, named: true, photo: group.picture, group: true,
    state: call.status === "connected" ? "connected" : "connecting", startedAt: connectedAt, muted: !call.local.mic,
    mutedByAdmin: false, toggleMute: () => void call.toggleMic(), end: leave,
  } : null);

  // Each tile is named by the group's roster, a key outside it said to be so.
  const nameOf = useCallback((identity: string) => group.members.some((m) => m.key === identity)
    ? authorName(group, identity, t) : t("calls.group.notMember", { key: identity.slice(-6) }), [group, t]);
  // The window is drawn again only when what it shows changes (`GroupCallView` is memoized): its buttons keep one
  // function each, which acts on the call as it is when pressed.
  const toggleMic = useHandler(() => void call.toggleMic());
  const toggleCamera = useHandler(() => void call.toggleCamera());
  const toggleScreen = useHandler(() => void call.toggleScreen());

  const look = active ? "joined" : away ? "elsewhere" : isFull ? "full" : count > 0 ? "on" : "off";
  const label = look === "off" ? t("calls.group.start") : look === "on" ? t("calls.group.p2p.joinCount", { n: count })
    : look === "full" ? t("calls.group.p2p.full", { n: count, max }) : look === "elsewhere" ? t("calls.group.p2p.otherTab") : t("calls.group.join");
  const who = look === "on" || look === "full" || (look === "elsewhere" && count > 0) ? t("calls.group.p2p.inCallNames", { names: namesText(occupants.map((o) => o.name), t) }) : null;
  const described = [problem && `${id}-problem`, who && `${id}-in-call`].filter(Boolean).join(" ") || undefined;
  const canShareScreen = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";

  return (
    <div className="relative flex shrink-0 items-center">
      {/* A thumb's 44 px on any touch screen (`touch:`), a phone on its side too, as the header's Share and ⋮. */}
      <button ref={button} type="button" onClick={press} {...(blocked && { "aria-disabled": true })} data-testid="p2p-group-call-join" data-call={look}
        title={who ?? label} aria-label={label} aria-describedby={described}
        className={look === "off"
          ? `inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center rounded-full border border-transparent text-text-secondary transition-colors hover:bg-surface-hover hover:text-accent aria-disabled:opacity-40 forced-colors:border-[color:ButtonText] forced-colors:aria-disabled:border-[color:GrayText] touch:min-h-[44px] touch:min-w-[44px] ${focus}`
          : `inline-flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-transparent bg-accent/15 px-[11px] text-sm font-semibold text-accent transition-colors hover:bg-accent/20 hover:text-accent-hover aria-disabled:opacity-40 forced-colors:border-[color:ButtonText] forced-colors:aria-disabled:border-[color:GrayText] touch:min-h-[44px] touch:min-w-[44px] touch:px-[9px] ${focus}`}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
        </svg>
        {look !== "off" && <span className="whitespace-nowrap @max-[640px]/group-head:hidden">{label}</span>}
      </button>
      {who && <span id={`${id}-in-call`} hidden data-testid="p2p-group-call-in-call">{who}</span>}
      {(unsupported || noTurn) && !active && <InfoButton open={!!problem} onToggle={press} controls={`${id}-problem`} testId="p2p-group-call-info" />}
      {/* Why, read out as it appears (the call taken out, Call is full pressed): the notice goes into a polite live
          region that is there, empty, before it, as a screen reader hears only what changes in one it already knows.
          Its Close and Try again stay out of it. Empty, nothing is drawn. */}
      <div id={`${id}-problem`} data-testid={problem ? "p2p-group-call-problem" : undefined} className={problem ? "absolute end-0 top-full max-md:fixed max-md:left-[max(0.5rem,env(safe-area-inset-left))] max-md:right-[max(0.5rem,env(safe-area-inset-right))] max-md:top-[calc(3.5rem_+_env(safe-area-inset-top))] max-md:w-auto z-40 mt-2 w-[min(18rem,calc(100vw-1rem))] max-h-[calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))] overflow-y-auto rounded-xl border border-border bg-panel-header p-3 shadow-xl" : undefined}>
        <div role="status" data-testid="p2p-group-call-said">{problem && <Notice problem={problem} testId="p2p-group-call-problem-notice" />}</div>
        {problem && <div className="mt-2 flex flex-wrap justify-end gap-2 text-xs">
          <button type="button" onClick={() => { setProblem(null); button.current?.focus(); }} className={`min-h-8 rounded-md px-2 text-text-secondary hover:bg-surface-hover touch:min-h-11 ${focus}`}>{t("common.close")}</button>
          {!blocked && <button type="button" onClick={() => { button.current?.focus(); join(); }} data-testid="p2p-group-call-retry" className={`min-h-8 rounded-md px-2 font-semibold text-accent hover:bg-surface-hover touch:min-h-11 ${focus}`}>{t("calls.group.retry")}</button>}
        </div>}
      </div>
      {active && <GroupCallView call={call} groupName={groupName} canShareScreen={canShareScreen} nameOf={nameOf} raised={raised} connected={call.status === "connected"} devices={devices} info={t("calls.group.p2p.info", { max })}
        error={call.error?.action === "join" ? null : call.error} pinned={pinned} onReturnToChat={onReturnToChat}
        onToggleMic={toggleMic} onToggleCamera={toggleCamera} onToggleScreen={toggleScreen} onLeave={leave} />}
      {askEnd && <EndOtherCallDialog onClose={() => setAskEnd(false)} onConfirm={() => { setAskEnd(false); endOtherCalls(key); join(); }} />}
    </div>
  );
}

/** "End your call?": joining the group's call ends the call on now, as answering another call does. */
function EndOtherCallDialog({ onClose, onConfirm }: { onClose(): void; onConfirm(): void }) {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null), cancel = useRef<HTMLButtonElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useBackCloses(onClose);
  useQuestionDialog(dialog, cancel);
  return createPortal(<dialog ref={dialog} {...backdrop} onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose(); }} aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`}
    data-testid="p2p-group-call-end-other" className="m-auto w-[calc(100%_-_2rem)] max-w-sm rounded-2xl border border-border bg-sidebar-bg p-5 text-text-primary shadow-2xl backdrop:bg-black/60">
    <h2 id={`${id}-title`} className="text-base font-semibold">{t("calls.group.endOtherTitle")}</h2>
    <p id={`${id}-body`} className="mt-2 text-sm text-text-muted">{t("calls.group.endOtherBody")}</p>
    <div className="mt-5 flex flex-wrap justify-end gap-2">
      <button ref={cancel} onClick={onClose} data-testid="p2p-group-call-end-other-cancel" className="min-h-11 rounded-lg px-4 text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent">{t("common.cancel")}</button>
      <button onClick={onConfirm} data-testid="p2p-group-call-end-other-confirm"
        className="min-h-11 rounded-lg px-4 text-sm bg-danger/15 text-danger-ink hover:bg-danger/25 forced-colors:border forced-colors:border-[color:ButtonText] focus-visible:ring-2 focus-visible:ring-danger">{t("calls.group.endAndJoin")}</button>
    </div>
  </dialog>, document.body);
}
