import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { engine } from "@ghostly/browser/platform/engine";
import type { GroupView } from "@ghostly/browser/shared/types";
import { useI18n } from "../contexts/I18nContext";
import { MAX_P2P_GROUP_CALL_PEERS, useP2PGroupCall, type P2PGroupCallPort } from "../hooks/useP2PGroupCall";
import { useHandler } from "../hooks/useHandler";
import { useToast } from "../hooks/useToast";
import { useEngineValue } from "../lib/engineState";
import type { Problem } from "../lib/problemText";
import { groupCallOf } from "../lib/groupCallPass";
import type { GroupCall } from "../hooks/useGroupCall";
import { authorName, groupPath } from "../lib/groups";
import { P2PGroupCallButton, type CreateP2PGroupCall, type P2PGroupCallGroup, type P2PGroupCallOptions } from "./P2PGroupCallButton";
import { Toast } from "./ui/Toast";

/*
 * A group's call without a call node (WISP 603) outlives its page: the group's header holds a slot
 * (`P2PGroupCallSlot`), and the app (`P2PGroupCallHost`) draws the call's button into it. Another chat opened, the
 * slot goes and the button with its call stays with the app, its window small (`pinned`), until the call is left; the
 * group opened again, the same button goes back into the header. One button, so one call, all the way through.
 */

interface Hosting {
  /** The group on screen, and the place in its header for the button. */
  shown: { groupId: string; slot: HTMLElement } | null;
  /** The groups this device is in a call of. */
  calls: ReadonlySet<string>;
}

let hosting: Hosting = { shown: null, calls: new Set() };
const listeners = new Set<() => void>();
const change = (next: Hosting) => {
  hosting = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function callOn(groupId: string, on: boolean): void {
  if (hosting.calls.has(groupId) === on) return;
  const calls = new Set(hosting.calls);
  if (on) calls.add(groupId);
  else calls.delete(groupId);
  change({ ...hosting, calls });
}

/** Where the group's call button goes in its header; the button itself is the app's (`P2PGroupCallHost`). */
export function P2PGroupCallSlot({ groupId }: { groupId: string }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!slot) return;
    change({ ...hosting, shown: { groupId, slot } });
    return () => {
      if (hosting.shown?.slot === slot) change({ ...hosting, shown: null });
    };
  }, [groupId, slot]);
  return <span ref={setSlot} className="contents" data-testid="p2p-group-call-slot" />;
}

/**
 * The call buttons of groups without a call node (private groups, and communities whose admin named none), for the
 * whole app: the open group's, in its header, and the one of a call this device is in, kept out of sight with its
 * window small while another chat is open.
 */
export function P2PGroupCallHost() {
  const { shown, calls } = useSyncExternalStore(subscribe, () => hosting);
  const ids = useMemo(() => [...new Set([...(shown ? [shown.groupId] : []), ...calls])], [shown, calls]);
  // What the calls read of their groups (`callGroup`), compared by content: a member typing, or a message counted
  // missing, changes the group's state and none of it, so no call is drawn again for it.
  const groups = useEngineValue((state) => ids.flatMap((id) => {
    const group = state?.groups.find((g) => g.id === id);
    return group?.status === "active" && !groupCallOf(group) && group.myKey ? [callGroup(group)] : [];
  }));
  const [holder, setHolder] = useState<HTMLElement | null>(null);
  // Why a call in its small window ended, over the chat or page open now: its button is out of sight and goes with it.
  const { toast, show, dismiss } = useToast();
  const endedAway = useHandler((why: Problem) => show(why.next ?? why.title, why.next ? { title: why.title } : {}));
  return (
    <>
      <div ref={setHolder} hidden data-testid="p2p-group-call-host">
        {holder && groups.map((group) => (
          <Hosted key={group.id} group={group} place={shown?.groupId === group.id ? shown.slot : holder} pinned={shown?.groupId !== group.id} onEndedAway={endedAway} />
        ))}
      </div>
      <Toast toast={toast} onDismiss={dismiss} testId="p2p-group-call-ended" />
    </>
  );
}

/** What `P2PGroupCallButton` and its call read of `group`, and nothing else of it. */
function callGroup(group: GroupView): P2PGroupCallGroup {
  const { id, name, picture, profile, status, myKey, formerNames, p2pCall, hubs } = group;
  return { id, name, picture, profile, status, myKey, formerNames, p2pCall, hubs, members: group.members.map(({ key, me, nick }) => ({ key, me, nick })) };
}

