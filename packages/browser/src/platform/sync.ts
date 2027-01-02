import {
  addMessages,
  advanceSessionReadTo,
  anchorReadMark,
  deleteMessages,
  flushEngineUnreadCounts,
  getLastReadCount,
  getLastReadId,
  isEngineBacked,
  isSessionSyncActive,
  saveSession,
  sessionRevision,
  sessionWrites,
  setEngineMessages,
  setSessionReadListener,
  setSessionSyncActive,
  ensureSession,
  findSession,
  forgetInviteCode,
  forgetShownSession,
  getInviteCode,
  getPrefix,
  getUnreadCount,
  isSessionKey,
  listShownSessions,
  loadSession,
  loadShownSession,
  peerDisplayName,
  sessionIdForPeer,
  sessionIdsByPeer,
  chatKeyChanges,
  sessionLinkParams,
  setSessionPeerNick,
  storedPageRows,
  storedSession,
  updateSessionLabel,
  wasDeleted,
} from "../../../../apps/ui/src/lib/storage";
import { clearChatNotification } from "../../../../apps/ui/src/lib/notifications";
import { stopAppsIn } from "../../../../apps/ui/src/lib/apps/open";
import { activeProfileId, chosenProfileId } from "../../../../apps/ui/src/lib/profiles";
import type { ChatMessage, ChatSession } from "../../../../apps/ui/src/lib/types";
import type { AttachMark } from "../shared/rpc";
import type { LinkView, ReactionNote, StoredMessage } from "../shared/types";
import { engine, type ListChanges } from "./engine";
import { forgetServicesOf } from "../host";
import { viewerTag } from "@ghostly/core";
import { replyRef } from "../shared/replies";
import { isRefusalId, paymentRefusal } from "../shared/refusals";
import { isJoinLine } from "../shared/systemLines";

/**
 * The Desktop UI keeps its sessions in localStorage and that stays the list
 * the user sees and edits. The peer keeps the links it runs in IndexedDB. This
 * module keeps the two in step: sessions the UI knows are run by the peer,
 * links the UI forgot are dropped, and what the peer receives lands in the
 * session the way `useChat` stores it on Desktop.
 */
// Outside the `ghostly` prefix on purpose: "Clear all data" removes every key
// under it, and without this marker the links the user just let go would be
// imported again as chats. The old name still counts as imported.
const MIGRATED_KEY = "gb-sessions-imported";
const OLD_MIGRATED_KEY = "ghostly_browser_sessions_imported";
const FORGET_AFTER_MS = 15_000;

export function notifySessionsChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("session-updated"));
}

/**
 * A chat's whole list mirrored (the engine posts every chat's at attach, one at a time; a history asked for): one
 * `session-updated` for all of them, not one each. Each runs a reconcile (a walk of every stored key) and every reader:
 * one per chat with a new row was about 17 s at 2,000 chats. Histories made whole again after a reload store nothing new:
 * the chat list has nothing to show, but an open chat has older messages to read. What the change tick tells is told at once.
 */
let soon: ReturnType<typeof setTimeout> | undefined;
function notifySoon(): void {
  soon ??= setTimeout(() => {
    soon = undefined;
    notifySessionsChanged();
  }, 50);
}

/**
 * Each engine update, `session-updated` and the 5 s tick reads the sessions all, as the chat list, the badge and the open
 * chat do, through the page's one cache (`listShownSessions`): a long chat's session is parsed again only when what is
 * stored for it changed, once for all of them. Those sessions are not changed in place here: a copy is, saved, and the
 * chat forgotten (read again), so a write that failed does not linger as if it had been made.
 */
function forget(sessionId: string): void {
  forgetShownSession(sessionId);
}

/**
 * The chat with this contact, as the page's cache holds it: not to be changed in place. Found by the chats' keys and
 * read alone: every link is mid-sync at a start, and a read of every chat per link grew with the square of the chats.
 */
export function sessionForPeer(peerPubKeyZ32: string): ChatSession | undefined {
  const id = sessionIdForPeer(peerPubKeyZ32);
  return (id && loadShownSession(id)) || undefined;
}

/**
 * The chats' keys by contact, read once (`sessionIdsByPeer`) and kept while no chat is stored under a new key or removed:
 * by this page (`chatKeyChanges`), by another (its `storage` event, or a count of keys that moved), in this profile.
 */
let chatsByPeer: { prefix: string; changes: number; keys: number; sessionOf: (peerPubKeyZ32: string) => string | undefined } | undefined;

/**
 * `sessionForPeer`, for the mirror. An attach (the web app's start, the extension's pages once its peer started again)
 * brings every chat's newest page one after the other, and each looked for its chat through every stored key: the
 * chats times the keys (8M key reads at 2,000 chats). Which of a contact's chats is still chosen as the list shows them when
 * asked; a contact whose chat is not among those read, or whose chat cannot be read, is looked for the one way, and a
 * chat found then has them read again.
 */
function mirroredSession(peerPubKeyZ32: string): ChatSession | undefined {
  const prefix = getPrefix(), changes = chatKeyChanges(), keys = localStorage.length;
  if (chatsByPeer?.prefix !== prefix || chatsByPeer.changes !== changes || chatsByPeer.keys !== keys) {
    chatsByPeer = { prefix, changes, keys, sessionOf: sessionIdsByPeer() };
  }
  const id = chatsByPeer.sessionOf(peerPubKeyZ32);
  const shown = id && loadShownSession(id);
  if (shown) return shown;
  const found = sessionForPeer(peerPubKeyZ32);
  if (found) chatsByPeer = undefined;
  return found;
}

