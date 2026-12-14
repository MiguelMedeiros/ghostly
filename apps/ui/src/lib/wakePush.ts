import { useEffect, useSyncExternalStore } from "react";
import { generateVapidKeys, type VapidKeys } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import { databaseName } from "@ghostly/browser/shared/idb";
import { activeProfileId } from "./profiles";
import { MUTE_EVENT, groupChat, mutedUntil } from "./chatMute";
import { groupPath } from "./groups";
import { contactName } from "./identities";
import { chatsByPeer, ownsKey } from "./storage";
import { chatPath } from "./url";
import { useEngineValue } from "./engineState";
import { useWindowAway } from "./windowAway";
import { isSettingsStorageEvent, loadSettings } from "./settings";

/*
 * Wake-up push, the receiving side (WISP 401 § Wake-up push): this profile's browser push subscription, which the
 * engine shares with paired contacts so their apps can wake this one while it is closed. Only the installed web
 * app can be woken this way; it registers how (`setPushPlatform`, apps/web/src/main.tsx). The extension and Desktop
 * stay running on their own and have nothing to register, so the switch is not shown there.
 */

export interface PushKeys {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** A row of the push worker's table: which chat a token names, its mute, and a 1:1 chat's name (for an online notice). */
export interface WakeTableEntry {
  token: string;
  path: string;
  mutedUntil?: number | "forever";
  name?: string;
}

/**
 * The words the push worker shows, in the app's language. The device ones carry `{device}` where a device's name goes
 * (WISP 06 § Push and the phone), and `db` is the profile's peer database: where the worker finds its device state.
 */
export interface WakeWords {
  title: string;
  body: string;
  call?: string;
  /** "{name} is online", with `{name}` left for the worker to fill, and the words without a name. */
  online?: string;
  onlineUnnamed?: string;
  /** "Notify me when a contact comes online" is off: the worker shows no online notice of its own. */
  onlineOff?: true;
  standby?: string;
  standbyCall?: string;
  standbyUnnamed?: string;
  standbyCallUnnamed?: string;
  takeover?: string;
  moveHere?: string;
  db?: string;
}

export interface PushPlatform {
  supported(): boolean;
  subscribe(profile: string, vapid: Pick<VapidKeys, "publicKey">): Promise<PushKeys>;
  current(profile: string): Promise<PushKeys | null>;
  unsubscribe(profile: string): Promise<void>;
  syncTable(profile: string, entries: readonly WakeTableEntry[], text: WakeWords): Promise<void>;
  /** The words and the database name alone, the tokens left as they are: a standby's page writes these. */
  syncText?(profile: string, text: WakeWords): Promise<void>;
  /**
   * Closes this profile's wake-up notices the app in front made stale: the quiet one, and with `path` that chat's
   * message and online notices (never a call's).
   */
  closeNotices?(profile: string, path?: string): Promise<void>;
  /** Closes every online notice of this profile: each names a contact, which a profile with a lock screen never shows. */
  closeOnlineNotices?(profile: string): Promise<void>;
}

/** The device words of the push worker, with `{device}` left in for the worker to fill (`t` interpolates `{{device}}`). */
export function deviceWakeWords(t: (key: "pwa.wakeStandby" | "pwa.wakeStandbyCall" | "pwa.wakeStandbyUnnamed" | "pwa.wakeStandbyCallUnnamed" | "pwa.wakeTakeover" | "pwa.wakeMoveHere", values?: Record<string, string>) => string): Omit<WakeWords, "title" | "body" | "call" | "db"> {
  const device = { device: "{device}" };
  return {
    standby: t("pwa.wakeStandby", device), standbyCall: t("pwa.wakeStandbyCall", device), standbyUnnamed: t("pwa.wakeStandbyUnnamed"),
    standbyCallUnnamed: t("pwa.wakeStandbyCallUnnamed"), takeover: t("pwa.wakeTakeover", device), moveHere: t("pwa.wakeMoveHere", device),
  };
}

let platform: PushPlatform | null = null;
export function setPushPlatform(next: PushPlatform | null): void {
  platform = next;
}
export function pushPlatform(): PushPlatform | null {
  return platform?.supported() ? platform : null;
}
/** The web app in a browser that cannot be woken (no service worker, no Push, no notifications): Settings says so. */
export function pushUnavailable(): boolean {
  try { return !!platform && !platform.supported(); } catch { return !!platform; }
}

/** Where this browser keeps that it has no push service: for the browser, every profile alike (`noPushService`). */
export const NO_PUSH_SERVICE_KEY = "ghostly-no-push-service";

/**
 * Whether a subscription the browser refused says it has no push service at all, rather than a refusal of
 * notifications (NotAllowedError, said on its own). Chromium without Google Play services (GrapheneOS's Vanadium)
 * rejects with "AbortError: Registration failed - push service not available", a Firefox with push turned off with
 * an AbortError too, and a browser that has none may say NotSupportedError.
 */
export function isNoPushService(error: unknown): boolean {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  if (name === "NotAllowedError") return false;
  return name === "AbortError" || name === "NotSupportedError" || (typeof message === "string" && /push service not available/i.test(message));
}

const noPushListeners = new Set<() => void>();
/**
 * Whether this browser was found to have no push service (a subscription refused as `isNoPushService` says): the
 * switch then reads as unavailable, with why and a Try again (sandboxed Google Play may be installed since), instead
 * of failing at every try. Kept until a try makes a subscription or is refused for another reason. In the browser's
 * storage, not a page's state: a page drawn again, another tab or the app reopened says it too.
 */
export function noPushService(): boolean {
  try { return localStorage.getItem(NO_PUSH_SERVICE_KEY) === "1"; } catch { return false; }
}
function rememberNoPushService(none: boolean): void {
  try {
    if (none) localStorage.setItem(NO_PUSH_SERVICE_KEY, "1");
    else localStorage.removeItem(NO_PUSH_SERVICE_KEY);
  } catch { /* storage refused: the next try finds out again */ }
  for (const listener of noPushListeners) listener();
}
const subscribeNoPush = (listener: () => void) => {
  noPushListeners.add(listener);
  const fromOtherTab = (event: StorageEvent) => { if (event.key === NO_PUSH_SERVICE_KEY || event.key === null) listener(); };
  window.addEventListener("storage", fromOtherTab);
  return () => { noPushListeners.delete(listener); window.removeEventListener("storage", fromOtherTab); };
};
/** `noPushService`, kept up to date. */
export function useNoPushService(): boolean {
  return useSyncExternalStore(subscribeNoPush, noPushService);
}

const subscribeEngine = (listener: () => void) => engine.subscribe(listener);

/**
 * Whether this device is woken now (it shared a subscription of its own), as the engine has it. In a profile on several
 * devices a subscription that is another device's (the phone's, given to contacts while this desktop is active) is not
 * this device's: the switch is off here (WISP 06 § Push and the phone). Drawn again only when the answer changes, not
 * on every state of the engine.
 */
export function useWakeOn(): boolean {
  return useSyncExternalStore(subscribeEngine, wakeIsOn);
}

/** Whether this device is woken now, as the engine has it (`useWakeOn`, read once). */
export function wakeIsOn(): boolean {
  return !!engine.state?.settings.wake && engine.state.wakeOwner !== "away";
}

/**
 * "Notify me when a contact comes online" (revision 2026-10-27): whether this profile shares a subscription at all
 * (`shared`, this device's or another's), and whether contacts are asked for an online notice (`on`, the default).
 * Drawn again only when one of the two changes.
 */
export function useWakeOnline(): { shared: boolean; on: boolean } {
  return useEngineValue((state) => ({ shared: !!state?.settings.wake, on: state?.settings.wakeOnline !== false }));
}

/** Asks contacts for online notices, or stops asking: each live one is told now, the others on their next session. */
export async function setWakeOnline(on: boolean): Promise<void> {
  await engine.call("setWakeOnline", { on });
}

/**
 * Turns wake-ups on (a new subscription and key pair, so a new token for every chat) or off. Throws a sentence to show;
 * a browser with no push service is kept as such (`noPushService`) before it throws. A new one refused while they were
 * on (New token) may come after the old one ended (a browser takes no second key while one is held): wake-ups are
 * then turned off, as contacts could no longer wake this app anyway.
 */
export async function setWake(on: boolean): Promise<void> {
  const push = pushPlatform();
  if (!push) throw new Error("This browser cannot wake Ghostly while it is closed.");
  const profile = activeProfileId();
  if (!on) {
    // Contacts are told first, while the subscription still exists; then it ends at the push service.
    await engine.call("setWakeSubscription", { subscription: null });
    await push.unsubscribe(profile);
    return;
  }
  const old = wakeIsOn() ? engine.state?.settings.wake?.endpoint : undefined;
  const vapid = generateVapidKeys();
  let keys: PushKeys;
  try {
    keys = await push.subscribe(profile, vapid);
  } catch (error) {
    // Kept as the last try found it: a refusal of another kind (notifications turned off) says nothing of the service.
    const none = isNoPushService(error);
    if (none !== noPushService()) rememberNoPushService(none);
    if (old && (await push.current(profile).catch(() => null))?.endpoint !== old) {
      await engine.call("setWakeSubscription", { subscription: null }).catch(() => {});
    }
    throw error;
  }
  if (noPushService()) rememberNoPushService(false);
  await engine.call("setWakeSubscription", { subscription: { ...keys, vapid } });
}

/**
 * Whether notifications are no longer allowed for Ghostly, as a page that shows reads it. A page being closed reads
 * "denied" whatever the person chose (the browser has let go of it while its scripts still run), and wake-ups turned
 * off on that word stayed off. So a hidden page waits until it shows before it believes a refusal: one that is being
 * closed never shows again, and one in the background decides when the person comes back to it.
 */
async function notificationsRefused(): Promise<boolean> {
  const refused = () => typeof Notification !== "undefined" && Notification.permission !== "granted";
  if (!refused()) return false;
  if (document.visibilityState === "hidden") {
    await new Promise<void>((resolve) => {
      const shown = () => {
        if (document.visibilityState === "hidden") return;
        document.removeEventListener("visibilitychange", shown);
        resolve();
      };
      document.addEventListener("visibilitychange", shown);
    });
  }
  return refused();
}

/**
 * The person has this profile's app in front: the wake-up notices it made stale go from the system's list (WISP 401 §
 * Wake-up push). Always the profile's quiet notice; with `path` (the chat on screen), that chat's "New message" and
 * online notice. A ringing call's notice stays. Only the installed web app has them; elsewhere this does nothing.
 */
export function closeWakeNotices(path?: string): void {
  const push = pushPlatform();
  if (!push?.closeNotices) return;
  void push.closeNotices(activeProfileId(), path).catch(() => {});
}

let rotating: Promise<void> | null = null;

/**
 * Replaces this profile's subscription after a contact that held it was deleted or muted (the engine's `wakeRotate`).
 * Without notifications allowed any more, wake-ups are turned off instead. One at a time.
 */
export function rotateWake(): Promise<void> {
  rotating ??= (async () => {
    // Another device's subscription is that device's to replace, never this one's (WISP 06 § Push and the phone).
    const mine = () => (engine.state?.settings.wake && engine.state.wakeOwner !== "away" ? pushPlatform() : null);
    if (!mine()) return;
    const refused = await notificationsRefused();
    // The wait for a hidden page to show may be long: wake-ups may have been turned off meanwhile.
    const push = mine();
    if (!push) return;
    const profile = activeProfileId();
    if (refused) {
      await engine.call("setWakeSubscription", { subscription: null });
      await push.unsubscribe(profile);
      return;
    }
    const vapid = generateVapidKeys();
    const keys = await push.subscribe(profile, vapid);
    await engine.call("setWakeSubscription", { subscription: { ...keys, vapid } });
  })().catch(() => {}).finally(() => { rotating = null; });
  return rotating;
}

/** Whether this profile has a lock screen, as stored (the lock's own test, `LockScreenContext`). */
function lockScreenOn(): boolean {
  const { enabled, passwordHash } = loadSettings().lockScreen;
  return enabled && !!passwordHash;
}
const subscribeLockSetting = (listener: () => void) => {
  const stored = (event: StorageEvent) => { if (isSettingsStorageEvent(event)) listener(); };
  window.addEventListener("settings-updated", listener);
  window.addEventListener("storage", stored);
  return () => {
    window.removeEventListener("settings-updated", listener);
    window.removeEventListener("storage", stored);
  };
};

/**
 * The table the push worker reads, kept in step with the chats: a token for each chat that shared one, its route
 * and its mute (#250: a muted chat is never shown). Also puts right a subscription the browser dropped while the
 * app was closed: made again when notifications are still allowed, else wake-ups are turned off.
 */
export function useWakeTableSync(text: WakeWords): void {
  // What the table is made of, as one string, and the subscription, compared by content. The engine builds `links` and
  // `groups` anew in every state (up to one every 50 ms while someone types or a file moves), so the arrays themselves
  // say nothing about a change: written on them, the table was a database transaction per state, and read whole, they
  // drew the app's shell (and every chat it holds) on each.
  const { wake, owner, rotateAsked, onlineOff, held } = useEngineValue((state) => ({
    wake: state?.settings.wake,
    owner: state?.wakeOwner,
    rotateAsked: !!state?.settings.wakeRotate,
    onlineOff: state?.settings.wakeOnline === false,
    held: state?.links && JSON.stringify([
      state.links.map((link) => [link.id, link.peerPubKeyZ32, link.wakeToken, !!link.wakeMuted]),
      (state.groups ?? []).filter((group) => group.profile === "mesh").map((group) => [group.id, group.wakeTokens, !!group.wakeMuted]),
    ]),
  }));
  // "Notify me when a contact comes online" turned off is kept by this device's worker itself, not only by the contacts'
  // apps (each hears of it on its next session with this app open): the table says so, and is written again when it changes.
  const words = JSON.stringify({ ...text, ...(onlineOff && { onlineOff: true }), db: databaseName() });
  const on = !!wake;
  // A profile with a lock screen names nobody outside it (WISP 04): the worker shows its notices over the system's lock
  // too, so the table holds no contact's name, and is written again when the lock is turned on or off.
  const locked = useSyncExternalStore(subscribeLockSetting, lockScreenOn);
  useEffect(() => {
    const push = pushPlatform();
    if (!push || !held) return;
    const profile = activeProfileId();
    let muteEnds: ReturnType<typeof setTimeout> | undefined;
    // What this run of the effect last wrote, as one string: a message that came, a tick, a read cursor (each says
    // `session-updated`) mostly change nothing the table holds, and each write was the profile's every row deleted and
    // put back. Forgotten with the effect (a new subscription, the switch, the words, the lock, a reload): its first
    // look always writes. A write that failed is forgotten too, so the next look tries again.
    let written: string | undefined;
    const write = () => {
      clearTimeout(muteEnds);
      // The engine's chats as they are now.
      const links = engine.state?.links, groups = engine.state?.groups;
      if (!links) return;
      const entries: WakeTableEntry[] = [];
      let soonest = Infinity;
      if (on) {
        // Every chat in one look through the stored chats, not one or two per link: this runs at each message that comes.
        const chats = chatsByPeer();
        for (const link of links) {
          const found = chats.get(link.peerPubKeyZ32);
          if (!found) continue;
          const chat = found.id;
          const until = mutedUntil(chat);
          if (typeof until === "number") soonest = Math.min(soonest, until);
          // A muted chat is not woken at all: its contact is told to forget the subscription (the worker checks too).
          if (!!link.wakeMuted !== (until !== undefined)) void engine.call("setWakeMuted", { linkId: link.id, muted: until !== undefined }).catch(() => {});
          if (!link.wakeToken) continue;
          // The name this app shows for the chat: an online notice says it, since the push names nobody.
          const name = locked ? undefined : contactName(found)?.trim();
          entries.push({ token: link.wakeToken, path: chatPath(chat), ...(until !== undefined && { mutedUntil: until }), ...(name && { name }) });
        }
        // Private groups (WISP 902 · Group Mesh § Wake-up push): a token per member, all opening the group; muted, none.
        for (const group of groups ?? []) {
          if (group.profile !== "mesh") continue;
          const until = mutedUntil(groupChat(group.id));
          if (typeof until === "number") soonest = Math.min(soonest, until);
          if (!!group.wakeMuted !== (until !== undefined)) void engine.call("setWakeMuted", { linkId: groupChat(group.id), muted: until !== undefined }).catch(() => {});
          for (const token of group.wakeTokens ?? []) entries.push({ token, path: groupPath(group.id), ...(until !== undefined && { mutedUntil: until }) });
        }
      }
      const table = JSON.stringify([profile, entries, words]);
      if (table !== written) {
        written = table;
        void push.syncTable(profile, entries, JSON.parse(words) as WakeWords).catch(() => { if (written === table) written = undefined; });
      }
      // A mute that ends by itself: the contact is told to wake this chat again when it does, with no state to wait for.
      if (soonest !== Infinity) muteEnds = setTimeout(write, Math.min(Math.max(soonest - Date.now(), 0) + 50, 2 ** 31 - 1));
    };
    // Another tab's write of this profile's keys (a mute, a chat), or the storage cleared. Not another profile's: a tab
    // running one stores its chats a few times per text it gets, and each would rewrite this profile's table.
    const stored = (event: StorageEvent) => { if (event.key === null || ownsKey(event.key)) write(); };
    write();
    window.addEventListener(MUTE_EVENT, write);
    window.addEventListener("storage", stored);
    window.addEventListener("session-updated", write);
    return () => {
      clearTimeout(muteEnds);
      window.removeEventListener(MUTE_EVENT, write);
      window.removeEventListener("storage", stored);
      window.removeEventListener("session-updated", write);
    };
  }, [on, held, words, locked]);
  // The online notices already up name a contact too: they go when the lock is turned on (or the app starts locked).
  useEffect(() => {
    const push = pushPlatform();
    if (locked && push?.closeOnlineNotices) void push.closeOnlineNotices(activeProfileId()).catch(() => {});
  }, [locked]);

  // A contact that held the subscription was deleted or muted: a new one (new endpoint, new key pair, new tokens for
  // the others), and the old one ends at the push service, so that contact can no longer wake this app. Not for
  // another device's subscription, which that device replaces.
  const rotate = rotateAsked && !!wake && owner !== "away";
  useEffect(() => {
    if (rotate) void rotateWake();
  }, [rotate]);

  // The app in front says it all: the quiet notice a push with nothing to say left goes when it starts or comes back.
  const away = useWindowAway();
  useEffect(() => {
    if (!away) closeWakeNotices();
  }, [away]);

  const endpoint = wake?.endpoint;
  useEffect(() => {
    const push = pushPlatform();
    if (!push || !wake) return;
    const profile = activeProfileId();
    let stale = false;
    void push.current(profile).then(async (current) => {
      if (current?.endpoint === wake.endpoint) {
        // This browser's own: in a profile on several devices it names this device (made before it had a device set).
        if (owner !== "here") await engine.call("wakeConfirm", { endpoint: wake.endpoint });
        return;
      }
      // Another device's subscription, given to contacts while this device is active (WISP 06 § Push and the phone): it
      // is neither made again here nor turned off. This device has none of its own until the person turns it on here.
      if (owner === "away") return;
      const allowed = typeof Notification !== "undefined" && !(await notificationsRefused());
      // The wait for a hidden page to show may be long: a subscription or an owner that changed meanwhile has its own look.
      if (stale) return;
      if (allowed) {
        const keys = await push.subscribe(profile, wake.vapid);
        await engine.call("setWakeSubscription", { subscription: { ...keys, vapid: wake.vapid } });
      } else {
        await engine.call("setWakeSubscription", { subscription: null });
      }
    }).catch(() => {});
    return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per subscription and owner
  }, [endpoint, owner]);
}

/**
 * A standby's side of push (WISP 06 § Push and the phone), on the standby screen of the installed web app: the words the
 * push worker shows on this device and where it finds the device state (written now: this page holds no chats), and this
 * device's own subscription kept as the browser has it. A browser may replace a subscription at any time: the device
 * record follows, with the same key pair, and the other devices are told over the device link. With notifications no
 * longer allowed, this device has none any more, and they are told that too. When a new subscription is wanted
 * (`renew`: a device that knew this one's was removed, or a contact that held it was deleted or muted on the active
 * device), a new one is made with a new key pair. Looked at again every `STANDBY_PUSH_EVERY_MS`, since the active device
 * may ask while the screen shows.
 */
export function useStandbyPush(text: WakeWords, on: boolean): void {
  const words = JSON.stringify({ ...text, db: databaseName() });
  useEffect(() => {
    const push = pushPlatform();
    if (!push || !on) return;
    const profile = activeProfileId();
    void push.syncText?.(profile, JSON.parse(words) as WakeWords).catch(() => {});
    let busy = false;
    const keep = async () => {
      if (busy) return;
      busy = true;
      try {
        const stored = await engine.call("devicePushState");
        if (!stored) return;
        const current = await push.current(profile);
        if (current?.endpoint === stored.endpoint && !stored.renew) return;
        if (typeof Notification === "undefined" || await notificationsRefused()) {
          await engine.call("devicePushSet", { subscription: null });
          return;
        }
        // A renewal: a new endpoint and a new key pair, so whoever held the old ones reaches nothing.
        const vapid = stored.renew ? generateVapidKeys() : undefined;
        const keys = await push.subscribe(profile, vapid ?? { publicKey: stored.vapidPublic });
        await engine.call("devicePushSet", { subscription: vapid ? { ...keys, vapid } : keys });
      } finally { busy = false; }
    };
    void keep().catch(() => {});
    const timer = setInterval(() => void keep().catch(() => {}), STANDBY_PUSH_EVERY_MS);
    return () => clearInterval(timer);
  }, [words, on]);
}

/** How often a standby's page looks at its subscription again (`useStandbyPush`). */
export const STANDBY_PUSH_EVERY_MS = 60_000;
