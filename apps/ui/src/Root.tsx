import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { HashRouter, Routes, Route, Navigate, useLocation, useNavigate } from "react-router-dom";
import { AttentionFeedback } from "./components/AttentionFeedback";
import { NameStep } from "./components/NameStep";
import { OpenFailureNotice } from "./components/OpenFailureNotice";
import { App } from "./App";
import { Home } from "./pages/Home";
import { GroupChat } from "./pages/GroupChat";
import { SharePicker } from "./pages/SharePicker";
import { SettingsProvider } from "./contexts/SettingsContext";
import { ThemeProvider } from "./contexts/ThemeContext";
import { I18nProvider } from "./contexts/I18nContext";
import { LockScreenProvider, useLockScreen } from "./contexts/LockScreenContext";
import { UpdateProvider } from "./contexts/UpdateContext";
import { LockScreen } from "./components/LockScreen";
import { ProfileSwitchSplash } from "./components/ProfileSwitchSplash";
import { PreUnlockRing } from "./components/PreUnlockRing";
import { LINK_CHATS_WAITING, NO_ROOM_FOR_CHAT, ensureSession, linkChatsWaiting, loadSession, type SessionKeys } from "./lib/storage";
import { useI18n, useT } from "./contexts/I18nContext";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { menuPage } from "./components/MenuPage";
import { ProfileGate } from "./components/ProfileUnavailable";
import { DeviceStandby } from "./components/DeviceStandby";
import { LimitedStartGate, useLimited } from "./components/devices/LimitedStart";
import { useDeviceGate } from "./hooks/useDeviceGate";
import { useViewportHeight } from "./hooks/useViewportHeight";
import { JoinHost } from "./components/devices/JoinHost";
import { AddDeviceHost } from "./components/devices/AddDeviceHost";
import { isDeviceCode, offerDeviceLink, readDeviceLink, takeDeviceLinkFromAddress } from "./lib/devices";
import { INVITE_REFUSAL_MESSAGE, chatPath, chatRouteSession, classifyInvite, decodePart, inviteRouteCode, protocolLinkCode, readInvite, undoubledRoute } from "./lib/url";
import { onJoinNotice, showJoinNotice, type JoinNoticeDetail } from "./lib/joinNotice";
import { onChatNotStored, reportChatNotStored } from "./lib/chatNotStored";
import { LINK_GROUPS_WAITING, groupPath, linkGroupId, linkGroupsWaiting } from "./lib/groups";
import { useEngineValue } from "./lib/engineState";
import { engine } from "@ghostly/browser/platform/engine";
import { trimEndOf } from "@ghostly/core";
import { useAnchorHome, useAppNavigation } from "./hooks/useAppNavigation";
import { modalOpen } from "./hooks/useAppCommands";
import { composingKey } from "./hooks/useComposition";
import { problemText, type Problem } from "./lib/problemText";
import { Notice } from "./components/ui/Notice";
import { watchWindowAway } from "./lib/windowAway";
import { watchAppInSight } from "./lib/appInSight";
import { guardContextMenu } from "./lib/contextMenu";
import { linkInAddress } from "./lib/otherTabLink";
import { isDesktopApp } from "./lib/externalLink";
import { assertPlatformHostRegistered } from "./lib/platformHost";
import "./index.css";

// The pages of the menu, each loaded the first time it is opened (components/MenuPage.tsx).
const Settings = menuPage(() => import("./pages/Settings").then((m) => m.Settings));
const Services = menuPage(() => import("./pages/Services").then((m) => m.Services));
const Profile = menuPage(() => import("./pages/Profile").then((m) => m.Profile));
const Identities = menuPage(() => import("./pages/Identities").then((m) => m.Identities));
const Apps = menuPage(() => import("./pages/Apps").then((m) => m.Apps));
const Tasks = menuPage(() => import("./pages/Tasks").then((m) => m.Tasks));
const Saved = menuPage(() => import("./pages/Saved").then((m) => m.Saved));
const Wallet = menuPage(() => import("./pages/Wallet").then((m) => m.Wallet));

/**
 * A device code's link that names the profile, `#<profile>#ghostly1z…` (WISP 06 § Adding a device), as the router reads
 * it when the address changes while the app is open: the name as the path, the code as its hash. Null for anything else.
 */