/** A row of the engine's as the pages hold it. The rows it draws as the app's own lines are `isSystemLine`'s (shared/systemLines.ts). */
export function toChatMessage(message: StoredMessage, peerPubKeyZ32: string, myPubKeyZ32: string, modern = false): ChatMessage {
  const isJoin = isJoinLine(message);
  // A payment of the contact's this app refused: the app's own line, not the contact's (stored as theirs for the CLI).
  const notice = paymentRefusal(message);
  return {
    id: message.id,
    delivery: message.delivery,
    deliveryError: message.deliveryError,
    text: message.text,
    sender: isJoin || notice ? "system" : message.sender,
    ...(notice && { notice }),
    timestamp: message.timestamp,
    ...(message.sentAt !== undefined && { sentAt: message.sentAt }),
    nick: message.nick,
    file: message.file,
    paymentId: message.paymentId,
    ...(message.preview && { preview: message.preview }),
    ...(modern && replyRef(message) && { ref: replyRef(message) }),
    ...(message.replyTo && { replyTo: message.replyTo }),
    ...(message.reactions && { reactions: message.reactions }),
    ...(message.edit && { edit: message.edit }),
    ...(message.forwarded && { forwarded: message.forwarded }),
    ...(message.unconfirmed && { unconfirmed: true as const }),
    ...(message.card && { card: message.card }),
    ...(message.escrowProtocol !== undefined && { escrowProtocol: message.escrowProtocol }),
    meta: modern ? undefined : {
      dhtKey: peerPubKeyZ32,
      encryptedPayloadLength: 0,
      dnsRecords: message.via === "datalink" ? ["webrtc"] : ["_msgs", "_ts", "_ack"],
      packetTimestamp: message.timestamp,
    },
    ...(isJoin && { systemEvent: { type: "join" as const, pubKey: message.sender === "me" ? myPubKeyZ32 : peerPubKeyZ32 } }),
  };
}

/**
 * Whether the mirror writes this message of the engine's into the chat's in-memory session. Reviewed payments,
 * forwards, outgoing files, join notices, contact-request greetings, and compatibility-chat sends (`me_<timestamp>`)
 * originate in or are persisted by the engine without text delivery state; paired-chat drafts without delivery stay untouched.
 */
const mirrorable = (message: StoredMessage, paired = false) =>
  message.sender === "peer"
  || !!message.delivery
  || !!message.paymentId
  || !!message.forwarded
  || !!message.file
  || isJoinLine(message)
  || message.id.startsWith("me_contact_")
  || (!paired && /^me_\d+(\.\d+)?$/.test(message.id));

function mirrorableIds(messages: readonly StoredMessage[], paired: boolean): string[] {
  const ids: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (mirrorable(m, paired)) ids.push(m.id);
  }
  return ids;
}

/**
 * Where these rows are among the session's messages, by id. Searched from the end, where what changes mostly is, and
 * without a map of the whole history: a row that arrived is not there, and the search goes through it all.
 */
function placesOf(messages: readonly ChatMessage[], rows: readonly StoredMessage[]): Map<string, number> {
  const wanted = new Set(rows.map((m) => m.id));
  const at = new Map<string, number>();
  for (let i = messages.length - 1; i >= 0 && at.size < wanted.size; i--) if (wanted.has(messages[i].id)) at.set(messages[i].id, i);
  return at;
}

/** What each link's messages were last mirrored from: the list, and the session's revision and metadata after. */
const mirrored = new Map<string, { messages: StoredMessage[]; sessionId: string; rev: number; stored: string | null }>();

/** Whether this link's last mirror went into this chat's session, and nothing has written the session since. */
function untouched(linkId: string, chat: string): boolean {
  const last = mirrored.get(linkId);
  return last?.sessionId === chat && sessionRevision(chat) === last.rev && storedSession(chat) === last.stored;
}

/** Whether this list was mirrored into this session already, and nothing has written the session since. */
function mirroredAlready(linkId: string, messages: StoredMessage[]): boolean {
  const last = mirrored.get(linkId);
  return last?.messages === messages && untouched(linkId, last.sessionId);
}

/**
 * Mirrors a list not mirrored yet. The engine's state and the page's change tick (`engine.ts` `tellChanges`) both tell
 * of a message that arrived, the state often first: the list is mirrored once.
 */
function mirrorNew(linkId: string, messages: StoredMessage[], changes?: ListChanges): void {
  if (!mirroredAlready(linkId, messages)) mirrorMessages(linkId, messages, changes);
}

