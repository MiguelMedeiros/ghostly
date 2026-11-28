import { engine } from "@ghostly/browser/platform/engine";
import { getLastReadCount, getPrefix, isEngineBacked, isSessionSyncActive, listShownSessions } from "./storage";

const MIGRATED_KEY = "gb-sessions-imported";
const OLD_MIGRATED_KEY = "ghostly_browser_sessions_imported";

/**
 * Maximum time after `groupsLoaded` turns `true` that an unhydrated or unlinked 1:1 session can hold the initial draw.
 * Prevents an orphaned session whose `ensureLink` keeps failing from blocking the chat list and groups forever.
 */
export const HYDRATION_TIMEOUT_MS = 5_000;

/** Profile prefix whose initial 1:1 hydration has completed on this page: latched so later chats never re-hide the list. */
let hydratedPrefix: string | null = null;
let waitingPrefix: string | null = null;
let waitingSince = 0;
let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

function clearFallbackTimer(): void {
  if (fallbackTimer !== null) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
}

function armFallbackTimer(prefix: string, now: number): void {
  if (fallbackTimer !== null) return;
  const remaining = Math.max(0, HYDRATION_TIMEOUT_MS - (now - waitingSince));
  fallbackTimer = setTimeout(() => {
    fallbackTimer = null;
    if (!isSessionSyncActive() || !engine.state?.groupsLoaded || getPrefix() !== prefix) return;
    if (hydratedPrefix === prefix) return;
    hydratedPrefix = prefix;
    if (typeof window !== "undefined") window.dispatchEvent(new Event("session-updated"));
  }, remaining);
}

/** Resets the initial-hydration latch and fallback timer (used when sync stops or in test setup between runs). */
export function resetSessionHydration(): void {
  hydratedPrefix = null;
  waitingPrefix = null;
  waitingSince = 0;
  clearFallbackTimer();
}

/**
 * Whether the page's initial 1:1 chats with history in the engine have hydrated into `listShownSessions()`.
 *
 * When `startSessionSync` is inactive (standalone UI unit tests), sessions already hold their full state in
 * `localStorage`, so this returns `true` at once. When session sync is active, `EngineServer.attach` and `node.start()`
 * can publish `groupsLoaded: true` before 1:1 links enter `state.links` and before each link's `messages` arrive:
 * holding the first draw until every listed session has its live link and initial history prevents `"No messages"`,
 * missing unread badges, and `createdAt` sort-order flashes. Once that first draw completes (or `HYDRATION_TIMEOUT_MS`
 * elapses for a stuck link), the latch stays `true` for the profile's life on this page so chats added mid-run never
 * unmount the list back into `aria-busy`.
 */
export function areSessionsHydrated(): boolean {
  if (!isSessionSyncActive()) {
    resetSessionHydration();
    return true;
  }
  const state = engine.state;
  if (!state?.groupsLoaded) {
    resetSessionHydration();
    return false;
  }
  const prefix = getPrefix();
  if (hydratedPrefix === prefix) return true;

  const now = Date.now();
  if (waitingPrefix !== prefix) {
    waitingPrefix = prefix;
    waitingSince = now;
    clearFallbackTimer();
  }
  if (now - waitingSince >= HYDRATION_TIMEOUT_MS) {
    hydratedPrefix = prefix;
    clearFallbackTimer();
    return true;
  }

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
      if (state.links.some((link) => !peers.has(link.peerPubKeyZ32))) {
        armFallbackTimer(prefix, now);
        return false;
      }
    }
  }
  for (const session of sessions) {
    if (isEngineBacked(session.id)) continue;
    const live = engine.linkByPeer(session.peerPubKeyB64);
    if (!live) {
      armFallbackTimer(prefix, now);
      return false;
    }
    const awaitingHistory = (live.lastMessageAt ?? 0) > 0
      || !!live.lastReaction
      || (live.identitySharedAt ?? 0) > 0
      || getLastReadCount(session.id) > (session.older ?? 0) + session.messages.length
      || engine.messages.has(live.id);
    if (awaitingHistory) {
      armFallbackTimer(prefix, now);
      return false;
    }
  }
  hydratedPrefix = prefix;
  clearFallbackTimer();
  return true;
}
