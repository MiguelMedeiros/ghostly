import { engine } from "@ghostly/browser/platform/engine";
import { getLastReadCount, isEngineBacked, isSessionSyncActive, listShownSessions } from "./storage";

const MIGRATED_KEY = "gb-sessions-imported";
const OLD_MIGRATED_KEY = "ghostly_browser_sessions_imported";

/**
 * Whether every 1:1 chat with history in the engine has been hydrated into `listShownSessions()` on this page.
 *
 * When `startSessionSync` is inactive (standalone UI unit tests), sessions already hold their full state in
 * `localStorage`, so this returns `true` at once. When session sync is active, `EngineServer.attach` posts `state`
 * (`groupsLoaded: true`) before posting each link's `messages`: holding the chat list and app badge until every link
 * with engine activity has hydrated prevents `"No messages"`, missing unread badges, and `createdAt` sort-order
 * flashes on startup, reload, and profile switch.
 */
export function areSessionsHydrated(): boolean {
  if (!isSessionSyncActive()) return true;
  const state = engine.state;
  if (!state?.groupsLoaded) return false;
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
  for (const session of sessions) {
    if (isEngineBacked(session.id)) continue;
    const live = engine.linkByPeer(session.peerPubKeyB64);
    if (!live) continue;
    const awaitingHistory = (live.lastMessageAt ?? 0) > 0
      || !!live.lastReaction
      || (live.identitySharedAt ?? 0) > 0
      || getLastReadCount(session.id) > (session.older ?? 0) + session.messages.length
      || engine.messages.has(live.id);
    if (awaitingHistory) return false;
  }
  return true;
}