// Drawn again only when its own group, place or window size changes: not for the toast or another group's call.
const Hosted = memo(function Hosted({ group, place, pinned, onEndedAway }: { group: P2PGroupCallGroup; place: HTMLElement; pinned: boolean; onEndedAway(why: Problem): void }) {
  const navigate = useNavigate();
  const { t } = useI18n();
  const [box] = useState(() => {
    const div = document.createElement("div");
    div.style.display = "contents";
    return div;
  });
  // Moved, not drawn again: the button and its call go on as they were.
  useLayoutEffect(() => { place.appendChild(box); }, [place, box]);
  useEffect(() => () => box.remove(), [box]);
  // The session of this page's last join. The engine can serve several pages (the extension's tabs): one that says
  // this side is in the call with another session means another page holds it.
  const [session, setSession] = useState<string | null>(null);
  const createCall = useEngineCall(group, setSession);
  const here = group.p2pCall?.here;
  const occupants = useMemo(() => (group.p2pCall?.occupants ?? []).map((o) => ({ key: o.key, name: authorName(group, o.key, t) })), [group, t]);
  const returnToChat = useCallback(() => navigate(groupPath(group.id)), [navigate, group.id]);
  return createPortal(
    <P2PGroupCallButton group={group} occupants={occupants} full={group.p2pCall?.full} elsewhere={!!here && here.sessionId !== session} createCall={createCall} pinned={pinned}
      onReturnToChat={returnToChat} onEndedAway={onEndedAway} />,
    box,
  );
});

/**
 * The call over the engine (`sendGroupP2PCallPresence`, `sendGroupP2PCallSignal`), asked for on every draw as a hook.
 * The same function, and the same port, until the group as the call reads it, the language or the settings change.
 */
function useEngineCall(group: P2PGroupCallGroup, joining: (sessionId: string) => void): CreateP2PGroupCall {
  const { t } = useI18n();
  /** The call as last drawn, and the session of its last join: a join the engine refused leaves that call. */
  const joined = useRef<{ call: GroupCall | null; session: string | null }>({ call: null, session: null });
  return useCallback((active: boolean, options: P2PGroupCallOptions) => {
    const groupId = group.id, myKey = group.myKey!;
    // eslint-disable-next-line react-hooks/rules-of-hooks -- called on every draw of the button, as a hook
    const port = useMemo((): P2PGroupCallPort => ({
      myKey,
      myName: authorName(group, myKey, t),
      peers: (group.p2pCall?.occupants ?? []).map(({ key, sessionId, mic, camera, screen, screenSound }) => ({ key, name: authorName(group, key, t), sessionId, mic, camera, screen, ...(screenSound && { screenSound }) })),
      sendPresence: (presence) => {
        if (presence.action === "join") {
          joined.current.session = presence.sessionId;
          joining(presence.sessionId);
        }
        void engine.call("sendGroupP2PCallPresence", { groupId, presence }).then((taken) => {
          // The group as the engine shows it now: whether it runs on hubs, where the engine keeps everyone out of the call.
          const shown = engine.state?.groups.find((g) => g.id === groupId);
          const onHubs = !!(shown ? shown.hubs : group.hubs);
          // The engine kept this side out (the call filled meanwhile, or another page is in it, or the group moved onto
          // hubs): the call leaves and says why, as the group's call is now, unless a later join took its place.
          if (taken === false && presence.action === "join" && joined.current.session === presence.sessionId) {
            const now = shown?.p2pCall ?? group.p2pCall;
            const there = now?.here?.sessionId;
            const full = now?.full || (now?.occupants.length ?? 0) >= MAX_P2P_GROUP_CALL_PEERS;
            options.takenOut(there && there !== presence.sessionId ? "elsewhere" : onHubs ? "hubs" : full ? "full" : "refused");
          }
          // A heartbeat refused, the others holding every place: a join that crossed this one took its place (WISP 603).
          // Or another page of this engine is in the call with its own session: the engine started again (the extension's
          // offscreen peer) and that page joined before this one's heartbeat took the place back. Or the group moved
          // onto hubs, and the engine said this side's leave. Here, it goes on unheard.
          const here = group.p2pCall?.here?.sessionId;
          const elsewhere = !!here && here !== presence.sessionId;
          const out = presence.action === "heartbeat" && ((group.p2pCall?.occupants.length ?? 0) >= MAX_P2P_GROUP_CALL_PEERS || elsewhere || onHubs);
          if (taken === false && out && joined.current.session === presence.sessionId) options.takenOut(elsewhere ? "elsewhere" : onHubs ? "hubs" : "full");
        }).catch(() => {});
      },
      // The engine's false (the edge to that member is not up now): the call sends it again later.
      sendSignal: (signal) => engine.call("sendGroupP2PCallSignal", { groupId, signal }).catch(() => false),
      subscribeSignals: (handler) => engine.onGroupP2PCallSignal((id, signal) => { if (id === groupId) handler(signal); }),
      iceServers: options.iceServers,
      relayOnly: options.relayOnly,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- what `createCall` was made with: each change makes a new one, and its port
    }), [group, t, joining, options]);
    // A call on keeps its button in the app while another chat is open.
    // eslint-disable-next-line react-hooks/rules-of-hooks -- called on every draw of the button, as a hook
    useEffect(() => { callOn(groupId, active); return () => callOn(groupId, false); }, [groupId, active]);
    // eslint-disable-next-line react-hooks/rules-of-hooks -- the same
    const running = useP2PGroupCall(active ? port : null);
    // eslint-disable-next-line react-hooks/rules-of-hooks -- the same
    useEffect(() => { joined.current.call = running; });
    return running;
  }, [group, t, joining]);
}