function mirrorMessages(linkId: string, messages: StoredMessage[], changes?: ListChanges): void {
  scrubLegacyMark();
  const link = engine.state?.links.find((l) => l.id === linkId);
  let shown = link && mirroredSession(link.peerPubKeyZ32);
  if (!link || !shown) return;
  const paired = !!link.profile;
  const firstHydration = mirrored.get(linkId)?.sessionId !== shown.id;
  const unblockedHydration = !isEngineBacked(shown.id) && getLastReadCount(shown.id) > (shown.older ?? 0) + shown.messages.length;
  const incremental = changes && !shown.older && mirrored.get(linkId)?.messages === changes.from && untouched(linkId, shown.id) ? changes : undefined;
  // Claim the session for the engine with the mirrorable message ids: scrubs only engine-held rows from `localStorage`
  // while keeping page-only rows (call lines and any legacy pre-engine rows).
  const keptBeforeMark = untouched(linkId, shown.id);
  shown = setEngineMessages(shown.id, mirrorableIds(incremental ? incremental.messages : messages, paired)) ?? shown;
  if (keptBeforeMark && mirrored.has(linkId)) {
    mirrored.set(linkId, { ...mirrored.get(linkId)!, rev: sessionRevision(shown.id), stored: storedSession(shown.id) });
  }
  // A row the engine says it deleted (its author deleted it for everyone, WISP 400 § Delete for everyone) goes from the
  // chat as a delete here does: the row, its id kept so it is not taken again, its place in the read count. Only what
  // the change tick names, or the ids a whole list says the engine deleted (a removal no page heard, as on the
  // extension with none open): a whole list without a row may be one a page has not caught up with (two pages of the
  // extension over one storage), and a row the engine never had (a call's line) is the chat's own.
  const named = changes ? changes.deleted : engine.deletedIds.get(linkId) ?? [];
  const here = named.length ? new Set(shown.messages.map((m) => m.id)) : undefined;
  const gone = named.filter((id) => here!.has(id));
  if (gone.length) {
    // Out of the session held here, not one read again (a parse and a merge of a chat of thousands), and as the list
    // last mirrored left it but for these rows: what changes next is still all the mirror below looks at.
    const kept = untouched(linkId, shown.id);
    shown = deleteMessages(shown.id, gone, shown) ?? shown;
    forget(shown.id);
    if (kept) mirrored.set(linkId, { ...mirrored.get(linkId)!, rev: sessionRevision(shown.id), stored: storedSession(shown.id) });
    if (changes) notifySessionsChanged(); else notifySoon();
    // Nothing unread left: the chat's notification goes, as reading the chat takes it (the Android and Linux apps keep one).
    if (!getUnreadCount(shown)) clearChatNotification(shown.id);
  }
  // Changed here (its rows, its sort, what is added), never the one the other readers hold.
  const session: ChatSession = { ...shown, messages: shown.messages.slice() };

  // What changed since the list the last mirror of this link went through, into this session as it left it (whole):
  // the rest is in the session already, so only those rows are looked at. A message arriving in a chat of thousands
  // costs what it does in a short one.
  const since = changes && !session.older && mirrored.get(linkId)?.messages === changes.from && untouched(linkId, session.id) ? changes : undefined;
  const whole = engine.whole(linkId);
  let olderAnchored = false;
  if (!whole) {
    // Only the chat's newest page from the engine (every host's pages, at attach): when the session holds no
    // non-call rows yet on this page (`firstHeld(session) === Infinity`), anchor `older` from the stored read mark,
    // or ask for the whole history when the page does not reach back far enough, or when the chat's stored record
    // keeps a message from before the page (`storedBefore`): its whole history lets the record go to metadata only.
    if (firstHeld(session) === Infinity && firstHydration) {
      olderAnchored = anchorPartialOlder(session, messages);
    } else if (!reachesBack(session, messages) || storedBefore(session.id, messages)) {
      engine.askWhole(linkId);
    }
  }
  const partial = !!session.older;
  // A row of that page from before the first the session holds is one it left out (counted in `older`): not added again.
  const heldFrom = !whole && partial && firstHeld(session) !== Infinity ? firstHeld(session) : -Infinity;
  const at = since ? placesOf(session.messages, since.messages) : new Map(session.messages.map((m, i) => [m.id, i]));
  const added: ChatMessage[] = [];
  let dirty = olderAnchored, moved = false;
  for (const message of since ? since.messages : messages) {
    const i = at.get(message.id);
    const previous = i === undefined ? undefined : session.messages[i];
    // A row that changes is a new object, never the old one changed: the old one may be what a bubble on screen was drawn
    // from, and bubbles compare rows by content, so one changed in place would compare equal to itself and not be drawn again.
    let next: ChatMessage | undefined;
    const change = () => (next ??= { ...previous! });
    // Reactions change rows of any kind, mine included (WISP 400 § Reactions).
    const reacted = !!previous && (!!previous.reactions || !!message.reactions) && JSON.stringify(previous.reactions ?? null) !== JSON.stringify(message.reactions ?? null);
    if (reacted) change().reactions = message.reactions;
    // A reply's quote as the engine holds it now: one whose original was deleted for everyone keeps its id and loses its
    // words (WISP 400 § Delete for everyone), and the in-memory copy here must not keep them.
    if (previous && message.replyTo && JSON.stringify(previous.replyTo ?? null) !== JSON.stringify(message.replyTo)) change().replyTo = message.replyTo;
    const mapped = () => toChatMessage(message, link.peerPubKeyZ32, link.myPubKeyZ32, !!link.profile);
    // A received row the engine gave a place to after this chat had it (one stored, before places were kept, under a
    // time that had not come yet: engine/arrival.ts): its place here follows, with the time its sender said.
    if (previous && message.sender === "peer" && previous.timestamp !== message.timestamp) {
      const row = change();
      row.timestamp = message.timestamp;
      if (message.sentAt !== undefined) row.sentAt = message.sentAt;
      moved = true;
    }
    // A file that waited for the contact and went live: the engine's row has no delivery since, the row here loses its
    // waiting state with it (only the engine sets it; a text of mine keeps the status the chat gave it).
    if (previous?.delivery === "waiting" && message.sender === "me" && !message.delivery) {
      const row = change();
      delete row.delivery;
      delete row.deliveryError;
    }
    const canMirror = mirrorable(message, !!link.profile);
    if (previous && canMirror) {
      if (message.delivery && (previous.delivery !== message.delivery || previous.deliveryError !== message.deliveryError)) {
        change().delivery = message.delivery;
        change().deliveryError = message.deliveryError;
      }
      // An edit (WISP 400 § Edits): the new text in place, never a new message, so nothing counts as unread.
      if (message.edit && (previous.edit?.seq !== message.edit.seq || !!previous.edit?.pending !== !!message.edit.pending || !!previous.edit?.unconfirmed !== !!message.edit.unconfirmed)) {
        const row = change();
        row.text = message.text;
        row.edit = message.edit;
        if (message.preview) row.preview = message.preview; else delete row.preview;
        // A status card belongs to its version (WISP 405 · Status Cards): the edit's, or none.
        if (message.card) row.card = message.card; else delete row.card;
      }
      // A contact request's text, confirmed by its requester's app since (WISP 8xx § Accept).
      if (!!previous.unconfirmed !== !!message.unconfirmed) {
        if (message.unconfirmed) change().unconfirmed = true; else delete change().unconfirmed;
      }
      if (previous.escrowProtocol !== message.escrowProtocol) {
        if (message.escrowProtocol !== undefined) change().escrowProtocol = message.escrowProtocol;
        else delete change().escrowProtocol;
      }
      // Only a joined line has one; the others are not mapped again. A row of the contact's is that line only as the
      // engine says (`isJoinLine`): one mirrored as it from its words alone is their message again.
      const systemEvent = isJoinLine(message) ? mapped().systemEvent : undefined;
      if (systemEvent && previous.systemEvent?.pubKey !== systemEvent.pubKey) change().systemEvent = systemEvent;
      if (message.sender === "peer") {
        if (systemEvent && previous.sender !== "system") change().sender = "system";
        else if (!systemEvent && previous.systemEvent?.type === "join") {
          const row = change();
          row.sender = "peer";
          delete row.systemEvent;
        }
      }
      // A refused payment's line as the engine's row says it (shared/refusals.ts): one mirrored before its values were
      // kept as the contact's, or a contact's text under its id mirrored as the app's line. The UI reads only this.
      if (isRefusalId(message.id)) {
        const { sender, notice } = mapped();
        if (previous.sender !== sender || JSON.stringify(previous.notice ?? null) !== JSON.stringify(notice ?? null)) {
          const row = change();
          row.sender = sender;
          if (notice) row.notice = notice; else delete row.notice;
        }
      }
    }
    if (next) {
      session.messages[i!] = next;
      dirty = true;
    }
    if (previous || !canMirror || message.timestamp <= heldFrom) continue;
    added.push(mapped());
  }
  if (moved) session.messages.sort((a, b) => a.timestamp - b.timestamp);
  // On first hydration from the engine, reflect the latest known message or call-line timestamp when no rows were added.
  const latestAt = Math.max(link.lastMessageAt ?? 0, session.messages[session.messages.length - 1]?.timestamp ?? 0);
  if (firstHydration && !added.length && latestAt > (session.lastSyncAt ?? 0)) {
    session.lastSyncAt = latestAt;
    dirty = true;
  }
  const noted = noteReaction(session, link);
  let changed = dirty || noted;
  if (partial && whole && !added.length) {
    delete session.older;
    dirty = true;
    changed = true;
  }
  if (dirty || noted) saveSession(session);
  if (added.length) {
    const before = session.messages.length;
    const updated = addMessages(session.id, added, partial && whole, session, firstHydration && !changes);
    if (updated) {
      session.messages = updated.messages;
      session.lastSyncAt = updated.lastSyncAt;
      if (!updated.older) delete session.older;
    }
    if (session.messages.length !== before || (partial && whole)) changed = true;
  }
  // The chat whole on this page for the first time: a read message deleted for everyone where no page held it (with no
  // tab of the extension open) still had its place counted in the read mark, and a message after it read as read.
  if ((firstHydration || partial) && whole && anchorReadMark(session)) changed = true;
  if (mirrorPeerNick(session, link)) changed = true;
  if (mirrorIdentityShare(session, link)) changed = true;
  if (dirty || added.length || changed) forget(session.id);
  if (applyCompanionReadCursors(false)) changed = true;
  mirrored.set(linkId, { messages, sessionId: session.id, rev: sessionRevision(session.id), stored: storedSession(session.id) });
  if ((changed || unblockedHydration) && !changes) notifySoon();
  else if (changed) notifySessionsChanged();
}

