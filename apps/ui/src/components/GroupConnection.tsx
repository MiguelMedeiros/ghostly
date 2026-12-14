import { useId, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { GroupEdgeView, GroupView } from "@ghostly/browser/shared/types";
import { useOutsideDismiss } from "../hooks/useDismiss";
import { edgeDot, edgeLabel, edgeReconnects, edgeWaits, groupTransports, memberName, othersName, sameNamed } from "../lib/groups";
import { dots, focus, reachDot, type ConnectionKind } from "../lib/connection";
import { ConnectionIcon } from "./ConnectionIcon";
import { useI18n, type Translate } from "../contexts/I18nContext";
import { agoIn } from "../lib/relativeTime";
import { rawError } from "../lib/errorText";
import { problemText, relayCause, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { useOnline } from "../hooks/useOnline";
import { useEngineReconnecting, useEngineValue } from "../lib/engineState";
import { useMinuteClock } from "../hooks/useMinuteClock";
import { useNoLinksHint } from "../hooks/useNoLinksHint";
import { usePanelRoom } from "../hooks/usePanelRoom";
import { useSaidSettled } from "../hooks/useSaidSettled";
import { focusLost, working } from "../lib/focus";

/** Some members reachable, not all: the connected icon with a warning dot. */
type GroupKind = ConnectionKind | "partial";

/**
 * The group's connection, as a 1:1 chat shows its own: an icon in the header whose tooltip sums it up
 * ("2 of 3 reachable"), and a popover with each member's edge — reachable or not, over what, last seen.
 */
export function GroupConnection({ group }: { group: GroupView }) {
  const { t, language } = useI18n();
  // What it shows of the engine's state, compared by content: the whole state drew the group's header on every change.
  const { ghostlyOnline, groupLinks } = useEngineValue(state => ({ ghostlyOnline: state?.settings.online ?? true, groupLinks: state?.transport.groupLinks }));
  // Offline either way: Ghostly's own switch, or a device with no network.
  const deviceOnline = useOnline(), online = ghostlyOnline && deviceOnline;
  const noLinksHint = useNoLinksHint();
  const [shownGroupId, setShownGroupId] = useState(group.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tip, setTip] = useState(false);
  const [busy, setBusy] = useState("");
  // A failed Retry now, and whose: it is over once that member is back by themselves (their edge open, or reached
  // through a hub) or gone from the list, as a chat's failed Reconnect is once the chat is live again. Kept until the
  // next Retry, the popover said "2 of 2 reachable" over the old red alert, read again at each open.
  const [error, setError] = useState(""), [errorFor, setErrorFor] = useState("");
  if (shownGroupId !== group.id) {
    setShownGroupId(group.id);
    setMenuOpen(false);
    setTip(false);
    setBusy("");
    setError("");
    setErrorFor("");
  }
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  usePanelRoom(panel, menuOpen);
  const id = useId();
  const others = group.members.filter(m => !m.me);
  // A community runs on hubs: my app holds an edge to a hub or two (as a hub, to its members and the other hubs), and
  // everyone else is reached through them. So its connection is those edges, not one per member: counted per member, a
  // community of twelve said "1 of 11 reachable" with a warning dot for as long as it worked.
  const community = group.profile === "community";
  const linked = community ? others.filter(m => m.edge) : others;
  // Reachable over an edge of mine, or through a hub (a group past 16 members): as the header line and the dots count it.
  const reachable = linked.filter(m => m.edge?.state === "open" || m.viaHub).length;
  const failedFor = error ? linked.find(m => m.key === errorFor) : undefined;
  if (error && (!failedFor || failedFor.edge?.state === "open" || failedFor.viaHub)) setError("");
  // A member the app is waiting on by itself (the relays' budget, a dropped session) is no failure (lib/groups edgeWaits).
  const failing = linked.some(m => m.edge?.state === "error" && !edgeWaits(m.edge));
  const connecting = linked.some(m => m.edge?.state === "connecting");
  // Edges that were live and dropped, which the app dials again by itself: said as such, not as a button to tap.
  const reconnecting = linked.filter(m => !m.viaHub && edgeReconnects(m.edge)).length;
  // Group links go over WebRTC, or a native transport where one side has none: an app with neither reaches no member,
  // however long it tries. (Ghostly Desktop on Linux has no WebRTC, and runs Iroh and HyperDHT.)
  const noLinks = groupLinks === false && others.length > 0;
  // An extension tab that lost its peer (the Reconnecting notice): the edges it was last told of are stale. The group is
  // said to be on its way until the peer is back.
  const peerLost = useEngineReconnecting();
  const kind: GroupKind = !online ? "offline" : peerLost ? "waiting" : others.length === 0 ? "waiting" : noLinks ? "failure"
    : community ? (reachable > 0 ? "connected" : failing ? "failure" : "waiting")
    : reachable === others.length ? "connected" : reachable > 0 ? "partial" : failing ? "failure" : "waiting";
  const reconnectingLabel = reconnecting > 1 ? t("group.connection.reconnectingTo", { count: reconnecting }) : t("group.connection.reconnecting");
  const label = !online ? t("group.connection.offline") : peerLost ? t("connection.state.connectingDots") : others.length === 0 ? t("group.connection.onlyYou")
    : noLinks ? t("group.connection.noWebrtc")
    : community ? (reachable > 0 ? t("group.connection.community") : failing || !linked.length ? t("group.connection.nobody") : reconnecting ? reconnectingLabel : t("group.connection.communityConnecting"))
    : reachable === 0 ? (reconnecting ? reconnectingLabel : connecting ? t("group.connection.connecting") : t("group.connection.nobody"))
    : reconnecting ? t("group.connection.reachableReconnecting", { reachable, total: others.length, state: reconnectingLabel })
    : t("group.connection.reachable", { reachable, total: others.length });
  // What the live region says: where the group's connection settles (hooks/useSaidSettled). A member whose edge flaps
  // read "1 of 2 reachable", "2 of 2 reachable" at every drop and every return; offline or a failure is said at once.
  const spoken = useSaidSettled(label, kind === "offline" || kind === "failure");
  // The icon breathes while the app reconnects by itself (and only then: a group at rest stays still).
  const pulsing = online && !peerLost && !noLinks &&reconnecting > 0 && !(community && reachable > 0);
  const dot = kind === "partial" ? "bg-amber-500" : dots[kind];
  // Over what the reachable members are live: the icon takes the mark of the transport they share.
  const carried = online && !peerLost ? groupTransports(community ? linked : group.members, t) : undefined;
  const iconKind: ConnectionKind = kind === "partial" ? "connected" : kind;
  const close = () => { setMenuOpen(false); trigger.current?.focus(); };
  useOutsideDismiss(root, menuOpen, () => setMenuOpen(false));
  // Focus gone to a control outside (a Tab past its end): it closes and leaves the focus there, as a chat's panel does.
  // On a phone the popover covers the messages, and the control would be under it. A press on its text moves the focus
  // nowhere, or to what holds it (the page's <main tabIndex={-1}>, App.tsx): it stays.
  const focusLeft = (e: FocusEvent<HTMLDivElement>) => {
    if (!menuOpen || !(e.relatedTarget instanceof Node) || e.currentTarget.contains(e.relatedTarget) || e.relatedTarget.contains(e.currentTarget)) return;
    setMenuOpen(false);
  };
  // The member whose Retry now was pressed: once they are back it goes, and their row takes the focus it had.
  const list = useRef<HTMLUListElement>(null), retried = useRef(""), dial = useRef(0), currentGroupId = useRef(group.id);
  useLayoutEffect(() => {
    if (currentGroupId.current !== group.id) {
      currentGroupId.current = group.id;
      dial.current += 1;
      retried.current = "";
    }
  }, [group.id]);
  const reconnect = async (linkId: string, key: string) => {
    if (busy) return;
    const forGroup = group.id;
    const round = ++dial.current;
    retried.current = key;
    setBusy(linkId); setError(""); setErrorFor(key);
    try {
      await engine.call("connect", { linkId });
    } catch (e) {
      if (dial.current === round && currentGroupId.current === forGroup) {
        setError(e instanceof Error ? rawError(e) || t("group.connection.reconnectFailed") : t("group.connection.reconnectFailed"));
      }
    } finally {
      if (dial.current === round && currentGroupId.current === forGroup) setBusy("");
    }
  };
  useLayoutEffect(() => {
    if (!retried.current) return;
    const row = list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(retried.current)}"]`);
    if (row?.querySelector("[data-testid=group-connection-reconnect]")) return;
    retried.current = "";
    if (focusLost() || !document.activeElement?.isConnected) (row ?? list.current)?.focus();
  });
  // "last seen 5 min ago" moves on with the clock once a minute, not with the engine's states (it draws on what it shows only).
  useMinuteClock(root);
  const now = Date.now();
  return <div ref={root} className="relative shrink-0" data-testid="group-connection" data-open={menuOpen || undefined} onBlur={focusLeft} onKeyDown={e => {
    if (e.key !== "Escape") return;
    if (menuOpen) { e.stopPropagation(); close(); } else if (tip) { e.stopPropagation(); setTip(false); }
  }}>
      <button ref={trigger} type="button" onClick={() => { setTip(false); setMenuOpen(open => !open); }} data-testid="group-connection-options" data-state={kind} data-transport={carried?.transport}
        data-reconnecting={pulsing ? reconnecting : undefined}
        aria-label={t("group.connection.labelWith", { state: label })} aria-describedby={`${id}-tip`} aria-expanded={menuOpen} aria-controls={`${id}-popover`}
        onPointerEnter={e => { if (e.pointerType !== "touch") setTip(true); }} onPointerLeave={() => setTip(false)}
        onFocus={e => { if (e.currentTarget.matches(":focus-visible")) setTip(true); }} onBlur={() => setTip(false)}
        className={`relative flex cursor-pointer items-center justify-center rounded-full p-2 transition-colors touch:h-[44px] touch:w-[44px] touch:p-0 hover:bg-surface-hover ${focus} ${kind === "failure" ? "text-danger" : kind === "offline" ? "text-text-muted hover:text-accent" : "text-text-secondary hover:text-accent"}`}>
        <span className={`flex ${pulsing ? "motion-safe:animate-pulse" : ""}`} data-testid="group-connection-icon">
          <ConnectionIcon kind={iconKind} transport={carried?.transport} size={18} weight={2} />
        </span>
        {dot && <span aria-hidden="true" data-testid="group-connection-dot" className={`pointer-events-none absolute end-1 top-1 h-2 w-2 rounded-full ring-2 ring-panel-header forced-colors:ring-[color:Canvas] touch:end-2 touch:top-2 ${reachDot(dot)} ${kind === "waiting" && (connecting || peerLost) || pulsing ? "motion-safe:animate-pulse" : ""}`} />}
      </button>
      {menuOpen && <div ref={panel} role="dialog" id={`${id}-popover`} aria-label={t("group.connection.label")} className="absolute end-0 top-full max-md:fixed max-md:left-[max(0.5rem,env(safe-area-inset-left))] max-md:right-[max(0.5rem,env(safe-area-inset-right))] max-md:top-[calc(3.5rem_+_env(safe-area-inset-top))] max-md:w-auto z-40 mt-2 w-[min(21rem,calc(100vw-1rem))] max-h-[min(70dvh,var(--panel-room,calc(100dvh_-_4.5rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))))] overflow-y-auto rounded-xl border border-border bg-panel-header p-4 text-xs leading-5 text-text-muted shadow-xl">
        <div className="flex items-center gap-2 font-medium text-text-primary" data-testid="group-connection-state">
          <ConnectionIcon kind={iconKind} transport={carried?.transport} size={16} weight={1.7} />
          <span>{label}</span>
        </div>
        {carried && <p className="mt-0.5 text-[11px]" data-testid="group-connection-transports">{carried.line}</p>}
        {!online && <p className="mt-1 text-[11px]">{t("group.connection.offlineHint")}</p>}
        {online && noLinks && <p className="mt-1 text-[11px]" data-testid="group-connection-no-webrtc">{noLinksHint}</p>}
        <ul ref={list} tabIndex={-1} className="mt-3 space-y-1 focus:outline-none" data-testid="group-connection-members">
          {linked.map(m => {
            // A member reached through a hub is not down: reconnecting my own edge to them would not help.
            const down = m.edge && m.edge.state !== "open" && !m.viaHub;
            return <li key={m.key} data-testid="group-connection-member" data-key={m.key} data-state={m.edge?.state ?? "none"} tabIndex={-1}
              className={`rounded-lg bg-surface-hover px-2.5 py-1.5 focus:outline-none ${focus}`}>
              <div className="flex min-h-8 items-center gap-2">
                <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${reachDot(edgeDot(m))}`} />
                <span className="min-w-0 flex-1">
                  {/* The name a member typed ("You" quoted: it is never me), in its own direction: in Arabic a long English one is cut at its end, not its start. */}
                  <span dir="auto" className="block truncate text-text-primary">{othersName(memberName(m, t, sameNamed(group.members)), t)}</span>
                  <span className="block truncate text-[11px]" data-testid="group-connection-member-status">{edgeLabel(m, now, t, agoIn(language))}</span>
                </span>
                {/* The app reconnects by itself: this only skips the wait, so it stays a quiet secondary action. */}
                {down && online && !noLinks && <button {...working(busy === m.edge!.linkId)} aria-disabled={busy !== "" || undefined} onClick={() => void reconnect(m.edge!.linkId, m.key)} data-testid="group-connection-reconnect"
                  className={`min-h-8 shrink-0 rounded-md px-2 text-text-secondary touch:min-h-11 hover:bg-surface-alt hover:text-accent aria-disabled:opacity-40 ${focus}`}>{busy === m.edge!.linkId ? t("group.connection.trying") : t("group.connection.retryNow")}</button>}
              </div>
              {/* Why, in a few words of the app's language; the engine's own English (relay addresses, codes) stays out of the list. */}
              {/* Why, in a few words of the app's language; the engine's own English (relay addresses, codes) only behind the ⓘ. */}
              {/* In danger's ink: danger's own red read at 3.8:1 on the row's surface-hover in the default dark theme. */}
              {m.edge?.state === "error" && m.edge.error && <div data-testid="group-connection-member-why" data-cause={m.edge.cause ?? "other"} className="mt-0.5">
                <Notice problem={memberProblem(m.edge, t)} testId="group-connection-member-problem" className="text-[11px] leading-4" />
              </div>}
            </li>;
          })}
          {others.length === 0 && <li className="text-[11px]">{t("group.connection.nobodyElse")}</li>}
        </ul>
        {error && <Notice problem={problemText(error, t, "connect")} testId="group-connection-error" className="mt-2" />}
        <p className="mt-3 border-t border-border pt-2 text-[11px]" data-testid="group-connection-note">
          {/* Past 16 members a private group runs on hubs: no longer one direct link per member. */}
          {community ? t("group.connection.communityNote") : group.hubs ? t("group.connection.hubsNote") : t("group.connection.note")}
        </p>
      </div>}
    <span role="tooltip" id={`${id}-tip`} data-testid="group-connection-tooltip" className={`pointer-events-none absolute end-0 top-full z-50 mt-1.5 w-max max-w-[min(16rem,55vw)] rounded-md border border-border bg-surface-alt px-2 py-1 text-[11px] leading-4 text-text-primary shadow-lg motion-safe:transition-opacity ${tip && !menuOpen ? "opacity-100" : "invisible opacity-0"}`}>
      {label}{carried && <span data-testid="group-connection-tooltip-detail" className="mt-0.5 block text-text-secondary">{carried.line}</span>}
    </span>
    <span className="sr-only" aria-live="polite">{spoken}</span>
  </div>;
}

/**
 * Why a member's edge is down, as the list says it: the engine's cause (packages/browser groupEdges.ts) picks the words.
 * The relays holding back and a session dropped are waits the app gets past by itself, never red; anything else is
 * "Couldn't connect", never the engine's English in the line.
 */
function memberProblem(edge: GroupEdgeView, t: Translate): Problem {
  const detail = edge.error;
  if (edge.cause === "relays") {
    const relays = relayCause(detail ?? "");
    const said = problemText(detail ?? "", t);
    return relays ? said : { tone: "error", title: t("errors.problem.relaysUnreachable"), next: t("errors.problem.retrying"), detail };
  }
  if (edge.cause === "session") return { tone: "wait", title: t("errors.problem.sessionDropped"), next: t("errors.problem.retrying"), detail };
  return { tone: "error", title: t("group.member.why.other"), detail };
}
