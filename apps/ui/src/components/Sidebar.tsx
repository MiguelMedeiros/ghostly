import { contactTag, publicKeyLabel } from "../lib/publicKeyLabel";
import { DeleteChatDialog } from "./DeleteChatDialog";
import { chatOnCall, declineRingIn, useChatOnCall } from "../lib/chatsOnCall";
import { useUsageByPeer } from "../hooks/useUsage";
import { useWorkingByPeer } from "../hooks/useWorking";
import { useChatsFound } from "../hooks/useChatsFound";
import { ChatRow, GroupRow, LoadingRows, type ListedGroup } from "./ChatRow";
import { ChatFolderHeader, OtherChatsHeader } from "./ChatFolderHeader";
import { OTHER_CHATS_ID, createFolder, folderChatsId, inOrder, movePinnedBeside, setChatFolder, setFolderFolded, setOthersFolded, setSectionOrder, useChatFolders } from "../lib/chatFolders";
import { FolderNameDialog } from "./chat/ChatFolderDialogs";
import { FolderIcon } from "./chat/ChatFolderMenu";
import { groupChat, mentionsNotify, mutedUntil } from "../lib/chatMute";
import type { GroupView } from "@ghostly/browser/shared/types";
import { formatListTime } from "../lib/chatList";
import { foldText, searchText } from "../lib/chatSearch";
import type { Translate } from "../locales/translate";
import { memo, useState, useEffect, useCallback, useDeferredValue, useLayoutEffect, useRef, type ReactNode } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { NewGroupDialog } from "./NewGroupDialog";
import { authorRoster, groupPath, groupReadAt, groupRouteId, invitationRow } from "../lib/groups";
import { useIsMobile } from "../hooks/useIsMobile";
import { useLabelsFit } from "../hooks/useLabelsFit";
import { Menu, MenuItem } from "./Menu";
import { useLocation, useNavigate } from "react-router-dom";
import { JoinDialog } from "./JoinDialog";
import { useBackgroundPoller } from "../hooks/useBackgroundPoller";
import { useI18n } from "../contexts/I18nContext";
import { useIsLocked } from "../contexts/LockScreenContext";
import { useSettings } from "../contexts/SettingsContext";
import { AccountBar } from "./AccountBar";
import { AppBrand } from "./AppBrand";
import { ListNotices } from "./ListNotices";
import { InstallHint } from "./InstallApp";
import { StorageKeeper } from "./StorageKeeper";
import {
  isSessionPinned,
  setSessionPinned,
  deleteSession,
  getLastReadCount,
  getUnreadCount,
  markSessionAsRead,
  ensureSession,
  getInviteCode,
  listShownSessions,
} from "../lib/storage";
import { startNewChat } from "../lib/newChat";
import { chatPath, decodePart } from "../lib/url";
import { stopPlayingFrom } from "../lib/nowPlaying";
import { forgetChatNotices } from "../lib/chatNotices";
import type { ChatSession } from "../lib/types";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { useRowReorder } from "../hooks/useRowReorder";
import { usePinMoveNote } from "../hooks/usePinMoveNote";
import { PinMoveNote } from "./chat/PinOrder";
import { usePageShown } from "../hooks/usePageShown";
import { shownContactName, useContactFaces } from "./identities/contactFace";
import { reactionNoteText } from "../lib/reactions";
import { appCardsShown } from "../lib/statusCards";
import { useAppsAvailable } from "../lib/apps/flag";
import { SidebarTasks } from "./tasks/SidebarTasks";
import { SidebarSaved } from "./saved/SidebarSaved";
import { openJoinProfile } from "../lib/devices";
import { RAIL_WIDTH, RailAction, RailChat, RailGroup, RailToggle } from "./ChatRail";
import { useRailShortcut } from "../hooks/useRailShortcut";
import { useOpenRowInView } from "../hooks/useOpenRowInView";
import { useKeptScroll } from "../hooks/useKeptScroll";
import { useComposition } from "../hooks/useComposition";
import { draftDirection } from "../lib/documentLanguage";
import { useEngineValue } from "../lib/engineState";
import { areSessionsHydrated } from "../lib/sessionHydration";
import { bootMark } from "@ghostly/browser/shared/bootMarks";

const NO_GROUPS: ListedGroup[] = [];
/**
 * A group as the list reads it (`ListedGroup`): a member typing, coming online or reconnecting draws nothing, nor does
 * anyone coming into or out of its call, nor a change to a member the row does not name. Only the reaction line shown
 * names one (`SameGroupRow`), after the latest message.
 */
const listedGroup = ({ members, typing: _typing, community: _community, p2pCall: _p2pCall, ...group }: GroupView): ListedGroup => {
  const by = group.lastReaction && group.lastReaction.at > group.lastMessageAt ? group.lastReaction.by : undefined;
  const reactors = by ? authorRoster(members, by, group.formerNames).map(({ key, me, nick }) => ({ key, me, nick })) : [];
  return { ...group, memberCount: members.length, reactors };
};
/** What the list reads of the engine's state itself, for `useEngineValue`: its groups, and whether they came yet. */
const listOfState = (state: typeof engine.state) => ({ groups: state?.groups?.map(listedGroup) ?? NO_GROUPS, groupsLoaded: !!state?.groupsLoaded });

/** New chat's mark (a bubble with a plus) and Join's (an arrow into a bubble): the list's header, and the rail's top. */
const NEW_CHAT_PATH = "M21 11V6a3 3 0 0 0-3-3H6a3 3 0 0 0-3 3v15l4-4h5 M18 14v8 M14 18h8";
const JOIN_PATH = "M4 8V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H9l-5 3v-6 M2 12h12 M10 8l4 4-4 4";
const ActionIcon = ({ d, size = 16 }: { d: string; size?: number }) => (
  <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>
);