/**
 * Anchors `session.older` for a session with no non-call rows yet on this page receiving a partial `newestPage`
 * (`more: true`, as on extension tabs). When the last-read message id (`read_id_<sessionId>`) is on the page, `older`
 * is exact without asking for the whole history; otherwise `older` stays positive while `askWhole` fetches the full
 * history once.
 */
function anchorPartialOlder(session: ChatSession, page: StoredMessage[]): boolean {
  const read = getLastReadCount(session.id);
  const readId = getLastReadId(session.id);
  if (read > 0 && readId) {
    for (let i = page.length - 1; i >= 0; i--) {
      if (page[i]!.id === readId) {
        const callsBeforeRead = session.messages.filter((m) => m.timestamp <= page[i]!.timestamp).length;
        const mergedRead = i + 1 + callsBeforeRead;
        if (read >= mergedRead) {
          if (read > mergedRead) session.older = read - mergedRead;
          else delete session.older;
          return true;
        }
      }
    }
  }
  const baseline = session.older ?? read;
  session.older = Math.max(1, baseline > page.length ? baseline - page.length : 1);
  engine.askWhole(page[0]?.linkId ?? "");
  return true;
}

/**
 * Whether a chat's newest page from the engine and what its session holds make its whole history together. A session
 * that left nothing out holds every row before the page if it starts at or before it (this page had the whole history
 * already). One that left older rows out (`older`) must hold none from before the page but a call's line (never the
 * engine's): where those rows are in the engine's history is not known here.
 */