function namedDeviceLink(pathname: string, hash: string): string | null {
  const named = `#${pathname.replace(/^\//, "")}${trimEndOf(hash, "/")}`;
  const link = readDeviceLink(named);
  return link.profile && /^ghostly1/i.test(link.code) && isDeviceCode(link.code) ? named : null;
}

/**
 * A link one intake took (`invite`: an invite's or a device code's, `group`: a group's), good or refused: it answers
 * for itself, so the other intake's refusal, kept until closed, goes. Left there, it would read as the refusal of the
 * chat or group that opened, or sit over the new refusal (they share the top notice's place) and hide it.
 */
type LinkKind = "invite" | "group";
const linksTaken = new EventTarget();
const linkTaken = (kind: LinkKind) => linksTaken.dispatchEvent(new Event(kind));
function useOtherLink(kind: LinkKind, drop: () => void) {
  useEffect(() => {
    const other = kind === "invite" ? "group" : "invite";
    linksTaken.addEventListener(other, drop);
    return () => linksTaken.removeEventListener(other, drop);
  }, [kind, drop]);
}

/**
 * An invite link, or a chat address from before chats were routed by session
 * id, carries the chat's keys. They leave the address at once, so they stay
 * out of the history: the address must not wait for the password. The chat
 * itself is made once the lock is passed and a limited start's question answered, as a group's link is joined, and
 * only while few link-made chats still wait for an answer (`LINK_CHATS_WAITING`). A link it refuses is said then too,
 * not under the lock screen, and the notice stays until closed (`ClosableTopNotice`), as a group link's refusal does,
 * or until a link it takes comes next.
 */