const MIN_WIDTH = 280;
const MAX_WIDTH = 600;
const DEFAULT_WIDTH = 420;
/** What the page beside the list always keeps, however wide the list is dragged: a phone's width, about. */
const MIN_PAGE_WIDTH = 320;

/** Search folds case and accents, as the in-chat search does: "jose" finds "José". `q` is folded already. */
const found = (text: string | undefined, q: string) => !!text && foldText(text).includes(q);

/**
 * A chat's message texts folded for search, once per list of messages: the page's one cache keeps that list while the
 * chat is unchanged (`listShownSessions`). Folded at every draw, a search over 100k messages took ~100 ms of each
 * engine state, which draws the list again with nothing in a message changed. Each message reads as the search inside
 * the chat reads it (`searchText`): "hello world" finds "*hello* world" in both, a file by its name, no payment lines.
 */
const foldedTexts = new WeakMap<ChatSession["messages"], { t: Translate; texts: string[] }>();
function messagesFound(messages: ChatSession["messages"], q: string, t: Translate): boolean {
  let folded = foldedTexts.get(messages);
  if (folded?.t !== t) {
    folded = { t, texts: messages.flatMap((m) => { const text = searchText(m, t); return text ? [foldText(text)] : []; }) };
    foldedTexts.set(messages, folded);
  }
  return folded.texts.some((text) => text.includes(q));
}

/** The groups whose name has the search in it; all of them with no search. (Outside the component: the React Compiler keeps its memoization then.) */
function groupsFound<G extends { name: string }>(groups: G[], search: string): G[] {
  const q = foldText(search);
  return search ? groups.filter(g => found(g.name, q)) : groups;
}

/** The pinned chats among `sessions`, as the list shows them. (Outside the component, as `groupsFound`.) */
const pinnedRows = (sessions: ChatSession[]): string[] => sessions.filter(s => isSessionPinned(s.id)).map(s => s.id);

/**
 * What the list shows beyond the chats and groups themselves, which only its look every few seconds brings: what each
 * row's time says (the app's language does not matter: only whether it changed), and what is stored apart from the chat,
 * where another page of the app writes with no word to this one (read marks, pins, a mute, which also ends by itself).
 */
const listExtras = (sessions: ChatSession[], groups: GroupView[]): string => [
  ...sessions.map(s => [formatListTime(s.lastSyncAt ?? s.createdAt), getLastReadCount(s.id), isSessionPinned(s.id), !!getInviteCode(s.id), mutedUntil(s.id)].join()),
  ...groups.map(g => [formatListTime(g.lastMessageAt), groupReadAt(g.id), mutedUntil(groupChat(g.id)), mentionsNotify(groupChat(g.id))].join()),
].join("\n");

/**
 * The list's rows, as `rows` draws them. A phone's list is hidden while a chat or a page is open over it (App.tsx), and
 * stays mounted: once drawn with the chats read, it draws no row again until it shows. Opening a chat from a list of
 * 300 drew every row behind it again (the open row's highlight, its unread count), ~0.4 ms a row on a mid phone, at
 * every tap. A row that comes, goes or moves is drawn even so (`order`): Leave and Delete find the row after theirs in
 * it (LeaveGroupDialog), and a group made from the list opens over it before its row comes.
 */
const ListRows = memo(function ListRows({ rows }: { hidden: boolean; ready: boolean; order: string; rows: () => ReactNode }) {
  return rows();
}, (was, now) => now.hidden && was.ready && now.ready && was.order === now.order);