function reachesBack(session: ChatSession, page: StoredMessage[]): boolean {
  if (!page.length) return false;
  const from = page[0].timestamp;
  if (!session.older) return firstHeld(session) <= from;
  return firstHeld(session) !== Infinity && session.messages.every((m) => m.timestamp >= from || !!m.callEvent);
}

/**
 * Whether the chat's `localStorage` record still keeps a message from before the engine's newest page of it (one
 * mirrored there before the engine kept the chat): whether the engine holds it only its whole history tells, and the
 * record lets it go once that comes (`setEngineMessages`). A newer one the page would have held; a call's line is the
 * page's own.
 */
function storedBefore(sessionId: string, page: StoredMessage[]): boolean {
  const from = page[0]?.timestamp;
  return from !== undefined && storedPageRows(sessionId).some((m) => !m.callEvent && m.timestamp < from);
}

/** The time of the oldest message a session holds that is not a call's line; none, Infinity. */
function firstHeld(session: ChatSession): number {
  return session.messages.find((m) => !m.callEvent)?.timestamp ?? Infinity;
}

/**
 * Each chat's reaction note as the engine last said it, by link, and from which connection's state (`engine.stateLost`):
 * what tells a take-back from a line kept from before. A peer started again under this page (the extension's) never said it.
 */
const engineNotes = new Map<string, { note: ReactionNote; lost: number }>();

/** The same reaction: who, on which message, which emoji, when (its line may quote an edit since). */
const sameReaction = (a: ReactionNote | undefined, b: ReactionNote | undefined) =>
  !!a && !!b && a.by === b.by && a.message === b.message && a.emoji === b.emoji && a.at === b.at;

/**
 * The chat's latest reaction, for the chat list: its note, and its place, as a message would move it. Not a message,
 * so the unread count stays. Put on this session, not saved: whoever holds it saves it. A note that quotes a message
 * deleted here is never kept: the engine's next one (the reaction before it that stands, or none) takes its place.
 */
function noteReaction(session: ChatSession, link: LinkView): boolean {
  const note = link.lastReaction;
  const heard = engineNotes.get(link.id);
  const said = heard && heard.lost === engine.stateLost ? heard.note : undefined;
  if (note) engineNotes.set(link.id, { note, lost: engine.stateLost });
  else engineNotes.delete(link.id);
  const deleted = (n: ReactionNote | undefined) => !!n?.message && !!session.deletedIds?.includes(n.message);
  const shown = deleted(session.lastReaction) ? undefined : session.lastReaction;
  // The engine said the one shown and now says an older one, or none: that reaction was taken back. A line the session
  // kept from before a start, which the engine never said (a long chat's first page holds no reaction), stays.
  const takenBack = !!shown && sameReaction(said, shown) && !sameReaction(note, shown);
  // A newer reaction, or the same one whose message was edited since (its line quotes the text).
  if (!note || deleted(note) || (!takenBack && (note.at < (shown?.at ?? 0) || (note.at === shown?.at && note.snippet === shown.snippet)))) {
    if (takenBack) {
      delete session.lastReaction;
      return true;
    }
    if (shown === session.lastReaction) return false;
    delete session.lastReaction;
    return true;
  }
  session.lastReaction = note;
  session.lastSyncAt = Math.max(session.lastSyncAt ?? 0, note.at);
  return true;
}

/**
 * Saves a write of the sync's own to a chat that changes none of its messages (its mode, its reaction note): the list
 * last mirrored into it stays mirrored, and the next engine state does not mirror it again over the whole history.
 */
function saveKeepingMirrored(linkId: string, session: ChatSession): void {
  const last = mirrored.get(linkId);
  const kept = !!last && untouched(linkId, session.id);
  saveSession(session);
  if (kept) mirrored.set(linkId, { ...last, rev: sessionRevision(session.id), stored: storedSession(session.id) });
}

/**
 * The contact's latest identity share, for the chat list: its preview ("Shared an identity") and its place, as a
 * message would move it. Not a message, so the unread count stays (it counts messages).
 */
function mirrorIdentityShare(session: ChatSession, link: LinkView): boolean {
  const at = link.identitySharedAt;
  if (!at || at <= (session.identitySharedAt ?? 0)) return false;
  const fresh = loadSession(session.id);
  if (!fresh) return false;
  fresh.identitySharedAt = at;
  fresh.lastSyncAt = Math.max(fresh.lastSyncAt ?? 0, at);
  saveSession(fresh);
  session.identitySharedAt = at;
  forget(session.id);
  return true;
}

/**
 * The name the contact told the peer (on a paired session, or in a legacy chat's record) is the one the chat
 * list and header show, unless the chat was renamed here.
 */
function mirrorPeerNick(session: ChatSession, link: LinkView): boolean {
  if (link.peerNick === undefined) return false;
  // Already that name: the session is not read again to find out.
  if (session.nickSource === "profile" && session.nick === peerDisplayName(link.peerNick)) return false;
  return setSessionPeerNick(session.id, link.peerNick);
}

const ensuring = new Set<string>();

/** Links the engine was told this page keeps a chat for (`noteChats`), this page life; and those on their way. */
const chatsNoted = new Set<string>();
const chatsNoting = new Set<string>();