function ChatLinkIntake() {
  const { pathname, hash } = useLocation();
  const navigate = useNavigate();
  const { t } = useI18n();
  // "Can't check which device is active" asks first: the answer may make this copy a standby, which must stay as it
  // is, so the invite waits as it does under the lock (in memory: Try again starts the app again without it).
  const { isLocked } = useLockScreen();
  const asking = useLimited() === "ask";
  const waits = isLocked || asking;
  const locked = useRef(waits);
  locked.current = waits;
  /**
   * The invites links brought while locked or asking, oldest first, each once, kept in memory only: as many new chats'
   * as links may make (`LINK_CHATS_WAITING`), each made in turn after, and any to chats already here. One past them is
   * refused, said after the unlock.
   */
  const held = useRef<SessionKeys[]>([]);
  const [heldCount, setHeldCount] = useState(0);
  const [invalid, setInvalid] = useState<(typeof INVITE_REFUSAL_MESSAGE)[keyof typeof INVITE_REFUSAL_MESSAGE] | "join.invalid" | "join.tooManyLinks" | "join.chatGone" | null>(null);

  const open = useCallback((keys: SessionKeys) => {
    // This profile's own invite opens the chat that owns it, never a second one; one already joined by opens its chat.
    const outcome = classifyInvite(keys);
    let sessionId: string | null;
    if (outcome.kind === "own") { sessionId = outcome.sessionId; showJoinNotice("join.own", sessionId); }
    else if (outcome.kind === "new" && linkChatsWaiting() >= LINK_CHATS_WAITING) {
      setInvalid("join.tooManyLinks");
      navigate("/", { replace: true });
      return;
    } else {
      try { sessionId = ensureSession(keys, { viaLink: true }); } catch (cause) {
        // A good invite the storage has no room for: said as that, never as a bad invite.
        if (cause instanceof Error && cause.message === NO_ROOM_FOR_CHAT) { reportChatNotStored(cause); navigate("/", { replace: true }); return; }
        sessionId = null;
      }
      if (sessionId && outcome.kind === "joined") showJoinNotice("join.alreadyIn", sessionId);
    }
    if (!sessionId) {
      setInvalid("join.invalid");
      navigate("/", { replace: true });
      return;
    }
    window.dispatchEvent(new Event("session-updated"));
    navigate(chatPath(sessionId), { replace: true });
  }, [navigate]);

  // An effect, not a layout effect: the router starts listening in its own layout effect, after this
  // one's, and would miss a navigation made before it (an invite link opened in a new tab).
  useEffect(() => {
    // A device code's link that names the profile, opened while the app was open already: the join host takes it.
    const named = namedDeviceLink(pathname, hash);
    if (named) { if (!held.current.length) setInvalid(null); linkTaken("invite"); offerDeviceLink(named); navigate("/", { replace: true }); return; }
    const rest = inviteRouteCode(pathname);
    if (!rest) return;
    // A device code opened while the app was open already (the address changed, no new page): the join host takes it.
    // While invites wait for the unlock, it leaves a refusal made among them (one past the limit) to be said after it.
    if (isDeviceCode(rest)) { if (!held.current.length) setInvalid(null); linkTaken("invite"); offerDeviceLink(rest); navigate("/", { replace: true }); return; }
    const reading = readInvite(rest);
    if (reading.ok) {
      // A good link answers for itself: an earlier link's refusal, kept until closed, would read as this one's. Under the
      // lock only a link it holds does: one held already, or refused past the limit, leaves a refusal not yet said.
      linkTaken("invite");
      if (!locked.current) { setInvalid(null); open(reading.keys); return; }
      // A link to a chat already here (joined, or this profile's own invite) takes no place among them, as after the
      // unlock: it makes no chat. Only a link that takes a place clears a refusal: one to a chat here, past a refused
      // one, leaves it said.
      const list = held.current;
      const keys = reading.keys;
      if (!list.some((k) => k.seedB64 === keys.seedB64 && k.peerPubKeyB64 === keys.peerPubKeyB64)) {
        const room = list.filter((k) => classifyInvite(k).kind === "new").length < LINK_CHATS_WAITING;
        if (room || classifyInvite(keys).kind !== "new") { if (room) setInvalid(null); list.push(keys); }
        else setInvalid("join.tooManyLinks");
      }
      setHeldCount(list.length);
      navigate("/", { replace: true });
      return;
    }
    // Read as the router reads it (a trailing slash too): one address, one answer.
    const session = chatRouteSession(pathname);
    const chatAddress = session !== null;
    if (chatAddress && loadSession(session)) return; // an ordinary chat address
    // Whatever it was, it leaves the address bar and the history: it may hold a key. The address of a chat no longer
    // on this device (a bookmark, a link kept from before it was deleted) says so, as a group's does, not "not an invite".
    setInvalid(chatAddress && reading.reason === "not-ghostly" ? "join.chatGone" : INVITE_REFUSAL_MESSAGE[reading.reason]);
    linkTaken("invite");
    navigate("/", { replace: true });
  }, [pathname, hash, navigate, open]);
  // While invites wait for the unlock, a refusal made among them (one past the limit) is said after it, whatever came next.
  useOtherLink("invite", useCallback(() => { if (!held.current.length) setInvalid(null); }, []));

  useEffect(() => {
    if (!heldCount || waits) return;
    const list = held.current.splice(0);
    setHeldCount(0);
    for (const keys of list) open(keys);
  }, [heldCount, waits, open]);

  // Kept until closed, and said only once the lock is passed and the question answered: under the lock screen nobody
  // can read it, and a refusal that went before the unlock left the link looking as if it did nothing.
  return invalid && !waits
    ? <ClosableTopNotice problem={{ tone: "error", title: t(invalid) }} testId="invite-link-invalid" onClose={() => setInvalid(null)} />
    : null;
}

/**
 * "You're already in this chat", or "This is your own invite" from a link: said over the chat it opened, for a moment,
 * and only while that chat is shown. Links held under the lock open one after the other, and a group's link answers
 * later: an earlier one's notice would sit over the chat or group the app lands on.
 */
