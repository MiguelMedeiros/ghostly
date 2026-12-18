import { parseCallSignal, signalHasVideo } from "@ghostly/core";
import type { AttentionEvent } from "@ghostly/browser/shared/rpc";
import { attentionOutcome, callRings, chatOfLink, mutedFor } from "../../ui/src/lib/chatMute";
import { firstMentionOfBurst, firstOfBurst } from "../../ui/src/lib/cues";
import type { NotificationSettings } from "../../ui/src/lib/settings";
import { addMissedCall, getPrefix, missedCallText } from "../../ui/src/lib/storage";
import { profileWords } from "./viewerWords";
import type { RuntimeMessage } from "./messages";

/*
 * The peer runs with no Ghostly tab open (docs/BROWSER.md), and only a tab's AttentionFeedback told the person of a new
 * message: one that came with every tab closed showed nothing until Ghostly was opened. The engine hands the peer what
 * no tab heard (`EngineServer.unheardAttention`), and the peer says it as a tab would have: the same generic words, under
 * the same rules (Settings → Notifications, a muted chat, a mention through a group's mute), with no chat open and no tab
 * in sight. Only the worker has `chrome.notifications`: the peer asks it to show one (background.ts `showNotice`). Loaded
 * by the peer (offscreen.ts) only when that happens, so its start carries no dictionary.
 */

/** As AttentionFeedback: an event older than this is a replay, not news. */
const LIVE_MS = 5000;

/**
 * Tells the person of an event no tab heard, when a tab would have shown a notification for it. `chatView`: the view of
 * the one 1:1 chat an event that may be shown is about (`GhostlyNode.chatView`), not the engine's whole state, which
 * builds every chat's and group's (3.7 ms at 300 chats, for each message of a burst).
 */
export async function noticeUnheard(event: AttentionEvent, chatView: (linkId: string) => { id: string; peerPubKeyZ32: string } | undefined): Promise<void> {
  if (Date.now() - event.at > LIVE_MS) return;
  const settings = notificationSettings();
  // Muted or not: nothing a muted chat shows is shown when it is not.
  if (!attentionOutcome(event.type, false, settings, true).notice) return;
  const view = event.linkId && !event.linkId.startsWith("group:") ? chatView(event.linkId) : undefined;
  const chat = chatOfLink(event.linkId, view ? [view] : []);
  const outcome = attentionOutcome(event.type, mutedFor(chat, !!event.mention), settings, true);
  if (!outcome.notice) return;
  // No tab plays the message's sound (AttentionFeedback): the notification asks for the system's, under the same rules,
  // once a burst. A reaction stays quiet, as in a tab.
  const sound = outcome.sound && event.type !== "reaction" && (event.mention ? firstMentionOfBurst : firstOfBurst)(chat ?? event.linkId ?? "");
  const { t } = await profileWords();
  const body = event.type === "reaction" ? t("chat.reactions.notice") : t("settings.privateNotice");
  await chrome.runtime.sendMessage({ target: "background", type: "notify", body, ...(chat ? { chat } : {}), ...(sound ? { sound } : {}) } satisfies RuntimeMessage);
}

/**
 * How long a contact's call rings, as the app's `RING_MS` (@ghostly/react, which this document does not load): a ring
 * nobody answered is over by then in a tab too, and its notification goes.
 */
export const CALL_RING_MS = 60_000;

/** Per chat link, the notification of its call ringing with no tab open: its id, its showing, and the end of its ring. */
const rings = new Map<string, { id: string; shown: Promise<unknown>; timer: ReturnType<typeof setTimeout> }>();

/**
 * Tells the person of a contact's call that rings with no tab open (`EngineServer.unheardCall`), as a tab out of sight
 * does (useIncomingCallNotice): "Incoming call", private, when Settings → Notifications shows them, in a chat whose calls
 * ring (`callRings`: a muted chat's still do). A click opens the chat, which rings while the offer is fresh. `signal`
 * null: the ring is over (hung up, or answered or declined in a tab opened since), and its notification goes, as it does
 * once the call rang its whole minute. A newer offer of the same call takes the place of the one before.
 */
