import { engine } from "@ghostly/browser/platform/engine";
import { getLastReadCount, getPrefix, isEngineBacked, isSessionSyncActive, listShownSessions } from "./storage";

const MIGRATED_KEY = "gb-sessions-imported";
const OLD_MIGRATED_KEY = "ghostly_browser_sessions_imported";

/** Profile prefix whose initial 1:1 hydration has completed on this page: latched so later chats never re-hide the list. */
let hydratedPrefix: string | null = null;

/** Resets the initial-hydration latch (used by test setup between runs). */
export function resetSessionHydration(): void {
  hydratedPrefix = null;
}

/**
 * Whether the page's initial 1:1 chats with history in the engine have hydrated into `listShownSessions()`.
 *
 * When `startSessionSync` is inactive (standalone UI unit tests), sessions already hold their full state in
 * `localStorage`, so this returns `true` at once. When session sync is active, `EngineServer.attach` posts `state`
 * (`groupsLoaded: true`) before posting each link's `messages`: holding the first draw of the chat list and app badge
 * until every startup link with engine activity has hydrated prevents `"No messages"`, missing unread badges, and
 * `createdAt` sort-order flashes. Once every listed session either is engine-backed or has its live link in state with
 * no pending history, the latch stays `true` for the profile's life on this page so a chat created mid-run whose link
 * reports activity before its first `messages` event never unmounts the list back into `aria-busy`.
 */
export function areSessionsHydrated(): boolean {
  if (!isSessionSyncActive()) {
    hydratedPrefix = null;
    return true;
  }
  const state = engine.state;
  if (!state?.groupsLoaded) {
    hydratedPrefix = null;
    return false;
  }
  const prefix = getPrefix();
  if (hydratedPrefix === prefix) return true;
  const sessions = listShownSessions();
  if (state.links.length > 0) {
    let imported: boolean;
    try {
      imported = !!localStorage.getItem(MIGRATED_KEY) || !!localStorage.getItem(OLD_MIGRATED_KEY);
    } catch {
      imported = true;
    }
    if (!imported) {
      const peers = new Set(sessions.map((s) => s.peerPubKeyB64));
      if (state.links.some((link) => !peers.has(link.peerPubKeyZ32))) return false;
    }
  }
  let latch = true;
  for (const session of sessions) {
    if (isEngineBacked(session.id)) continue;
    const live = engine.linkByPeer(session.peerPubKeyB64);
    if (!live) {
      latch = false;
      continue;
    }
    const awaitingHistory = (live.lastMessageAt ?? 0) > 0
      || !!live.lastReaction
      || (live.identitySharedAt ?? 0) > 0
      || getLastReadCount(session.id) > (session.older ?? 0) + session.messages.length
      || engine.messages.has(live.id);
    if (awaitingHistory) return false;
  }
  if (latch) hydratedPrefix = prefix;
  return true;
}