function JoinNotice() {
  const { t } = useI18n();
  const [notice, setNotice] = useState<JoinNoticeDetail | null>(null);
  const shown = chatRouteSession(useLocation().pathname);
  useEffect(() => onJoinNotice(setNotice), []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  return notice && notice.sessionId === shown ? (
    <div role="status" data-testid="join-notice" onClick={() => setNotice(null)}
      className="top-notice rounded-lg border border-border bg-panel-header px-4 py-2 text-sm text-text-primary shadow-xl cursor-pointer">
      {t(notice.key)}
    </div>
  ) : null;
}

/**
 * A top notice there until closed: by its ×, by Escape, or by a tap on its words (not on its ⓘ, Copy or the details
 * they open). It sits over the sidebar's header, so it closes as the app's other top notices do. An Escape something
 * else answered (a menu, a popover, a dialog over it) is not its own. The focus goes back where it was when it came (the New that could
 * not make a chat) when it was on the notice or nowhere, not to the page; one in a field or a menu stays there.
 */
function ClosableTopNotice({ problem, testId, onClose }: { problem: Problem; testId: string; onClose: () => void }) {
  const t = useT();
  const [back] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const root = useRef<HTMLDivElement>(null);
  const close = useRef(() => {});
  close.current = () => {
    const active = document.activeElement;
    const lost = !active || active === document.body || !!root.current?.contains(active);
    onClose();
    if (lost && back && back !== document.body && back.isConnected) back.focus();
  };
  useEffect(() => {
    // Decided once the Escape has gone everywhere: one a menu, a field or a choice of messages spent is not its own,
    // though their listeners came after this one (the window's run in the order they were added). Nor is one pressed in
    // a modal dialog: a <dialog> closes on the key's default action without cancelling it, and is gone by the timeout.
    // Nor one that only dropped an input method's candidate in a field: the field leaves that key alone, uncancelled.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || composingKey(e, null) || modalOpen()) return;
      clearTimeout(timer);
      timer = setTimeout(() => { if (!e.defaultPrevented) close.current(); });
    };
    window.addEventListener("keydown", key);
    return () => { clearTimeout(timer); window.removeEventListener("keydown", key); };
  }, []);
  return (
    <div ref={root} onClick={(e) => { if (!(e.target as Element).closest(`button, [data-testid="${testId}-details"]`)) close.current(); }}
      className="top-notice flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-panel-header py-2 ps-4 pe-2 shadow-xl">
      <Notice problem={problem} testId={testId} className="min-w-0 text-sm" />
      <button type="button" data-testid={`${testId}-close`} onClick={() => close.current()} aria-label={t("common.close")}
        className="tap-target -my-1 h-8 w-8 shrink-0 cursor-pointer rounded-md text-lg leading-none text-text-secondary hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">×</button>
    </div>
  );
}

/**
 * A new chat the storage had no room for, made where no dialog says it (lib/chatNotStored.ts): what happened and what to
 * do, there until closed.
 */
function ChatNotStoredNotice() {
  const t = useT();
  const [problem, setProblem] = useState<Problem | null>(null);
  useEffect(() => onChatNotStored((cause) => setProblem(problemText(cause, t))), [t]);
  return problem ? <ClosableTopNotice problem={problem} testId="chat-not-stored" onClose={() => setProblem(null)} /> : null;
}

/**
 * A link with a doubled `#` before it (`##ghostly1…`, `##/join/…`, or the app's own `#/` with a `#…` typed or pasted
 * after it): the router reads it as home with the link as its hash, so no intake took it and it stayed in the address.
 * It opens as the link it doubles, and the intakes take it from there. One that starts with `//` or `/\` after it is no
 * page's, as with one `#` (`anchorTarget`): the router reads it as another site's address and refuses it, so home.
 * A link after another page (`#/chat/<id>#ghostly1…`, `#/settings#ghostly1…`: pasted after the app's address) opens
 * as that link too: no intake reads a page's hash. Not after a page that is a link itself, nor a device code's link
 * that names the profile (`namedDeviceLink`): their intakes take those.
 */
function DoubledHashLink() {
  const { pathname, hash } = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!hash) return;
    const route = undoubledRoute(hash);
    if (pathname !== "/") {
      if (linkInAddress(route) !== null && linkInAddress(pathname) === null && !namedDeviceLink(pathname, hash)) navigate(route, { replace: true });
      return;
    }
    if (/^[\\/]{2}/.test(route)) navigate("/", { replace: true });
    else if (linkInAddress(route) !== null || /^\/chat\/./.test(route)) navigate(route, { replace: true });
  }, [pathname, hash, navigate]);
  return null;
}

/**
 * A group's link opened in the app (`#/join/group1/…` or `#/join/group2/…`): it leaves the address at once, like an
 * invite; once the app is unlocked (again, when it locked after) the engine joins and the group opens, saying it waits
 * for the admin's app. A refusal is a notice as JoinDialog shows one (a title, what to do, the engine's English behind
 * the ⓘ), there until closed or until the next link is taken.
 * A link to a group not here joins only while few groups joined by links wait to be let in (`LINK_GROUPS_WAITING`),
 * counted once the engine has loaded its groups.
 */
