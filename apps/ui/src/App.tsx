import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { Sidebar } from "./components/Sidebar";
import { ListNotices } from "./components/ListNotices";
import { OfflineBanner } from "./components/OfflineBanner";
import { ReconnectingBanner } from "./components/ReconnectingBanner";
import { MobileTabBar } from "./components/MobileTabBar";
import { InstallSteps } from "./components/InstallApp";
import { P2PGroupCallHost } from "./components/P2PGroupCallHost";
import { TranslateDownloadFailure } from "./components/TranslateDownloadFailure";
import { Chat } from "./pages/Chat";
import { chatRouteSession } from "./lib/url";
import { offerSession } from "./lib/lockedRing";
import { engine } from "@ghostly/browser/platform/engine";
import { bootMark } from "@ghostly/browser/shared/bootMarks";
import { RING_MS } from "@ghostly/react";
import { useIsMobile } from "./hooks/useIsMobile";
import { servicesPlatform } from "./lib/platform";
import { useSettings } from "./contexts/SettingsContext";
import { newSpace } from "@ghostly/browser/backup/storage";
import { useViewportHeight } from "./hooks/useViewportHeight";
import { useEngineNick } from "./hooks/useAvatars";
import { useProfilePeek } from "./hooks/useProfilePeek";
import { guardFileDrops } from "./lib/pastedFiles";
import { useWakeLock } from "./hooks/useWakeLock";
import { useWakeOnReturn } from "./hooks/useWakeOnReturn";
import { useChatRedial } from "./hooks/useChatRedial";
import { useAppCommands } from "./hooks/useAppCommands";
import { useAppBadge } from "./lib/appBadge";
import { useGoneGroups } from "./hooks/useGoneGroups";
import { deviceWakeWords, useWakeTableSync } from "./lib/wakePush";
import { useComputerAwake, useFilesMoving } from "./lib/keepAwake";
import { useStayConnected } from "./lib/stayConnected";
import { useCallOnSync } from "./hooks/useCallOnSync";
import { useI18n } from "./contexts/I18nContext";
import { useAppSessions } from "./lib/apps/running";
import { useGroupDownloadsSync } from "./lib/groupDownloads";
import { NowPlayingBar } from "./components/NowPlayingBar";
import { stopHeld, stopPlayingMessages } from "./lib/nowPlaying";
import { groupRouteId } from "./lib/groups";
import { sessionPeerKey } from "./lib/storage";
import { useEngineValue } from "./lib/engineState";
import { useServiceWindowsHideIp } from "./hooks/useServiceWindowsHideIp";
import { usePresence } from "./hooks/useOwnStatus";
import { useIsLocked } from "./contexts/LockScreenContext";
import { StatusPickerHost } from "./components/StatusPicker";
import { ReconnectedSaid } from "./components/ReconnectedSaid";
import { focusLost, focusOffScreen } from "./lib/focus";
import { focusPassing } from "./components/GroupInvitation";

/**
 * Which chats stay loaded: the one the address points at, and the one on a
 * call. Chats live here rather than in the router because leaving the address
 * of a chat must not unload it mid-call — a WebRTC connection dies with the
 * page that holds it, and so does the polling that would carry the hang-up.
 * The one on a call follows you to Settings as a small window instead.
 */
/**
 * The peer holds items for away contacts in this profile's S3 storage (WISP 404), the one set up under
 * Profile → Backups: whenever that changes, the peer is told, credentials and space alike, and told when
 * it goes. The space is chosen here once, as a backup would choose it.
 */
function useHoldStorageSync() {
  const { settings, updateBackupStorage } = useSettings();
  // The platform object only (it never changes): following its state drew the app's shell, and every chat it holds, on
  // every engine state.
  const platform = servicesPlatform;
  const s3 = settings.backupS3 ? JSON.stringify(settings.backupS3) : null;
  const space = settings.backupSpace;
  useEffect(() => {
    if (!platform) return;
    if (s3 && !space) { updateBackupStorage({ backupSpace: newSpace() }); return; }
    void platform.setHoldStorage(s3 && space ? { s3: JSON.parse(s3), space } : null).catch(() => {});
  }, [platform, s3, space, updateBackupStorage]);
}