/**
 * Tells the engine which links have their chat here: its record of it outlives a read of this page's storage that comes
 * back without the chats (a restart while another instance still held it), and the first-run import reads it.
 */
function noteChats(linkIds: string[]): void {
  const fresh = linkIds.filter((id) => !chatsNoted.has(id) && !chatsNoting.has(id));
  if (!fresh.length) return;
  for (const id of fresh) chatsNoting.add(id);
  engine
    .call("noteChats", { linkIds: fresh })
    .then(() => { for (const id of fresh) chatsNoted.add(id); }, () => {})
    .finally(() => { for (const id of fresh) chatsNoting.delete(id); });
}

/** The first-run import under way: every reconcile meanwhile waits for it, none starts its own. */
let importing: Promise<boolean> | undefined;
/**
 * No import before this time. One that could not finish is tried again later each time, 4 s then twice as long up to
 * 5 min (its old rows may never read back: each try sends every link's keys over the RPC), and sooner once a chat is
 * stored or deleted (`importSoon`). `importDue` is the time the waits alone set.
 */
let importAfter = 0;
let importDue = 0;
const IMPORT_AGAIN_MS = 4_000;
const IMPORT_AGAIN_MAX_MS = 5 * 60_000;
/** The wait after the next import that cannot finish. */
let importWait = IMPORT_AGAIN_MS;
/** When the last import ran. */
let importTried = 0;
/** An import already came sooner since the last one the waits set: no other one until that wait ends. */
let importSooner = false;

function importLinks(): Promise<boolean> {
  return (importing ??= importOnce().finally(() => { importing = undefined; }));
}

/**
 * A chat stored or deleted (by this page or another): the old rows the import waits for may read back now, so it runs
 * again 4 s after the last at the soonest. Once per wait: a chat busy with messages does not make it a poll.
 */
function importSoon(): void {
  if (importSooner) return;
  importSooner = true;
  importAfter = Math.min(importAfter, importTried + IMPORT_AGAIN_MS);
}

/** When the next import may run, after one that finished (`done`) or not. */
function importRan(done: boolean, started: number): void {
  const now = Date.now();
  importTried = now;
  importSooner = !done && started < importDue;
  if (done) importWait = IMPORT_AGAIN_MS;
  importDue = importAfter = now + importWait;
  if (!done) importWait = Math.min(importWait * 2, IMPORT_AGAIN_MAX_MS);
}

/**
 * Links made before the UI kept sessions (or by another Ghostly page) become chats, once: true once done and marked.
 * Never a second chat for a link that has one: one stored here (read again after the engine's answer, so one stored
 * meanwhile counts), or one the engine was told this page keeps (`hasChat`) while this page's storage read without it.
 * The mark is not written then: the read was not the whole storage, and no link goes for want of a chat (below) until
 * a later import finds them, but one whose chat was deleted here.
 */
async function importOnce(): Promise<boolean> {
  const started = Date.now();
  let changed = false;
  let done = false;
  try {
    let unread = false;
    for (const link of await engine.call("exportLinks")) {
      if (findSession(link.seedB64, link.peerPubKeyZ32)) continue;
      if (link.hasChat) { unread = true; continue; }
      const id = ensureSession(
        { profile: link.profile, deliveryMode: link.deliveryMode, seedB64: link.seedB64, peerPubKeyB64: link.peerPubKeyZ32, encKeyB64: link.encKeyB64 },
        { inviteCode: link.inviteCode, createdAt: link.createdAt },
      );
      changed = true;
      if (link.label) updateSessionLabel(id, link.label);
    }
    if (unread) return false;
    localStorage.setItem(MIGRATED_KEY, "1");
    changed = true;
    done = true;
    return true;
  } catch {
    // No room to store them (or the mark): imported again at the next try. Until then no link goes for want of
    // its chat below.
    return false;
  } finally {
    // Before the event: the reconcile it starts reads the next time.
    importRan(done, started);
    if (changed) notifySessionsChanged();
  }
}
/**
 * The last reconcile that left nothing for later: every chat had its link and every link its chat. With links the same
 * in what it reads and the same sessions (none stored differently since), the next one has nothing to do either.
 */
let settled: { links: LinkView[]; edges?: LinkView[]; prefix: string; writes: number; sessions: ChatSession[] } | undefined;

/**
 * Whether two states' chats (or group edges) are the same in what a reconcile reads of them. Every state is a new object,
 * up to 20 a second while a file moves, and most change nothing here.
 */
function sameLinks(a: readonly LinkView[] | undefined, b: readonly LinkView[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    return x === y || (x.id === y.id && x.peerPubKeyZ32 === y.peerPubKeyZ32 && x.deliveryMode === y.deliveryMode && x.peerNick === y.peerNick
      && x.identitySharedAt === y.identitySharedAt && x.pairing?.peerKey === y.pairing?.peerKey && x.pairing?.status === y.pairing?.status
      && (x.lastReaction === y.lastReaction || JSON.stringify(x.lastReaction ?? null) === JSON.stringify(y.lastReaction ?? null)));
  });
}

/**
 * `fromState`: run for an engine state alone. With links the same as at the last settled reconcile, and no chat stored
 * by this page since (`sessionWrites`), the stored chats are not read back at all. `session-updated`, another page's
 * write (its `storage` event) and the 5 s tick still read them all.
 */