export function Sidebar() {
  const nav = useAppNavigation();
  const navigate = useNavigate();
  const location = useLocation();
  const { t, language } = useI18n();
  const appsOn = useAppsAvailable();
  // New and Join keep their words while they fit beside the logo, in this language (French needs more room).
  const headerRef = useRef<HTMLDivElement>(null), brandRef = useRef<HTMLDivElement>(null), actionsRef = useRef<HTMLDivElement>(null);
  // What the header gives up when it does not fit (a phone at a large text size): the buttons' words, then the wordmark
  // (the ghost stays), then Join's share of New's width.
  const givenUp = useLabelsFit(headerRef, brandRef, actionsRef, language, 8, 3);
  const isMobile = useIsMobile();
  const { settings: { chatListDensity: density, chatListCollapsed }, updateChatListCollapsed } = useSettings();
  const [sessions, setSessions] = useState<ChatSession[]>(() => listShownSessions());
  // Whether `sessions` was read once the chats' histories had come (`areSessionsHydrated`), as they are drawn.
  const [readHydrated, setReadHydrated] = useState(() => areSessionsHydrated());
  const [typed, setSearch] = useState("");
  // Folded to a rail of pictures, where there is a side list; a phone's list is the whole screen and never folds.
  const collapsed = !isMobile && chatListCollapsed;
  // The rail has no search: it shows every chat. A phone turned on its side into a folded list keeps what was typed in
  // its search for the way back.
  const field = collapsed ? "" : typed;
  // The rows follow what is typed a draw later, in one React can stop for the next key: the search emptied at 300 chats
  // put every row back in the page in the key's own draw, ~0.4 s before the field showed it on a mid phone. Folding is
  // not typing: the rail shows every chat from its first draw, and a list unfolded with a search shows only what it finds.
  const typedLater = useDeferredValue(typed);
  const search = collapsed ? "" : typedLater;
  const sidebarRef = useRef<HTMLElement>(null), toggleRef = useRef<HTMLButtonElement>(null);
  // The button that folded or unfolded the list goes with it: the focus goes to the one that takes its place (in the
  // header, or at the top of the rail). A shortcut pressed elsewhere (the message field) leaves the focus where it is.
  const refocus = useRef(false);
  const toggleCollapsed = useCallback(() => {
    const focused = document.activeElement;
    refocus.current = !focused || focused === document.body || !!sidebarRef.current?.contains(focused);
    // The rail has no search: it shows every chat, and the list unfolds as it was before a search.
    setSearch("");
    updateChatListCollapsed(!chatListCollapsed);
  }, [chatListCollapsed, updateChatListCollapsed]);
  useRailShortcut(!isMobile, toggleCollapsed);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    toggleRef.current?.focus();
  }, [collapsed]);
  const [showNewChat, setShowNewChat] = useState(false);
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [showNewFolder, setShowNewFolder] = useState(false);
  // Opened, its Chat row has the focus: one press makes the chat (the installed app's `#/new` too), the arrows reach the
  // rest. On a phone, and at 200 % zoom, it is a sheet hung at the body's end, which the focus left on New ▾ never reached.
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const newMenuRef = useRef<HTMLDivElement>(null), newMoreRef = useRef<HTMLButtonElement>(null);
  const closeNewMenu = () => setNewMenuOpen(false);
  // Its groups only, as it reads them, compared by content: the engine sends its whole state anew on every change (up to
  // 20 a second while a file moves), and the whole of it drew the list and every row in it on each.
  const engineState = useEngineValue(listOfState);
  // A bot's usage card (WISP 405 § Usage) per contact: the meter on its row.
  const usageByPeer = useUsageByPeer();
  // Each contact's running tasks (WISP 405 § Showing a card): the working mark on its row.
  const workingByPeer = useWorkingByPeer();
  const groups = engineState.groups;
  // The list waits for both the engine's groups and the initial hydration of engine-backed 1:1 chats, drawing once
  // every row has its last message, unread count, and sort timestamp.
  const hydrated = engineState.groupsLoaded && areSessionsHydrated();
  // ...and for its rows to be read after that: the chats read before their histories came said "No messages" until the
  // sync's `session-updated`, 50 ms later (read again below, before the list is painted).
  const listReady = hydrated && readHydrated;
  // The start-up times' last step (shared/bootMarks.ts): the list drawn with its chats.
  useEffect(() => { if (listReady) bootMark("list"); }, [listReady]);
  // A phone shows the list alone, at "/": anywhere else it is hidden under the open chat or page (App.tsx).
  const listHidden = isMobile && location.pathname !== "/";
  const activeGroupId = groupRouteId(location.pathname);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // A chat a call is on or rings in is not deleted under it: the dialog says to end the call first.
  const deleteOnCall = useChatOnCall(confirmDeleteId);

  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_WIDTH);
  const isResizingRef = useRef(false);

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isResizingRef.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMouseMove = (ev: MouseEvent) => {
      if (!isResizingRef.current) return;
      // Right to left, the sidebar sits on the right and its edge is dragged from there.
      const edge = document.documentElement.dir === "rtl" ? window.innerWidth - ev.clientX : ev.clientX;
      const newWidth = Math.min(MAX_WIDTH, window.innerWidth - MIN_PAGE_WIDTH, Math.max(MIN_WIDTH, edge));
      setSidebarWidth(newWidth);
    };

    const onMouseUp = () => {
      isResizingRef.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }, []);

  const currentChatPath = location.pathname.startsWith("/chat")
    ? location.pathname
    : null;

  const activeSessionId = (() => {
    if (!currentChatPath) return null;
    const id = decodePart(currentChatPath.replace("/chat/", ""));
    return id && !id.includes("/") ? id : null;
  })();


  const { syncingSessions } = useBackgroundPoller(activeSessionId);

  const lastRead = useRef<{ sessions: ChatSession[]; extras: string; hydrated: boolean } | undefined>(undefined);
  const refreshSessions = useCallback((onlyIfChanged = false) => {
    // Read through the page's one cache: a long chat whose stored text changed is parsed once for every reader (`listShownSessions`).
    const updated = listShownSessions();
    const extras = listExtras(updated, engine.state?.groups ?? []);
    const hydrated = areSessionsHydrated();
    const last = lastRead.current;
    lastRead.current = { sessions: updated, extras, hydrated };
    // The look every few seconds draws only what it brings: the same chats are the same objects (`listShownSessions`).
    // Anyone else who calls this asks for a draw: a pin changes no chat, and `session-updated` is all it says.
    if (onlyIfChanged && last?.hydrated === hydrated && last.extras === extras && last.sessions.length === updated.length && updated.every((s, i) => s === last.sessions[i])) return;

    setSessions(updated);
    setReadHydrated(hydrated);
    // A chat deleted elsewhere takes its pending "Delete?" with it.
    setConfirmDeleteId((id) => (id && !updated.some((s) => s.id === id) ? null : id));
  }, []);

  // The histories came (or the engine started again): the rows are read as they are now, before this draw is painted.
  useLayoutEffect(() => {
    if (hydrated !== readHydrated) refreshSessions();
  }, [hydrated, readHydrated, refreshSessions]);

  useEffect(() => {
    refreshSessions();
    const interval = setInterval(() => refreshSessions(true), 3000);

    const handleSessionUpdate = () => refreshSessions();
    window.addEventListener("session-updated", handleSessionUpdate);
    
    return () => {
      clearInterval(interval);
      window.removeEventListener("session-updated", handleSessionUpdate);
    };
  }, [refreshSessions]);

  // The open chat is read while the page shows; in a hidden window what comes stays unread (usePageShown), and under
  // the lock screen too (the app stays mounted there).
  const pageShown = usePageShown();
  const locked = useIsLocked();
  useEffect(() => {
    if (activeSessionId && pageShown && !locked) markSessionAsRead(activeSessionId);
  }, [activeSessionId, pageShown, locked, sessions]);

  // The installed app's shortcuts (manifest.json): `#/new` opens the New menu, `#/scan` opens Join with Scan focused.
  // Any site can send the browser to either address, so neither does anything without a press: a chat made at `#/new`
  // itself was one more empty chat with a fresh invite on each load, a page sending the browser there again and again,
  // and a camera started at `#/scan` itself joined the first QR it saw, with no one's decision and past the link limit.
  // Each address is acted on once (StrictMode runs effects twice), and leaves the history at once (an intake, Root.tsx).
  const [scanOnOpen, setScanOnOpen] = useState(false);
  const shortcutDone = useRef<string | null>(null);
  useEffect(() => { if (!showNewChat) setScanOnOpen(false); }, [showNewChat]);
  useEffect(() => {
    const shortcut = location.pathname === "/new" || location.pathname === "/scan" ? location.pathname : null;
    // Not by the entry's key: every address typed or opened from outside has the same one ("default").
    if (!shortcut) { shortcutDone.current = null; return; }
    if (shortcutDone.current === shortcut) return;
    shortcutDone.current = shortcut;
    // Replaced, so Back never lands on it again (and opens it again).
    navigate("/", { replace: true });
    if (shortcut === "/scan") { setScanOnOpen(true); setShowNewChat(true); return; }
    setNewMenuOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `nav` changes with every location
  }, [location.pathname]);

  const handleDelete = (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    setConfirmDeleteId(sessionId);
  };

  // The identity a contact is shown as (identities/contactFace.ts): its name in the row, and found by search.
  const faceOf = useContactFaces();
  const query = foldText(search);
  // A search reads every chat's messages: the ones this page holds here, and the engine the older ones of a chat it sent
  // this page only the newest page of (the extension's pages).
  const foundInEngine = useChatsFound(query);
  const filtered = sessions.filter((s) => {
    if (!search) return true;
    if (found(s.label, query)) return true;
    if (found(s.nick, query)) return true;
    if (found(faceOf(s.peerPubKeyB64)?.name, query)) return true;
    if (found(s.peerPubKeyB64, query)) return true;
    return messagesFound(s.messages, query, t) || foundInEngine.has(s.id);
  });
  const shownGroups = groupsFound(groups, search);
  const foundCount = filtered.length + shownGroups.length;
  const composition = useComposition();
  // The person's folders, first in the list and in their order; a search shows what it finds as one list, with no folders.
  const { folders, folderOf, othersFolded, orderOf } = useChatFolders();
  const shownFolders = search ? [] : folders;
  // "Other chats" folds like a folder, once there is one. A search shows everything it finds.
  const looseFolded = shownFolders.length > 0 && othersFolded;
  const filed = (chat: string) => shownFolders.length > 0 && folderOf(chat) !== undefined;
  // The chats and groups in no folder: all of them while there are no folders, where the list is as it always was.
  // An invitation to a group is answered from its row: it stays in sight, in no folder, whatever folder the group was in.
  // A group kept here, knocking to get back in, is no invitation: it stays in its folder.
  const folderOfGroup = (g: (typeof groups)[number]) => (invitationRow(g) || shownFolders.length === 0 ? undefined : folderOf(groupChat(g.id)));
  const looseGroups = shownGroups.filter(g => folderOfGroup(g) === undefined);
  const loose = filtered.filter(s => !filed(s.id));
  // The pinned chats are put in order by dragging one among the others of its own part of the list: those of its
  // folder, or those in no folder. A search shows only some of them, so not then.
  // With folders, each part of the list (a folder, or the rows in no folder) is in order of the latest message until
  // the person drags a row inside it; from then on it keeps their order, for every row in it, pinned or not. The same
  // drag puts a chat or a group in a folder: dropped on a folder it goes there, on the rows in no folder it comes
  // out. An invitation stays where it is answered. With no folder the list is as it always was: pinned chats only.
  type PartRow = { key: string; group?: (typeof groups)[number]; session?: ChatSession };
  const partRows = (itsGroups: typeof groups, itsChats: ChatSession[], folder: string | undefined): PartRow[] => inOrder(
    [...itsGroups.filter(g => !invitationRow(g)).map(group => ({ key: groupChat(group.id), group })), ...itsChats.map(session => ({ key: session.id, session }))],
    row => row.key, orderOf(folder));
  const byFolders = shownFolders.length > 0;
  const looseRows = byFolders ? partRows(looseGroups, loose, undefined) : [];
  const folderRows = new Map(shownFolders.map(folder => [folder.id, partRows(shownGroups.filter(g => folderOfGroup(g) === folder.id), filtered.filter(s => folderOf(s.id) === folder.id), folder.id)]));
  const parts: string[][] = byFolders ? [looseRows.map(r => r.key), ...[...folderRows.values()].map(rows => rows.map(r => r.key))] : search ? [] : [pinnedRows(loose)];
  // Which rows the list draws, in their order: a hidden list draws them again only when this changes (`ListRows`).
  const rowOrder = JSON.stringify([looseFolded, shownFolders.map(f => [f.id, f.folded]), [...folderRows.values()].map(rows => rows.map(r => r.key)),
    looseRows.map(r => r.key), shownGroups.map(g => [g.id, !!invitationRow(g)]), filtered.map(s => s.id)]);
  const besideRow = (id: string) => parts.find(part => part.includes(id)) ?? [];
  const partOf = (chat: string) => (filed(chat) ? folderOf(chat) : undefined);
  const movable = byFolders ? parts.flat() : [];
  /** A row let go at `index` among the rows of its part: that part keeps the order it now has. Its new place there. */
  const moveInPart = (id: string, index: number) => {
    const rows = besideRow(id).filter(key => key !== id);
    const to = Math.max(0, Math.min(rows.length, index));
    rows.splice(to, 0, id);
    setSectionOrder(partOf(id), rows);
    return { index: to, count: rows.length };
  };
  // Dragged or moved with Alt+↑/↓, the new place is read out.
  const [moveNote, announceMove] = usePinMoveNote();
  const reorder = useRowReorder({ ids: parts.flat(), beside: besideRow, enabled: !search,
    onMove: (id, index) => announceMove(byFolders ? moveInPart(id, index) : movePinnedBeside(id, index), byFolders),
    folders: { rows: movable, of: partOf, onDrop: setChatFolder } });
  /** A part of the list a dragged row would go to is marked while the row is over it. */
  const dropMark = (folder: string | null) => (reorder.over === folder ? " bg-accent/10 outline-2 -outline-offset-2 outline-accent" : "");

  // Busy while it makes the chat: a second press meanwhile makes no other (`startNewChat`).
  const [startingChat, setStartingChat] = useState(false);
  const newChat = () => {
    setStartingChat(true);
    void startNewChat(id => nav.conversation(chatPath(id))).finally(() => setStartingChat(false));
  };
  // The list's New menu; on the rail only the `#/new` shortcut opens it, from the rail's New.
  const newMenu = (rail = false) => (
    <Menu id="sidebar-new-menu" testId="sidebar-new-menu" open={newMenuOpen} onClose={closeNewMenu} anchorRef={newMenuRef} focusFirst {...(rail && { portal: true, align: "start" as const })}>
      <MenuItem onClick={() => { closeNewMenu(); newChat(); }} hint={t("sidebar.newMenu.chatHint")}
        icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M21 11V6a3 3 0 0 0-3-3H6a3 3 0 0 0-3 3v15l4-4h5 M18 14v8 M14 18h8"/></svg>}>
        {t("sidebar.newMenu.chat")}
      </MenuItem>
      <MenuItem testId="new-group" onClick={() => { closeNewMenu(); setShowNewGroup(true); }} hint={t("sidebar.newMenu.groupHint")}
        icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M19 8v6M16 11h6" /></svg>}>
        {t("sidebar.newMenu.group")}
      </MenuItem>
      <MenuItem testId="new-folder" onClick={() => { closeNewMenu(); setShowNewFolder(true); }} hint={t("sidebar.newMenu.folderHint")} icon={<FolderIcon />}>
        {t("sidebar.newMenu.folder")}
      </MenuItem>
    </Menu>
  );
  const openTasks = () => (location.pathname === "/tasks" ? nav.home() : nav.place("/tasks"));
  const openSaved = () => (location.pathname === "/saved" ? nav.home() : nav.place("/saved"));
  const openGroup = (id: string) => { nav.conversation(groupPath(id)); setConfirmDeleteId(null); };
  const openChat = (id: string) => { markSessionAsRead(id); nav.conversation(chatPath(id)); setConfirmDeleteId(null); };
  const groupRow = (group: (typeof groups)[number]) => (
    <GroupRow key={group.id} group={group} density={density} active={activeGroupId === group.id} onOpen={() => openGroup(group.id)}
      drag={movable.includes(groupChat(group.id)) ? { props: reorder.rowProps(groupChat(group.id)), dragging: reorder.dragging === groupChat(group.id), drop: reorder.drop?.id === groupChat(group.id) ? reorder.drop.edge : undefined } : undefined} />
  );
  /** The identity a chat's contact is shown as, and the name it goes by in the list (and on the rail). */
  const chatName = (session: ChatSession) => {
    const face = faceOf(session.peerPubKeyB64);
    return { face, shown: shownContactName({ nickname: session.label, face, nick: session.nick, fallback: t("common.unnamedContact", { key: contactTag(session.peerPubKeyB64) }) }) };
  };
  /**
   * What the chat list's reaction line quotes its message from: its row, when the chat holds it (the latest are), read
   * as its bubble shows it, an app card as a card where the chat draws one (`appCardsShown`).
   */
  const reactionQuoted = (session: ChatSession, id: string | undefined) => ({
    row: id === undefined ? undefined : session.messages.find((m) => m.id === id),
    appCards: appCardsShown(session.profile === "paired-chat/1" ? session.id : undefined, appsOn),
  });
  const chatRow = (session: ChatSession) => {
    const lastMsg = session.messages[session.messages.length - 1];
    const isActive = activeSessionId === session.id;

    const { face, shown } = chatName(session);
    const peerKey = publicKeyLabel(session.peerPubKeyB64);
    const isAnonymous = shown.from === "key";
    const peerLabel = shown.name;
    const unread = isActive ? 0 : getUnreadCount(session);
    const isCreator = !!getInviteCode(session.id);
    const reaction = session.lastReaction;

    return (
      <ChatRow
        key={session.id}
        chatId={session.id}
        paired={session.profile === "paired-chat/1"}
        density={density}
        active={isActive}
        label={peerLabel}
        face={face}
        named={!isAnonymous}
        keyLabel={peerKey}
        peerPubKey={session.peerPubKeyB64}
        lastMessage={lastMsg}
        note={reaction && reaction.at > Math.max(lastMsg?.timestamp ?? 0, session.identitySharedAt ?? 0) ? reactionNoteText(reaction, peerLabel, t, reactionQuoted(session, reaction.message))
          : (session.identitySharedAt ?? 0) > (lastMsg?.timestamp ?? 0) ? t("sidebar.sharedIdentity") : undefined}
        time={formatListTime(session.lastSyncAt ?? session.createdAt, undefined, language, t)}
        unread={unread}
        pinned={isSessionPinned(session.id)}
        syncing={syncingSessions.has(session.id)}
        creator={isCreator}
        onOpen={() => openChat(session.id)}
        onTogglePin={() => setSessionPinned(session.id, !isSessionPinned(session.id))}
        onDelete={(e) => handleDelete(session.id, e)}
        deleteLabel={t("sidebar.deleteChat")}
        usage={usageByPeer.get(session.peerPubKeyB64)}
        working={workingByPeer.get(session.peerPubKeyB64)}
        reorder={besideRow(session.id).length > 1 || movable.includes(session.id)
          ? { props: reorder.rowProps(session.id), dragging: reorder.dragging === session.id, drop: reorder.drop?.id === session.id ? reorder.drop.edge : undefined }
          : undefined}
      />
    );
  };

  // The rail: every chat and group in the list's order, the folders' ones first, as the list has them unfolded (a rail
  // has no folder headings to unfold them from).
  const railRows: PartRow[] = !collapsed ? [] : byFolders
    ? [...shownFolders.flatMap(folder => folderRows.get(folder.id) ?? []), ...looseGroups.filter(invitationRow).map(group => ({ key: groupChat(group.id), group })), ...looseRows]
    : [...looseGroups.map(group => ({ key: groupChat(group.id), group })), ...loose.map(session => ({ key: session.id, session }))];
  const railItem = ({ key, group, session }: PartRow) => {
    if (group) return <RailGroup key={key} group={group} active={activeGroupId === group.id} onOpen={() => openGroup(group.id)} />;
    const { face, shown } = chatName(session!);
    const active = activeSessionId === session!.id;
    return <RailChat key={key} chatId={session!.id} name={shown.name} named={shown.from !== "key"} peerPubKey={session!.peerPubKeyB64} photo={face?.photo}
      unread={active ? 0 : getUnreadCount(session!)} active={active} onOpen={() => openChat(session!.id)} />;
  };

  // The list or the rail, whichever is drawn: the open chat's row is brought into sight in it (a reload, a link).
  const rowsRef = useRef<HTMLDivElement>(null);
  // On a phone Back from a chat finds the list where it was, not at its top (hooks/useKeptScroll.ts).
  useKeptScroll(rowsRef);
  // Not in a hidden list: there it read every row and laid out the page at each chat opened, with nothing to bring into view.
  useOpenRowInView(rowsRef, { chat: activeSessionId, group: activeGroupId }, listReady && !listHidden);

  // The whole list, folded or not, is the landmark "Chats": its New and Join, its search and its rows, which a screen
  // reader's landmark keys reach as they reach the account bar and the open page.
  return (
    <nav
      ref={sidebarRef}
      aria-label={t("sidebar.chats")}
      data-testid="sidebar"
      data-collapsed={collapsed || undefined}
      className={`relative flex flex-col bg-sidebar-bg ${isMobile ? "flex-1 min-w-0" : collapsed ? "border-e border-border shrink-0" : "sidebar-desktop border-e border-border shrink-0"}`}
      style={isMobile ? undefined : collapsed ? { width: RAIL_WIDTH } : { width: sidebarWidth, minWidth: MIN_WIDTH, maxWidth: `min(${MAX_WIDTH}px, 100vw - ${MIN_PAGE_WIDTH}px)` }}
    >
      <PinMoveNote text={moveNote} />
      {/* For a screen reader's heading keys: the list is a phone's whole screen, its h1; beside the open chat, whose
          name is the window's h1, an h2. */}
      {isMobile ? <h1 className="sr-only">{t("sidebar.chats")}</h1> : <h2 className="sr-only">{t("sidebar.chats")}</h2>}
      {collapsed ? <>
        <div className="h-14 header-safe shrink-0 flex items-center justify-center bg-panel-header">
          <RailToggle ref={toggleRef} collapsed onToggle={toggleCollapsed} />
        </div>
        {/* What the list has in its header and above its rows, which a rail of pictures would hide until unfolded:
            New chat (a group or a folder stay in the list's New menu), Join, and Saved and Tasks while they have something.
            New keeps the list's test id: the dialogs that lose their opener give the focus to it (NameStep, DeleteChatDialog). */}
        <div data-testid="chat-rail-actions" className="flex shrink-0 flex-col border-b border-border py-1">
          <div ref={newMenuRef}>
            <RailAction testId="sidebar-new-chat" label={t("sidebar.startChat")} title={t("sidebar.newChat")} accent busy={startingChat} onClick={newChat}><ActionIcon d={NEW_CHAT_PATH} size={18} /></RailAction>
            {newMenu(true)}
          </div>
          <RailAction testId="rail-join" label={t("join.submit")} title={t("sidebar.joinChat")} onClick={() => setShowNewChat(true)}><ActionIcon d={JOIN_PATH} size={18} /></RailAction>
          <SidebarTasks rail active={location.pathname === "/tasks"} onOpen={openTasks} />
          <SidebarSaved rail active={location.pathname === "/saved"} onOpen={openSaved} />
        </div>
        <div ref={rowsRef} data-testid="chat-rail" aria-busy={!listReady || undefined} className="flex flex-1 flex-col overflow-y-auto overflow-x-hidden py-1">
          {listReady && railRows.map(railItem)}
        </div>
      </> : <>
      {/* Header */}
      <div ref={headerRef} data-labels={givenUp >= 1 ? "off" : undefined} data-wordmark={givenUp >= 2 ? "off" : undefined} data-join={givenUp >= 3 ? "own" : undefined} className="sidebar-header h-14 header-safe shrink-0 flex items-center justify-between px-4 bg-panel-header">
        <div ref={brandRef} className="flex shrink-0"><AppBrand onHome={() => nav.home()} /></div>
        <div ref={actionsRef} className="flex shrink-0 items-center gap-1">
        <div className="grid shrink-0 grid-cols-2 items-stretch gap-1 whitespace-nowrap" data-testid="sidebar-chat-actions">
          {/* New: one click is a chat, as always; the arrow beside it also offers a group. */}
          <div ref={newMenuRef} role="group" aria-label={t("sidebar.new")} data-testid="sidebar-new" className="sidebar-new-split relative flex min-w-0">
            <button onClick={newChat} data-testid="sidebar-new-chat" aria-busy={startingChat || undefined} aria-label={t("sidebar.startChat")} title={t("sidebar.newChat")} className="sidebar-header-action inline-flex min-h-10 min-w-10 touch:min-h-11 touch:min-w-11 flex-1 items-center justify-center gap-1 rounded-s-lg bg-accent p-2 text-sm font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-panel-header"><ActionIcon d={NEW_CHAT_PATH} /><span className="sidebar-action-label">{t("sidebar.newChatShort")}</span></button>
            {/* On a phone (and any touch screen) 32px wide, and a thumb's 44px where a tap lands: that reaches past its
                end, over the gap and Join's start, so New keeps all of its own and the words still fit beside the logo on
                a 375px phone. */}
            <button ref={newMoreRef} onClick={() => setNewMenuOpen(open => !open)} aria-haspopup="true" aria-expanded={newMenuOpen} aria-controls="sidebar-new-menu" aria-label={t("sidebar.newMenu.label")} title={t("sidebar.newMenu.label")} data-testid="sidebar-new-more"
              className="relative inline-flex min-h-10 w-6 touch:min-h-11 touch:w-8 touch:after:absolute touch:after:inset-y-0 touch:after:start-0 touch:after:-end-3 touch:after:content-[''] shrink-0 items-center justify-center rounded-e-lg border-s border-panel-header/25 bg-accent text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-panel-header">
              <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className={`transition-transform ${newMenuOpen ? "rotate-180" : ""}`}><path d="m6 9 6 6 6-6"/></svg>
            </button>
            {newMenu()}
          </div>
          <button onClick={() => setShowNewChat(true)} aria-label={t("join.submit")} title={t("sidebar.joinChat")} className="sidebar-header-action inline-flex min-h-10 min-w-10 touch:min-h-11 touch:min-w-11 shrink-0 items-center justify-center gap-1 rounded-lg p-2 text-sm font-medium text-accent hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"><ActionIcon d={JOIN_PATH} /><span className="sidebar-action-label">{t("sidebar.join")}</span></button>
        </div>
        {/* A wide window folds the list to a rail of pictures, for more room for the open chat. */}
        {!isMobile && <RailToggle ref={toggleRef} collapsed={false} onToggle={toggleCollapsed} />}
        </div>
      </div>
      <ListNotices />
      <InstallHint hasChats={sessions.length > 0 || groups.length > 0} />

      {/* Search. Forced colors drop its fill and ring: there it gets a border instead, its padding 1px less to keep its size.
          The drawn box is a label, so a tap on its magnifier or padding lands in the field, 44 px tall on a touch screen. */}
      <div className="px-3 py-2 bg-sidebar-bg">
        <label className="flex items-center gap-3 bg-search-bg rounded-lg px-3 py-1.5 ring-1 ring-inset ring-field-border forced-colors:border forced-colors:border-[color:CanvasText] forced-colors:px-[11px] forced-colors:py-[5px] has-[input:focus-visible]:outline-2 has-[input:focus-visible]:-outline-offset-2 has-[input:focus-visible]:outline-focus-ring touch:min-h-11">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            className="text-text-muted shrink-0"
            aria-hidden="true"
            focusable="false"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.35-4.35" />
          </svg>
          {/* Named apart from its placeholder, which is gone once typed in. Escape clears it, the focus staying here, as
              the search inside a chat closes on it; with nothing to clear, Escape goes on to whatever else takes it. */}
          <input
            type="search"
            value={field}
            dir={draftDirection(field)}
            onChange={(e) => setSearch(e.target.value)}
            {...composition.inputProps}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || composition.composing(e) || !field) return;
              e.preventDefault();
              e.stopPropagation();
              setSearch("");
            }}
            placeholder={t("sidebar.searchPlaceholder")}
            aria-label={t("sidebar.searchLabel")}
            className="flex-1 bg-transparent border-none text-sm text-text-primary placeholder-text-muted outline-none py-1 [&::-webkit-search-cancel-button]:hidden"
          />
        </label>
      </div>

      <SidebarTasks active={location.pathname === "/tasks"} onOpen={openTasks} />
      <SidebarSaved active={location.pathname === "/saved"} onOpen={openSaved} />

      {/* Chat List */}
      <div ref={rowsRef} className="flex-1 overflow-y-auto" data-testid="chat-list" data-drag-scroll="" aria-busy={!listReady || undefined}>
        {/* Until the rows are read, rows' shapes stand where they will be: the list never looks like one with no chats. */}
        <ListRows hidden={listHidden} ready={listReady} order={rowOrder} rows={() => !listReady ? <LoadingRows density={density} /> : <>
        {shownFolders.map((folder, index) => {
          const itsGroups = shownGroups.filter(g => folderOfGroup(g) === folder.id);
          const itsChats = filtered.filter(s => folderOf(s.id) === folder.id);
          return (
            <div key={folder.id} role="group" aria-label={folder.name} data-testid="chat-folder-section" data-folder-drop={folder.id} data-drop-over={reorder.over === folder.id || undefined} className={dropMark(folder.id).trim() || undefined}>
              <ChatFolderHeader folder={folder} sessions={itsChats.filter(s => s.id !== activeSessionId)} groups={itsGroups.filter(g => g.id !== activeGroupId)} place={{ index, count: shownFolders.length }}
                ordered={!!orderOf(folder.id)?.length} onByLatest={() => setSectionOrder(folder.id, [])}
                onToggle={() => setFolderFolded(folder.id, !folder.folded)} />
              {!folder.folded && <div id={folderChatsId(folder.id)} data-testid="chat-folder-chats">
                {itsGroups.filter(invitationRow).map(groupRow)}
                {(folderRows.get(folder.id) ?? []).map(row => (row.group ? groupRow(row.group) : chatRow(row.session!)))}
                {itsGroups.length === 0 && itsChats.length === 0 && <p data-testid="chat-folder-empty" className="m-0 px-3 py-3 text-[13px] text-text-muted">{t("sidebar.folder.empty")}</p>}
              </div>}
            </div>
          );
        })}
        {/* The chats and groups in no folder. With folders it is where a dragged row comes out of one: its heading
            shows while a row is in the hand even when nothing is in it yet. */}
        <div data-testid="chat-folder-loose" {...(shownFolders.length > 0 && { "data-folder-drop": "", "data-drop-over": reorder.over === null || undefined })} className={dropMark(null).trim() || undefined}>
          {shownFolders.length > 0 && (looseGroups.length > 0 || loose.length > 0 || reorder.dragging !== undefined) && (
            <OtherChatsHeader folded={looseFolded} sessions={loose.filter(s => s.id !== activeSessionId)} groups={looseGroups.filter(g => g.id !== activeGroupId && !invitationRow(g))}
              onToggle={() => setOthersFolded(!looseFolded)} />
          )}
          {/* An invitation to a group is answered from its row: it stays in sight, folded or not. */}
          {looseFolded ? looseGroups.filter(invitationRow).map(groupRow) : (
            <div id={OTHER_CHATS_ID} data-testid="chat-folder-others-rows">
              {byFolders ? <>
                {looseGroups.filter(invitationRow).map(groupRow)}
                {looseRows.map(row => (row.group ? groupRow(row.group) : chatRow(row.session!)))}
              </> : <>
                {looseGroups.map(groupRow)}
                {loose.map(chatRow)}
              </>}
            </div>
          )}
        </div>
        {filtered.length === 0 && sessions.length === 0 && groups.length === 0 && shownFolders.length === 0 && (
          <div className="flex flex-col items-center justify-center h-full px-8 text-center">
            <div className="text-text-muted mb-4 animate-ghost-boo">
              <svg className="w-12 h-12 mx-auto" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
                <path d="M12 2C7.582 2 4 5.582 4 10v8c0 .75.6 1 1 .6l2-1.6 2 1.6c.4.3.8.3 1.2 0L12 17l1.8 1.6c.4.3.8.3 1.2 0l2-1.6 2 1.6c.4.4 1 .15 1-.6v-8c0-4.418-3.582-8-8-8z"/>
                <circle cx="9" cy="9" r="1.5" fill="#111b21"/>
                <circle cx="15" cy="9" r="1.5" fill="#111b21"/>
              </svg>
            </div>
            <p className="text-text-secondary text-sm mb-1">{t("sidebar.quiet")}</p>
            <p className="text-text-muted text-xs">{t("sidebar.quietHint")}</p>
            {/* On a phone the chat list is the first screen, and the home pane, which says it on a wide screen, is never shown. */}
            {isMobile && (
              <button type="button" data-testid="sidebar-already" onClick={() => openJoinProfile()} className="mt-4 min-h-11 px-2 text-sm text-text-secondary underline underline-offset-4 hover:text-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded">
                {t("devices.join.already")}
              </button>
            )}
          </div>
        )}

        </>} />
        {/* What the search found, read out as it changes: a screen reader hears nothing of the rows coming and going.
            Nothing matches it, neither a chat nor a group: that shows too. */}
        <div role="status" aria-live="polite" data-testid="chat-list-search-status">
          {listReady && search && (foundCount === 0 && (sessions.length > 0 || groups.length > 0) ? (
            <div className="flex items-center justify-center py-10 px-8">
              <p className="text-text-muted text-sm">{t("sidebar.noResults")}</p>
            </div>
          ) : foundCount > 0 && <span className="sr-only">{t(foundCount === 1 ? "sidebar.foundOne" : "sidebar.foundCount", { count: String(foundCount) })}</span>)}
        </div>
      </div>
      </>}

      {/* Draws nothing, and on the rail too it asks to keep the data and takes back a restore stopped half way. */}
      <StorageKeeper hasChats={sessions.length > 0 || groups.length > 0} />
      {/* Out of the list's branches: the installed app's #/new and #/scan open them on the rail too. */}
      {showNewGroup && <NewGroupDialog returnFocus={newMoreRef} onClose={() => setShowNewGroup(false)} onCreated={id => { setShowNewGroup(false); nav.conversation(groupPath(id), { share: "created" }); }} />}
      {showNewFolder && <FolderNameDialog returnFocus={newMoreRef} onClose={() => setShowNewFolder(false)} onSave={name => { createFolder(name); setShowNewFolder(false); setSearch(""); }} />}
      {showNewChat && <JoinDialog focusScan={scanOnOpen} onClose={() => setShowNewChat(false)} onJoin={keys => {const id = ensureSession(keys); setShowNewChat(false); nav.conversation(chatPath(id)); refreshSessions();}}
        onOpenChat={id => { setShowNewChat(false); nav.conversation(chatPath(id)); }}
        onJoinGroup={async link => { const { groupId } = await engine.call("joinGroupByLink", { link }); setShowNewChat(false); nav.conversation(groupPath(groupId)); }} />}
      {confirmDeleteId && <DeleteChatDialog
        name={(() => { const target=sessions.find(s=>s.id===confirmDeleteId); return `${target?.label || target?.nick || t("common.unnamedContact", { key: contactTag(target?.peerPubKeyB64 ?? confirmDeleteId) })} · ${publicKeyLabel(target?.peerPubKeyB64 ?? confirmDeleteId)}`; })()}
        onClose={() => setConfirmDeleteId(null)}
        callOn={deleteOnCall}
        peerKey={sessions.find(s=>s.id===confirmDeleteId)?.peerPubKeyB64}
        onConfirm={() => { const id=confirmDeleteId; if (chatOnCall(id)) return; declineRingIn(id); deleteSession(id); setChatFolder(id, undefined); forgetChatNotices(id, chatPath(id)); stopPlayingFrom(chatPath(id), activeSessionId===id); setConfirmDeleteId(null); refreshSessions(); window.dispatchEvent(new Event("session-updated")); if(activeSessionId===id) nav.home(); }} />}
      {!isMobile && <AccountBar rail={collapsed} />}

      {/* Resize Handle */}
      {!collapsed && <div
        data-testid="sidebar-resize"
        onMouseDown={handleResizeStart}
        className="max-md:hidden absolute top-0 end-0 w-1 h-full cursor-col-resize z-10 hover:bg-accent/40 active:bg-accent/60 transition-colors"
      />}
    </nav>
  );
}