/**
 * The peer tells contacts this profile's name (WISP 401 § name and picture), so it must know the name the
 * moment it is set on the Profile page, not only once some chat is opened. Each profile keeps its own.
 */
function useProfileNameSync() {
  const { settings } = useSettings();
  const engineNick = useEngineNick();
  const nick = settings.defaultNickname;
  useEffect(() => {
    if (engineNick !== undefined && engineNick !== nick) void engine.call("updateSettings", { settings: { nick } }).catch(() => {});
  }, [nick, engineNick]);
}

/**
 * The chat or group on screen, as the route says, tells the engine (WISP 902 § Transports): its link keeps this device's
 * native connections. From here, not from each page: a chat kept loaded off screen (on a call, running a mini-app) is
 * the one on screen again when it comes back, after a group or another chat let go of theirs.
 */
function useOnScreenLink(): string | null {
  const { pathname } = useLocation();
  const session = chatRouteSession(pathname);
  const groupId = groupRouteId(pathname);
  // Read again as the state changes: a chat opened for the first time has its link once the engine made it.
  const chatLink = useEngineValue(state => {
    const peerKey = session ? sessionPeerKey(session) : undefined;
    return peerKey ? state?.links.find(l => l.peerPubKeyZ32 === peerKey)?.id : undefined;
  });
  const onScreen = groupId ? `group:${groupId}` : chatLink ?? null;
  const told = useRef<string | null>(null);
  useEffect(() => {
    if (told.current === onScreen) return;
    told.current = onScreen;
    void engine.call("setActiveLink", { linkId: onScreen }).catch(() => {});
  }, [onScreen]);
  useEffect(() => () => {
    if (told.current) void engine.call("setActiveLink", { linkId: null }).catch(() => {});
    told.current = null;
  }, []);
  return onScreen;
}

/** How long a phone's page change waits for the page's title to be drawn (a file asked for on a slow network). */
const PAGE_TITLE_WAIT_MS = 10_000;

/**
 * A phone's page change took the focused control away (`pressed`: a chat's Back, Profile's Identities, with whether it
 * was in the page left): back on the chat list from a chat's or a group's Back, the row of the conversation just left
 * takes the focus (New chat when it has none), as a Settings section's Back gives it to the section's row; so does the
 * browser's or the system's Back (Android's back gesture), which presses nothing: the focus was last somewhere in the
 * conversation, gone with it. From another page, New chat. Any other page, its title (layout/Page.tsx), as a Settings
 * section's opening does. A conversation's other ways home (Leave, Delete, Cancel joining) hand the focus on themselves,
 * past its row that is going (GroupInvitation.tsx `focusPastRow`, waiting for the list to show), and one whose row is
 * gone went by one of them; a chat or a group opened puts it where it wants it (hooks/useOpenedHeading.ts). A page of
 * the menu opened for the first time draws its title once its file is there (components/MenuPage.tsx): watched for
 * until then, unless something took the focus meanwhile. Returns what stops the watch.
 */
function focusOnPhonePage(left: string, shown: string, pressed: LastFocused | null): (() => void) | undefined {
  if (chatRouteSession(shown) || groupRouteId(shown)) return;
  const visible = (el: HTMLElement | null | undefined) => (el && !el.closest("[hidden], [inert]") && (el.checkVisibility?.() ?? true) ? el : null);
  if (shown !== "/") {
    // Not the first one: a chat kept loaded (a call, a mini-app) draws its own, hidden, before the page.
    const title = () => [...document.querySelectorAll<HTMLElement>("main h1[tabindex='-1']")].find((h) => visible(h)) ?? null;
    const now = title();
    if (now) { now.focus({ preventScroll: true }); return; }
    const main = document.querySelector("main");
    if (!main) return;
    const stop = () => { watch.disconnect(); clearTimeout(timer); };
    const watch = new MutationObserver(() => {
      const drawn = title();
      if (!drawn) return;
      stop();
      if (focusOffScreen()) drawn.focus({ preventScroll: true });
    });
    const timer = setTimeout(stop, PAGE_TITLE_WAIT_MS);
    watch.observe(main, { childList: true, subtree: true });
    return stop;
  }
  const chat = chatRouteSession(left), group = groupRouteId(left);
  const row = chat
    ? [...document.querySelectorAll<HTMLElement>("[data-testid='chat-row']")].find(r => r.dataset.chat === chat)?.querySelector<HTMLElement>("[data-testid='chat-row-open']")
    : group ? [...document.querySelectorAll<HTMLElement>("[data-testid='group-row']")].find(r => r.dataset.group === group)?.querySelector<HTMLElement>("[data-testid='group-row-open']") : null;
  const back = pressed?.control.matches("[data-testid='chat-back']") || (pressed?.inPage && row && !focusPassing());
  if ((chat || group) && !back) return;
  const next = visible(row) ?? [...document.querySelectorAll<HTMLElement>("[data-testid='sidebar-new-chat']")].find(n => visible(n));
  next?.focus({ preventScroll: true });
  next?.scrollIntoView?.({ block: "nearest" });
}