function GroupLinkIntake() {
  const { pathname, hash } = useLocation();
  const navigate = useNavigate();
  const nav = useAppNavigation();
  const { isLocked, hasUnlocked } = useLockScreen();
  const groupsLoaded = useEngineValue((state) => !!state?.groupsLoaded);
  /**
   * The links waiting for the unlock (and the engine's groups), oldest first, each once: as many as links may join
   * (`LINK_GROUPS_WAITING`), each joined in turn after. One past them is refused. With each, the group it names and what
   * `otherLinks` was when it came.
   */
  const held = useRef<{ link: string; id: string | null; after: number }[]>([]);
  const [heldCount, setHeldCount] = useState(0);
  const [problem, setProblem] = useState<Problem | null>(null);
  /** The groups this intake is joining, until the engine answers: links that come together count each other. */
  const joining = useRef(new Set<string>());
  /**
   * Bumped each time the other intake takes a link: a refusal that comes later (a join still on its way, or held until
   * the unlock) belongs to a link that no longer answers for itself.
   */
  const otherLinks = useRef(0);
  const t = useT();
  useEffect(() => {
    const found = pathname.match(/^\/join\/(.+)$/)?.[1];
    // A device code's link whose name reads as a group's (`#/join/…#ghostly1z…`): the invite intake's alone, as a fresh
    // page takes it (`takeDeviceLinkFromAddress`).
    if (!found || namedDeviceLink(pathname, hash)) return;
    // A `%` that is not an escape: no group's link, said as one the engine could not read.
    const link = decodePart(found);
    if (link === null) setProblem({ tone: "error", title: t("group.link.broken"), next: t("group.link.brokenNext") });
    // A new link answers for itself: an earlier link's refusal, kept until closed, would read as this one's. Only a link
    // it holds does: one waiting already, or refused past the limit, leaves the refusal of the one before it.
    // A link to a group already here takes no place among them, as after the unlock, nor does a newer link to a group
    // held already: it takes that one's (its link reset, the newest is the one joined).
    else {
      const list = held.current;
      const id = linkGroupId(link);
      const here = (group: string | null) => group !== null && (engine.state?.groups ?? []).some((known) => known.id === group);
      const before = id === null ? -1 : list.findIndex((entry) => entry.id === id);
      if (before >= 0 && list[before].link !== link) list.splice(before, 1);
      if (!list.some((entry) => entry.link === link)) {
        // Only a link that takes a place clears a refusal: one to a group here, or one that took a held link's place,
        // past a refused one, leaves it said.
        const room = list.filter((entry) => !here(entry.id)).length < LINK_GROUPS_WAITING;
        if (room || here(id)) { if (room && before < 0) setProblem(null); list.push({ link, id, after: otherLinks.current }); }
        else setProblem({ tone: "error", title: t("group.link.tooMany"), next: t("group.link.tooManyNext") });
      }
      setHeldCount(list.length);
    }
    linkTaken("group");
    navigate("/", { replace: true });
  }, [pathname, hash, navigate, t]);
  // While links wait for the unlock, a refusal made among them (one past the limit) is said after it, whatever came next.
  useOtherLink("group", useCallback(() => { otherLinks.current += 1; if (!held.current.length) setProblem(null); }, []));
  useEffect(() => {
    if (!heldCount || isLocked || !hasUnlocked || !groupsLoaded) return;
    const list = held.current.splice(0);
    setHeldCount(0);
    const groups = engine.state?.groups ?? [];
    for (const { link: code, id, after } of list) {
      const refuse = (refusal: Problem) => { if (otherLinks.current === after) setProblem(refusal); };
      if (id && !groups.some((group) => group.id === id) && !joining.current.has(id)
        && new Set([...linkGroupsWaiting(groups), ...joining.current]).size >= LINK_GROUPS_WAITING) {
        refuse({ tone: "error", title: t("group.link.tooMany"), next: t("group.link.tooManyNext") });
        continue;
      }
      // One here already makes no group wait to be let in: counted, a new group's link after it was refused.
      const joins = !!id && !groups.some((group) => group.id === id);
      if (joins) joining.current.add(id);
      engine.call("joinGroupByLink", { link: code })
        .then(({ groupId }) => nav.conversation(groupPath(groupId)))
        .catch((cause: unknown) => refuse(cause instanceof Error ? problemText(cause, t) : { tone: "error", title: t("group.link.broken") }))
        .finally(() => { if (joins) joining.current.delete(id); });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `nav` changes with every location
  }, [heldCount, isLocked, hasUnlocked, groupsLoaded]);
  // Kept until closed, and said only once the lock is passed, as the invite's: under the lock screen nobody can read it,
  // and the same alert after the unlock is not said again.
  return problem && !isLocked && hasUnlocked ? <ClosableTopNotice problem={problem} testId="group-link-invalid" onClose={() => setProblem(null)} /> : null;
}

/**
 * An address the intakes above take out of the history at once: an invite's keys, a group's link, a chat
 * this device does not have. Everything else opened directly gets home put under it (`useAnchorHome`).
 */
function isIntake(pathname: string): boolean {
  if (/^\/join\/./.test(pathname) || /^\/?ghostly1/i.test(pathname) || protocolLinkCode(pathname) !== null) return true;
  // The app icon's shortcuts: the sidebar acts on them and takes them out of the history.
  if (pathname === "/new" || pathname === "/scan") return true;
  if (!/^\/chat\/./.test(pathname)) return false;
  const session = chatRouteSession(pathname);
  return session === null || !loadSession(session);
}

/**
 * On standby no intake runs, so nothing would take an invite's keys or a group's link out of the address: they leave it
 * here, as the page starts and as the address changes, dropped rather than held (a standby takes nothing in). The
 * entry is replaced, so neither the address bar nor Back keeps them.
 */
function dropLinksFromAddress(): () => void {
  const drop = () => {
    const route = undoubledRoute(window.location.hash.replace(/^#/, ""));
    if (linkInAddress(route) === null && !isIntake(route.split(/[?#]/)[0])) return;
    window.history.replaceState(null, "", "#/");
  };
  drop();
  window.addEventListener("hashchange", drop);
  return () => window.removeEventListener("hashchange", drop);
}

function HomeAnchor() {
  // A named device link is an intake too: home is not put under it, and its name is never kept as a route.
  const { hash } = useLocation();
  useAnchorHome((pathname) => isIntake(pathname) || !!namedDeviceLink(pathname, hash));
  return null;
}

/**
 * An address with no page. What the intakes above take out of the history at once draws nothing, as before, with no
 * "No routes matched" warning; anything else goes home, not to an empty screen that a reload keeps.
 */
function NoPage() {
  const { pathname, hash } = useLocation();
  return isIntake(pathname) || namedDeviceLink(pathname, hash) ? null : <Navigate to="/" replace />;
}

/**
 * A chat has no route element of its own: `App` keeps it loaded across a trip
 * to Settings, so a call it holds is not hung up on the way.
 */
const ChatRoute = () => null;

/**
 * Nothing of the app exists until the password has been entered once, but a chat whose call rings meanwhile
 * (`PreUnlockRing`, hidden and inert). When it locks again later the app stays mounted (a call keeps going) but can be
 * neither reached nor read by assistive technology under the lock screen.
 */
function LockGate({ children }: { children: ReactNode }) {
  const { isLocked, hasUnlocked } = useLockScreen();
  if (!hasUnlocked) return null;
  return (
    <div style={{ display: "contents" }} inert={isLocked} aria-hidden={isLocked || undefined}>
      {children}
    </div>
  );
}

/**
 * The visible height and whether a keyboard is up (`useViewportHeight`) on the standby screen, which is drawn in place
 * of the app that keeps them otherwise: on a phone, Use here, Take over and Remove from this device stayed under the keyboard.
 */
function StandbyViewport() {
  useViewportHeight();
  return null;
}

/**
 * The app's router. A move to another page is drawn at once, not as a transition: the engine's state comes several
 * times a second, each time a sync render, and each one started a transition's render over. Leaving a long chat still
 * drawing its older rows (transitions too, before the row window) waited behind them: seconds on a slow machine.
 */
export function AppRouter({ children }: { children: ReactNode }) {
  return <HashRouter useTransitions={false}>{children}</HashRouter>;
}

/** The whole Ghostly UI. Every client registers its `UiPlatformAdapter` before mounting `Root`. */
export function Root() {
  assertPlatformHostRegistered();
  // A device code opened as a link leaves the address before the router, or anything else, reads it (WISP 06).
  useState(takeDeviceLinkFromAddress);
  // The loops rest while the window is hidden or behind others (index.css `:root[data-away]`).
  useEffect(watchWindowAway, []);
  // Another page of the app in sight (an extension tab in front) keeps this one's notifications back (lib/appInSight.ts).
  useEffect(watchAppInSight, []);
  // A right-click opens the item's own ⋮ menu where it has one; the desktop app never shows the webview's Back/Reload.
  useEffect(() => guardContextMenu({ suppress: isDesktopApp() }), []);
  // Not the active device for this profile (WISP 06 § The gate): the standby screen, and nothing of the profile. No
  // router and no link intake either: an invite opened here would be written into a copy that must stay as it is.
  const standby = useDeviceGate();
  // Device-link-only mode starts as the engine does, before the lock is passed; it is what the screen hears from.
  useEffect(() => { if (standby) void engine.connect().catch(() => {}); }, [standby]);
  const onStandby = !!standby;
  useEffect(() => (onStandby ? dropLinksFromAddress() : undefined), [onStandby]);
  return (
    <SettingsProvider>
      <ThemeProvider>
        <I18nProvider>
          <LockScreenProvider>
            <LockScreen />
            <ProfileSwitchSplash />
            {standby ? <LockGate><StandbyViewport /><DeviceStandby gate={standby} /></LockGate> : (
            <AppRouter>
              <ErrorBoundary>
              <DoubledHashLink />
              <ChatLinkIntake />
              <JoinNotice />
              <ChatNotStoredNotice />
              <OpenFailureNotice />
              <GroupLinkIntake />
              <HomeAnchor />
              {/* A call that rings before the first unlock: shown on the lock screen (WISP 601 § Locked). */}
              <PreUnlockRing />
              <LockGate>
                {/* Asking for updates says this device runs Ghostly: not before the password. */}
                <UpdateProvider>
                  {/* A profile whose database did not open shows why, and nothing that looks alive. */}
                  <ProfileGate>
                  {/* A start that could not check which device is active asks first (WISP 06 § When a device checks). */}
                  <LimitedStartGate>
                  <AttentionFeedback />
                  <NameStep />
                  {/* Add a device, opened on Profile: outside the routes, so a move to another page while it runs (a
                      notification's chat, a call answered) does not end the pairing. */}
                  <AddDeviceHost />
                  {/* A new route says in ROUTE_RETURNS (lib/profiles.ts) whether a profile left on it reopens there. */}
                  <Routes>
                    <Route path="*" element={<NoPage />} />
                    <Route element={<App />}>
                      <Route path="/" element={<Home />} />
                      {/* A chat named in it: `#/chat` alone opens none, and goes home as any address no page answers. */}
                      <Route path="/chat/:id/*" element={<ChatRoute />} />
                      <Route path="/group/:groupId" element={<GroupChat />} />
                      {/* One route for the menu and its sections, so moving between them keeps the page as it is. */}
                      <Route path="/settings/:section?" element={<Settings />} />
                      <Route path="/wallet" element={<Wallet />} />
                      <Route path="/services" element={<Services />} />
                      <Route path="/profile" element={<Profile />} />
                      <Route path="/identities" element={<Identities />} />
                      {/* Mini-apps (WISP 1200): the page sends the person home where Apps does not show. */}
                      <Route path="/apps" element={<Apps />} />
                      <Route path="/tasks" element={<Tasks />} />
                      <Route path="/saved" element={<Saved />} />
                      <Route path="/share" element={<Navigate to="/services" replace />} />
                      {/* The installed web app: what another app shared, and the icon's shortcuts (manifest.json). */}
                      <Route path="/shared" element={<SharePicker />} />
                      <Route path="/new" element={<Home />} />
                      <Route path="/scan" element={<Home />} />
                    </Route>
                  </Routes>
                  </LimitedStartGate>
                  </ProfileGate>
                </UpdateProvider>
              </LockGate>
              </ErrorBoundary>
            </AppRouter>
            )}
            {/* "Add this device to my profile", and a device code opened as a link: over the chat list, the home pane
                or the standby screen alike, and kept across the gate's answer. */}
            <LockGate><JoinHost standby={!!standby} /></LockGate>
          </LockScreenProvider>
        </I18nProvider>
      </ThemeProvider>
    </SettingsProvider>
  );
}