async function reconcile(fromState = false): Promise<void> {
  const state = engine.state;
  if (!state) return;

  if (!localStorage.getItem(MIGRATED_KEY) && localStorage.getItem(OLD_MIGRATED_KEY)) {
    try { localStorage.setItem(MIGRATED_KEY, "1"); } catch { /* no room: the old mark still counts */ }
  }
  let imported = !!localStorage.getItem(MIGRATED_KEY) || !!localStorage.getItem(OLD_MIGRATED_KEY);
  if (!imported && Date.now() >= importAfter) imported = await importLinks();

  const last = settled;
  const linksAsSettled = !!last && last.prefix === getPrefix() && sameLinks(last.links, state.links) && sameLinks(last.edges, state.edges);
  if (fromState && linksAsSettled && last.writes === sessionWrites()) return;
  const sessions = listShownSessions();
  if (linksAsSettled && last.sessions.length === sessions.length) {
    const had = new Set(last.sessions);
    if (sessions.every((s) => had.has(s))) {
      settled = { ...last, links: state.links, edges: state.edges, writes: sessionWrites() };
      return;
    }
  }
  settled = undefined;
  const peers = new Set(sessions.map((s) => s.peerPubKeyB64));
  let renamed = false;
  let later = false;
  const kept: string[] = [];

  for (const shown of sessions) {
    const live = engine.linkByPeer(shown.peerPubKeyB64);
    if (live && !isEngineBacked(shown.id) && !engine.changing(live.id) && engine.messages.has(live.id)) {
      mirrorNew(live.id, engine.messages.get(live.id)!);
    }
    const current = live && isEngineBacked(shown.id) ? loadShownSession(shown.id) ?? shown : shown;
    // Changed here (its delivery mode, its latest reaction or identity share), never the one the other readers hold.
    const session = { ...current };
    if (live) {
      kept.push(live.id);
      // The note of a reaction whose row the change tick still holds goes in with that row, when the tick ends.
      const waiting = engine.changing(live.id);
      if (waiting) later = true;
      const noted = !waiting && noteReaction(session, live);
      if (noted) renamed = true;
      if (noted || session.deliveryMode !== live.deliveryMode) {
        session.deliveryMode = live.deliveryMode;
        // The session the page's cache holds, as stored: not read again.
        saveKeepingMirrored(live.id, session);
        forget(session.id);
      }
      if (mirrorPeerNick(session, live)) renamed = true;
      if (mirrorIdentityShare(session, live)) renamed = true;
    }
    if (session.profile && live?.pairing?.peerKey && ["ready", "waiting"].includes(live.pairing.status)) forgetInviteCode(session.id);
    if (live) continue;
    later = true;
    if (ensuring.has(session.id)) continue;
    ensuring.add(session.id);
    engine
      .call("ensureLink", {
        ...sessionLinkParams(session),
        // The side that made the invite still holds it; the engine learns who invited whom from that.
        inviteCode: getInviteCode(session.id) ?? undefined,
      })
      .catch(() => {})
      .finally(() => ensuring.delete(session.id));
  }
  if (renamed) notifySessionsChanged();
  noteChats(kept);

  for (const link of state.links) {
    if (peers.has(link.peerPubKeyZ32)) continue;
    later = true;
    // One whose chat was deleted here had a chat, whatever the import could read: it goes even while that cannot finish.
    if (!imported && !wasDeleted(link.peerPubKeyZ32)) continue;
    // A link only just made may not have its chat yet; one whose chat was deleted here goes at once.
    if (Date.now() - link.createdAt < FORGET_AFTER_MS && !wasDeleted(link.peerPubKeyZ32)) continue;
    void engine.call("removeLink", { linkId: link.id }).catch(() => {});
    // An app still running in it (a Desktop app window) stops: the engine answers nothing more for this chat.
    stopAppsIn(link.id);
    // What the contact's apps opened from this chat kept on this device goes with it (their origins).
    void forgetServicesOf({ tag: viewerTag(link.myPubKeyZ32) });
  }
  if (!later && !renamed) settled = { links: state.links, edges: state.edges, prefix: getPrefix(), writes: sessionWrites(), sessions };
}

/**
 * Legacy localStorage key where earlier builds persisted `AttachMark` across tabs when chat history was mirrored in
 * `localStorage`. Now each page holds its chat history in memory, so marks are kept per page (`pageMark`) for reconnects
 * within this page only, and any legacy stored mark is removed so a new tab always receives its chats' newest pages.
 */
const legacyMarkKey = () => `${getPrefix()}engine_mark`;
let pageMark: AttachMark | undefined;

function readMark(): AttachMark | undefined {
  return pageMark;
}

function keepMark(mark: AttachMark): void {
  scrubLegacyMark();
  pageMark = { epoch: mark.epoch, mark: mark.mark };
}

function scrubLegacyMark(): void {
  try {
    localStorage.removeItem(legacyMarkKey());
  } catch {
    // storage unavailable
  }
}

/**
 * An app running with a contact blocked here, or on another device: the engine drops their app frames from now on, so it
 * would wait for them for good. It stops, as a call with them ends, whether its chat is loaded or not (a Desktop app
 * window keeps none loaded), and an open still on its way with them never starts. At every state, not once at the
 * block: one started with them since (from a screen shown before it) stops too.
 */
function stopBlockedApps(): void {
  for (const link of engine.state?.links ?? []) if (link.blocked) stopAppsIn(link.id);
}

/**
 * The keys of this side of the groups' edges at the last state that listed them all (`transfersRestored`), with the
 * profile it ran. A key no edge and no link has any more is a group left, deleted here or switched away from (or the
 * member whose edge was its last gone): what its members' apps opened from it kept on this device goes, as a deleted
 * chat's does (their origins, their windows or tabs, their entries on the opened list).
 */
let edgeKeys: { prefix: string; keys: Set<string> } | undefined;