/** The control that had the focus last, and whether it was in the open page (`<main>`) then: it may be gone since. */
interface LastFocused {
  control: Element;
  inPage: boolean;
}

function useLoadedChats() {
  const routeSession = chatRouteSession(useLocation().pathname);
  // Every chat on a call or ringing: a second call ringing (or declined) while one is on must not unload the first.
  const [callSessions, setCallSessions] = useState<readonly string[]>([]);
  // A call keeps the screen on (Screen Wake Lock, where there is one), and so does a file on its way: a phone that
  // sleeps stops it.
  const filesMoving = useFilesMoving();
  useWakeLock(callSessions.length > 0 || filesMoving);
  // And the profile on this device: a handoff waits for the call to end.
  useCallOnSync();
  // The call window hangs here instead of inside its chat, which may be off
  // screen. Still within `LockGate`, so the lock reaches it like the rest.
  const [callLayer, setCallLayer] = useState<HTMLElement | null>(null);

  // A call can come in for a chat that is not open: that chat is loaded, off screen, so it rings.
  const [ringSessions, setRingSessions] = useState<readonly string[]>([]);
  useEffect(() => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const off = engine.onCallSignal((linkId, signal) => {
      const session = offerSession(linkId, signal);
      if (!session) return;
      setRingSessions((current) => (current.includes(session) ? current : [...current, session]));
      // It holds itself once it rings (a call keeps its chat loaded). One that does not, a redial held back as missed
      // (QUICK_REDIAL_MS), still rings on the contact's side: the chat keeps it for as long as that rings, from its
      // latest offer, so calling them back rings it here rather than crossing it (`useWebRTC`'s `startCall`).
      clearTimeout(timers.get(session));
      timers.set(session, setTimeout(() => {
        timers.delete(session);
        setRingSessions((current) => current.filter((id) => id !== session));
      }, RING_MS));
    });
    return () => { off(); for (const timer of timers.values()) clearTimeout(timer); };
  }, []);

  const onCallChange = useCallback((sessionId: string, onCall: boolean) => {
    setCallSessions((current) =>
      onCall ? (current.includes(sessionId) ? current : [...current, sessionId]) : current.includes(sessionId) ? current.filter((id) => id !== sessionId) : current);
    if (onCall) setRingSessions((current) => (current.includes(sessionId) ? current.filter((id) => id !== sessionId) : current));
  }, []);

  // A chat with a mini-app running stays loaded too: the app runs in the chat's panel (lib/apps/running.ts).
  const appSessions = useAppSessions();

  // Keyed by session id, in the order they came: a chat never changes places here, so it keeps its call, and the
  // frame of an app in it is never moved (a frame that moves reloads).
  const order = useRef<readonly string[]>([]);
  const loaded = useMemo(() => {
    const wanted = new Set([routeSession, ...callSessions, ...ringSessions, ...appSessions].filter((id): id is string => !!id));
    const kept = order.current.filter((id) => wanted.has(id));
    order.current = [...kept, ...[...wanted].filter((id) => !kept.includes(id))];
    return order.current;
  }, [routeSession, callSessions, ringSessions, appSessions]);

  const render = (visibleClassName: string) => (
    <>
      {loaded.map((id) => (
        <div key={id} className={id === routeSession ? visibleClassName : "hidden"}>
          <Chat
            sessionId={id}
            visible={id === routeSession}
            onCallChange={onCallChange}
            callLayer={callLayer}
          />
        </div>
      ))}
      <div ref={setCallLayer} style={{ display: "contents" }} />
    </>
  );

  return render;
}