export function noticeUnheardCall(linkId: string, signal: string | null, chatView: (linkId: string) => { id: string; peerPubKeyZ32: string } | undefined): void {
  const ring = rings.get(linkId);
  if (ring) clearTimeout(ring.timer);
  const view = signal !== null && !linkId.startsWith("group:") ? chatView(linkId) : undefined;
  const chat = view ? chatOfLink(linkId, [view]) : undefined;
  if (!chat || !notificationSettings().systemEnabled || !callRings(chat)) {
    if (!ring) return;
    rings.delete(linkId);
    // Once it is shown: a ring that ended at once would otherwise leave the notification it was about to show.
    void ring.shown.then(() => chrome.runtime.sendMessage({ target: "background", type: "unnotify", id: ring.id } satisfies RuntimeMessage)).catch(() => {});
    return;
  }
  const id = ring?.id ?? crypto.randomUUID();
  // No tab rings (Chat.tsx `startRinging`): a new ring asks for the system's sound when sounds are on; a newer offer of
  // the same call does not sound again.
  const sound = !ring && notificationSettings().soundEnabled;
  const shown = (ring?.shown ?? Promise.resolve())
    .then(() => profileWords())
    .then(({ t }) => chrome.runtime.sendMessage({ target: "background", type: "notify", body: t("pwa.wakeCall"), chat, id, ...(sound ? { sound } : {}) } satisfies RuntimeMessage))
    .catch(() => {});
  rings.set(linkId, { id, shown, timer: setTimeout(() => noticeUnheardCall(linkId, null, chatView), CALL_RING_MS) });
}

/**
 * Keeps the Missed call line of a contact's call that rang with no tab open and was missed (`EngineServer.unheardMissed`),
 * as a tab would have written it (Chat.tsx `addCallEventMessage`): its notification goes at the hang-up, and the chat
 * showed nothing of it after. The same line, by the offer's time, so a tab that hears the offer again adds none; counted
 * on the chat's last missed line as a tab counts a burst, with the chat's stored record the only rows held here.
 * Whatever Settings → Notifications says: it is the chat's history, not a notice.
 */
export function keepUnheardMissedCall(linkId: string, offer: string, chatView: (linkId: string) => { id: string; peerPubKeyZ32: string; lastMessageAt?: number } | undefined): void {
  const signal = parseCallSignal(offer);
  const view = signal?.t === "o" && !linkId.startsWith("group:") ? chatView(linkId) : undefined;
  const chat = view ? chatOfLink(linkId, [view]) : undefined;
  if (!signal || !chat) return;
  const hasVideo = signalHasVideo(signal);
  // The ids of callLines.ts `callLineId`, not loaded here for that (it brings the error texts and their components).
  addMissedCall(chat, {
    id: `system_call_call_missed_${signal.ts}`,
    text: missedCallText(hasVideo, 1),
    sender: "system",
    timestamp: Date.now(),
    callEvent: { type: "call_missed", hasVideo },
  }, { rang: `system_call_call_received_${signal.ts}`, recordOnly: { newestAt: view?.lastMessageAt ?? 0 } });
}

/**
 * The profile's notification switches, as its pages keep them (settings.ts), read only: a profile with no settings yet
 * has its system notifications off, as `loadSettings` starts one.
 */
function notificationSettings(): NotificationSettings {
  try {
    const kept = (JSON.parse(localStorage.getItem(`${getPrefix()}app_settings`) ?? "{}") as { notifications?: Partial<NotificationSettings> }).notifications;
    return { soundEnabled: kept?.soundEnabled !== false, systemEnabled: kept?.systemEnabled === true };
  } catch {
    return { soundEnabled: true, systemEnabled: false };
  }
}