function forgetEdgesGone(): void {
  const state = engine.state;
  // Starting, the engine lists only some. Another page's switch restarts the extension's peer on another profile.
  if (!state?.transfersRestored || chosenProfileId() !== activeProfileId()) { edgeKeys = undefined; return; }
  const prefix = getPrefix();
  const keys = new Set((state.edges ?? []).map((edge) => edge.myPubKeyZ32));
  const last = edgeKeys;
  edgeKeys = { prefix, keys };
  if (last?.prefix !== prefix) return;
  for (const key of last.keys) {
    if (keys.has(key) || state.links.some((link) => link.myPubKeyZ32 === key)) continue;
    void forgetServicesOf({ tag: viewerTag(key) });
  }
}

const MAX_READ_CURSOR_SKEW_MS = 60_000;
let appliedCompanionPrefix = "";
const appliedCompanionCursors = new Map<string, string>();

export function resetCompanionReadCursors(): void {
  appliedCompanionPrefix = "";
  appliedCompanionCursors.clear();
}

export function applyCompanionReadCursors(notify = true): boolean {
  const prefix = getPrefix();
  if (appliedCompanionPrefix !== prefix) {
    appliedCompanionPrefix = prefix;
    appliedCompanionCursors.clear();
  }
  const state = engine.state;
  const cursors = state?.companion?.readCursors;
  if (!state || !cursors) {
    appliedCompanionCursors.clear();
    return false;
  }
  for (const known of [...appliedCompanionCursors.keys()]) {
    if (!(known in cursors)) appliedCompanionCursors.delete(known);
  }
  const maxAllowedTs = Date.now() + MAX_READ_CURSOR_SKEW_MS;
  let advanced = false;
  for (const [scope, cur] of Object.entries(cursors)) {
    if (!Number.isSafeInteger(cur.upToTimestamp) || cur.upToTimestamp < 0) continue;
    const boundedTs = Math.min(cur.upToTimestamp, maxAllowedTs);
    const token = `${boundedTs}:${cur.messageId ?? ""}`;
    if (appliedCompanionCursors.get(scope) === token) continue;
    if (scope.startsWith("chat:")) {
      const linkId = scope.slice(5);
      if (engine.changing(linkId)) continue;
      const link = state.links.find((l) => l.id === linkId);
      const session = (link && mirroredSession(link.peerPubKeyZ32)) ?? loadShownSession(linkId) ?? undefined;
      if (!session) continue;
      if (isSessionSyncActive() && !isEngineBacked(session.id)) continue;
      appliedCompanionCursors.set(scope, token);
      if (advanceSessionReadTo(session.id, boundedTs, cur.messageId)) {
        clearChatNotification(session.id);
        advanced = true;
      }
    } else if (scope.startsWith("group:")) {
      const groupId = scope.slice(6);
      appliedCompanionCursors.set(scope, token);
      const key = `${prefix}group_read_${groupId}`;
      let prev = 0;
      try { prev = Number(localStorage.getItem(key) ?? 0) || 0; } catch { /* ignore */ }
      if (boundedTs > prev) {
        try { localStorage.setItem(key, String(boundedTs)); } catch { /* ignore */ }
        clearChatNotification(`group:${groupId}`);
        advanced = true;
      }
    }
  }
  if (advanced && notify) notifySessionsChanged();
  return advanced;
}

let started = false;

export function startSessionSync(): void {
  if (started) return;
  started = true;
  setSessionSyncActive(true);
  setSessionReadListener((sessionId, upToTimestamp, messageId) => {
    if (!engine.state?.companion?.enabled) return;
    const session = loadShownSession(sessionId);
    const link = session && engine.linkByPeer(session.peerPubKeyB64);
    const linkId = link?.id ?? (engine.state.links.some((l) => l.id === sessionId) ? sessionId : undefined);
    if (!linkId) return;
    void engine
      .call("companionMarkRead", {
        scope: `chat:${linkId}`,
        upToTimestamp,
        ...(messageId ? { messageId } : {}),
      })
      .catch(() => {});
  });
  scrubLegacyMark();
  engine.keepMarks({ read: readMark, keep: keepMark });
  engine.start();
  engine.onMessages(mirrorNew);
  engine.subscribe(() => {
    stopBlockedApps();
    forgetEdgesGone();
    scrubLegacyMark();
    void reconcile(true);
    // A list mirrored already, into a session nothing wrote since, has nothing new (reconcile mirrors the link's names).
    // One whose changes the tick still holds is mirrored when it ends, from what changed only.
    for (const [linkId, messages] of engine.messages) if (!engine.changing(linkId)) mirrorNew(linkId, messages);
    applyCompanionReadCursors();
  });
  // Deleting a chat only touches localStorage; notice it without waiting for the peer to speak. An import that could
  // not finish may find its chats now.
  window.addEventListener("session-updated", () => { importSoon(); void reconcile(); });
  // Another page of this app (a second tab of the extension, whose pages share one peer) wrote a chat's metadata
  // (created, renamed, deleted, or message deletedIds): tell this page's readers to read again.
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === null || isSessionKey(event.key)) {
      if (event.key === null || event.oldValue === null || event.newValue === null) chatsByPeer = undefined;
      notifySessionsChanged();
    }
  });
  const flushUnread = () => flushEngineUnreadCounts();
  window.addEventListener("pagehide", flushUnread);
  window.addEventListener("beforeunload", flushUnread);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushEngineUnreadCounts();
    });
  }
  setInterval(() => void reconcile(), 5_000);
}