export function App() {
  useHoldStorageSync();
  useProfileNameSync();
  // Download automatically in groups, Wi-Fi only: the engine's switch follows the connection (WISP 503).
  useGroupDownloadsSync();
  const isMobile = useIsMobile();
  const { settings } = useSettings();
  const { pathname } = useLocation();
  useViewportHeight();
  // The start-up times (shared/bootMarks.ts): the app's frame, its tabs and the list's place, drawn.
  useEffect(() => bootMark("shell"), []);
  // A file dropped outside a chat never opens in place of the app; a chat takes its own drops.
  useEffect(() => guardFileDrops(), []);
  useWakeOnReturn();
  useAppBadge();
  // A group gone from the list by itself takes its draft, read mark, mute and folder with it.
  useGoneGroups();
  useProfilePeek();
  // Desktop's menu and shortcuts: New Chat, Settings.
  useAppCommands();
  const { t } = useI18n();
  // What a wake-up shows, and which chats it may name (the installed web app; nothing elsewhere).
  useWakeTableSync({ title: "Ghostly", body: t("pwa.wakeNotice"), call: t("pwa.wakeCall"), online: t("pwa.wakeOnlineNotice", { name: "{name}" }), onlineUnnamed: t("pwa.wakeOnlineNoticeUnnamed"), ...deviceWakeWords(t) });
  // Desktop: the computer stays awake for a handoff, while the person keeps it so for a standby (WISP 06), and while a
  // file is on its way.
  useComputerAwake();
  // Android: chats and groups stay connected with the app out of sight, while the person keeps it so.
  useStayConnected();
  // Hide my IP from contacts turned on: the contacts' apps opened with it off close.
  useServiceWindowsHideIp();
  // Whether the person is here, for the contacts who see it (WISP 401 § Presence and status).
  usePresence(useIsLocked());
  const chats = useLoadedChats();
  const onScreen = useOnScreenLink();
  // The chat on screen that is not live keeps dialling by itself: nobody has to press Reconnect for it.
  useChatRedial(onScreen?.startsWith("group:") ? null : onScreen);
  const mainRef = useRef<HTMLElement>(null);
  // A page's own control that opened another page (Back, a Profile tile) went with its page, and the focus fell to the
  // document: the next Tab would start again at the top. The open page takes it, as the skip link gives it. After the
  // pages' own effects (children first), so a page that puts the focus somewhere keeps it there. Not at the start: the
  // first Tab goes to the skip link.
  // On a phone, where the chat or page left stays mounted but hidden a moment with the focus: see `focusOnPhonePage`,
  // which reads the control that had the focus last (the page gone, the focus is on the document).
  const shownPath = useRef(pathname);
  const lastFocused = useRef<LastFocused | null>(null);
  useEffect(() => {
    const focused = (e: FocusEvent) => { lastFocused.current = e.target instanceof Element ? { control: e.target, inPage: !!e.target.closest("main") } : null; };
    document.addEventListener("focusin", focused);
    return () => document.removeEventListener("focusin", focused);
  }, []);
  useEffect(() => {
    const left = shownPath.current;
    if (left === pathname) return;
    shownPath.current = pathname;
    if (!isMobile) { if (focusLost()) mainRef.current?.focus({ preventScroll: true }); }
    else if (focusOffScreen()) return focusOnPhonePage(left, pathname, lastFocused.current);
  }, [pathname, isMobile]);
  // A voice message or audio file playing on away from its chat (lib/nowPlaying.ts) stops with the app itself (the
  // profile closing): after the bubbles' layout cleanups have handed it over.
  useEffect(() => () => stopHeld(), []);
  // And with its message, when that goes from this device (deleted here, or by its sender for everyone), whatever page
  // is open: the engine names the rows that went, of a chat or a group.
  // What a change names, or the ids a whole list says the engine deleted (a removal no page heard), as the chats' mirror reads them.
  useEffect(() => engine.onMessages((linkId, _messages, changes) => {
    const gone = changes ? changes.deleted : engine.deletedIds.get(linkId) ?? [];
    if (gone.length) stopPlayingMessages(gone);
  }), []);

  const inChat = pathname.startsWith("/chat");
  // A group is a conversation too: on a phone it takes the whole screen, without the tab bar.
  const inGroup = pathname.startsWith("/group/");

  if (!isMobile) {
    return (
      <div className="two-pane w-full flex bg-app-bg">
        {/* The first stop of the keys: past the chat list to the open page, however long the list is. A button, not
            a #fragment link: the router lives in the hash. */}
        <button type="button" data-testid="skip-to-content" onClick={() => mainRef.current?.focus()}
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:start-2 focus:z-[60] focus:rounded-lg focus:bg-accent focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-on-accent focus:outline-2 focus:outline-offset-2 focus:outline-accent">
          {t("sidebar.skipToContent")}
        </button>
        {/* The list at the same place as on a phone, before <main>: turned on its side, a phone keeps the list's
            search and its New group and Join dialogs, with what was typed in them. */}
        <div key="list" className="contents">
          <Sidebar />
        </div>
        {/* Keyed as on a phone: a phone turned on its side (or back) keeps the open chat and page mounted, and the
            message field its focus and its keyboard. */}
        {/* Three rows: the list's notices when it is folded to a rail, which has no room for them, and a voice message
            playing on away from its chat (NowPlayingBar), over the open chat or page. A grid rather than a wrapper
            around them, which would load the open chat again when the bar came. */}
        <main key="main" ref={mainRef} tabIndex={-1} className="flex-1 grid grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)] min-w-0 focus:outline-none">
          {settings.chatListCollapsed && <div key="notices" className="row-start-1 flex flex-col min-w-0"><ListNotices /></div>}
          <NowPlayingBar key="playing" className="row-start-2" />
          <Fragment key="chats">{chats("row-start-3 col-start-1 flex flex-col min-w-0 min-h-0")}</Fragment>
          {!inChat && (
            <div key="page" className="row-start-3 col-start-1 flex flex-col min-w-0 min-h-0">
              {/* Shows on a phone only (the list beside the page says it here), but stays in the tree as there: a turn
                  to two panes (or back) keeps the open page mounted. */}
              {!inGroup && <OfflineBanner onPage />}
              {!inGroup && <ReconnectingBanner onPage />}
              <Outlet />
            </div>
          )}
        </main>
        {/* A group's call without a call node goes on with another chat open (as a 1:1 call's chat stays loaded); keyed, a turn to
            two panes (or back) keeps it. */}
        <P2PGroupCallHost key="p2p-calls" />
        <InstallSteps />
        <TranslateDownloadFailure />
        <StatusPickerHost />
        <ReconnectedSaid />
      </div>
    );
  }

  // One screen at a time. The sidebar is the chat list and stays mounted: it is
  // what keeps the sessions polling and the notifications coming.
  const onChatList = pathname === "/";
  // A voice message playing on away from its chat: above the tab bar, or at the top in a chat, which has none.
  const tabs = !inChat && !inGroup;
  return (
    <div className="app-shell w-full flex flex-col bg-app-bg">
      {!tabs && <NowPlayingBar key="playing" className="now-playing-top shrink-0" />}
      {/* Out of <main>, as in two panes, so that a turn to two panes (or back) keeps it mounted. */}
      <div key="list" className={onChatList ? "flex-1 flex min-h-0" : "hidden"}>
        <Sidebar />
      </div>
      {/* On the chat list it holds only what a call puts over it. */}
      <main key="main" className={`${onChatList ? "" : "flex-1 "}flex flex-col min-h-0 min-w-0`}>
        <Fragment key="chats">{chats("flex-1 flex flex-col min-h-0 min-w-0")}</Fragment>
        {!onChatList && !inChat && (
          <div key="page" className="flex-1 flex flex-col min-h-0 min-w-0">
            {/* The list's "Offline" and "Reconnecting…" are hidden with it: a group says them under its own header. */}
            {!inGroup && <OfflineBanner onPage />}
            {!inGroup && <ReconnectingBanner onPage />}
            <Outlet />
          </div>
        )}
      </main>
      {tabs && <NowPlayingBar key="playing" className="shrink-0 border-t" />}
      {tabs && <MobileTabBar />}
      <P2PGroupCallHost key="p2p-calls" />
      <InstallSteps />
      <TranslateDownloadFailure />
      <StatusPickerHost />
      <ReconnectedSaid />
    </div>
  );
}
