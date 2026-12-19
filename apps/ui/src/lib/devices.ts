import { useCallback, useEffect, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { getBrowserHost } from "@ghostly/browser/host";
import type { EnrollFailure } from "@ghostly/browser/devices/enroll";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { WalletInstanceView, WalletView } from "@ghostly/browser/shared/types";
import { useI18n, type Translate, type TranslationKey } from "../contexts/I18nContext";
import { englishT } from "../locales/translate";
import { DEVICE_INVITE_LIFETIME_S, TURN_NAME_BYTES, inviteLink, inviteQrSegments, readInviteCode, sanitizeDisplayText, trimEndOf } from "@ghostly/core";
import { utf8Bytes } from "./fitText";
import { reloadPage } from "./layerHistory";
import { handOverUnlock } from "./lockHandover";
import { pageProfileId } from "./profileData";
import { activeProfileId, createProfile, currentProfile, settingsKeyFor, switchProfile } from "./profiles";
import { protocolLinkCode } from "./url";
import { useShownPoll } from "../hooks/useShownPoll";

/*
 * One profile on several devices (WISP 06), as the pages need it: the lock password a device set needs, the name a
 * device gets, and what an enrollment's errors say.
 */

/** The lock password of a profile with no device set (Settings, today's rule). */
export const LOCK_PASSWORD_MIN = 4;
/** A profile on several devices needs a lock password of at least 8 characters (WISP 06 § Adding a device). */
export const DEVICE_SET_PASSWORD_MIN = 8;

/** The shortest lock password this profile may have: 8 with a device set, 4 without. */
export const lockPasswordMin = (deviceSet: boolean): number => (deviceSet ? DEVICE_SET_PASSWORD_MIN : LOCK_PASSWORD_MIN);

/** Why a new lock password is refused before it is hashed: too short for this profile, or not typed the same twice. */
export function lockPasswordProblem(password: string, again: string, deviceSet: boolean): "short" | "mismatch" | null {
  if (password.length < lockPasswordMin(deviceSet)) return "short";
  if (password !== again) return "mismatch";
  return null;
}

/**
 * A first guess at this device's name, for the person to change: the kind of device, in its 16 bytes (`fitsDeviceName`),
 * in the words of `t`'s language. The system's and the browser's own names stay as they are ("iPhone", "Chrome").
 */
export function defaultDeviceName(env: { userAgent: string; platform?: string; maxTouchPoints?: number; desktop?: boolean } = typeof navigator === "undefined" ? { userAgent: "" } : { userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints }, t: Translate = englishT): string {
  const ua = env.userAgent;
  const fallback = t("devices.defaultName.browser");
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (env.platform === "MacIntel" && (env.maxTouchPoints ?? 0) > 1)) return "iPad";
  if (/Android/.test(ua)) return t(/Mobile/.test(ua) ? "devices.defaultName.phone" : "devices.defaultName.tablet");
  const os = /Mac OS X|Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux|X11|CrOS/.test(ua) ? "Linux" : "";
  if (env.desktop) return [os && t("devices.defaultName.app", { os }), os].find((name) => name && fitsDeviceName(name)) || t("devices.defaultName.desktop");
  const browser = /Firefox\//.test(ua) ? "Firefox" : /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  // The longest of these that fits the 16 bytes a name has, never one cut in the middle of a word:
  // "Chrome on Mac", "Chrome, Windows", then the system alone.
  const names = browser && os ? [t("devices.defaultName.on", { browser, os }), t("devices.defaultName.short", { browser, os }), os, browser] : [browser || os || fallback];
  return names.find(fitsDeviceName) ?? fallback;
}

/**
 * Whether a device's name fits its slot in the set whole: 16 UTF-8 bytes (`TURN_NAME_BYTES`), which `turnName` cuts at
 * a whole character. Not 16 characters: an Arabic or Japanese letter takes 2 or 3 bytes, an emoji 4 or more.
 */
export const fitsDeviceName = (name: string): boolean => utf8Bytes(name) <= TURN_NAME_BYTES;

/** "9:41": minutes and seconds left until `expires` (UNIX seconds), at `now` (milliseconds). */
export const timeLeft = (expires: number, now: number): string => {
  // Never more than a code's ten minutes, whatever the two clocks say.
  const seconds = Math.min(DEVICE_INVITE_LIFETIME_S, Math.max(0, Math.ceil(expires - now / 1000)));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** What this device is, in the words "Add this phone": a phone, a tablet, or a computer (the desktop app, a laptop's browser). */
export type DeviceNoun = "phone" | "tablet" | "computer";

export function deviceNoun(env: { userAgent: string; platform?: string; maxTouchPoints?: number } = typeof navigator === "undefined" ? { userAgent: "" } : { userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints }): DeviceNoun {
  const ua = env.userAgent;
  if (/iPhone|iPod/.test(ua)) return "phone";
  if (/iPad/.test(ua) || (env.platform === "MacIntel" && (env.maxTouchPoints ?? 0) > 1)) return "tablet";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "phone" : "tablet";
  return "computer";
}

/** What the engine's `enroll-<reason>:` errors, and a failed enrollment's reason, say to the person. */
const FAILURE_KEYS: Record<string, TranslationKey> = {
  expired: "devices.fail.expired", digits: "devices.fail.digits", used: "devices.fail.used", cancelled: "devices.fail.cancelled",
  proof: "devices.fail.proof", dropped: "devices.fail.dropped", unanswered: "devices.fail.unanswered", unreached: "devices.fail.unreached", unreachable: "devices.fail.unreachable",
  elsewhere: "devices.fail.elsewhere", full: "devices.fail.full", replaced: "devices.fail.replaced", failed: "devices.fail.failed",
  "in-use": "devices.fail.inUse", loading: "devices.fail.loading", offline: "devices.fail.offline", set: "devices.fail.set", typo: "devices.fail.typo", update: "devices.fail.update",
  "not-ghostly": "devices.fail.notGhostly", damaged: "devices.fail.damaged", chat: "devices.fail.chat", "home-screen": "devices.join.homeScreen",
  // Add a device while the profile moves or the set changes: as a Remove or a Rename then.
  busy: "devices.remove.fail.busy",
};

export const failureKey = (reason: EnrollFailure | string): TranslationKey => FAILURE_KEYS[reason] ?? "devices.fail.failed";

/** The message key of an engine error from an enrollment call, or null for an error of another kind. */
export function enrollErrorKey(error: unknown): TranslationKey | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const reason = message.match(/^enroll-([a-z-]+):/)?.[1];
  return reason ? failureKey(reason) : null;
}

/**
 * Whether the engine refused to join because of this profile, not the code: it is in use here, or already on several
 * devices. The code is good; a new profile takes it.
 */
export function enrollInUse(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.startsWith("enroll-in-use:") || message.startsWith("enroll-set:");
}

/** Whether the engine refused to join because this profile's wallets have not loaded yet: worth asking again soon. */
export function enrollLoading(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.startsWith("enroll-loading:");
}

/** Said on the window with each device set the page reads (`useDeviceSet`): what waits for a profile to get one hears it. */
export const DEVICE_SET_EVENT = "ghostly-device-set";

const readDeviceSet = () => engine.call("deviceSet").then((next) => {
  window.dispatchEvent(new CustomEvent<DeviceSetView>(DEVICE_SET_EVENT, { detail: next }));
  return next;
});

/** How often a screen that lists the devices reads the set again. */
export const DEVICE_SET_EVERY_MS = 3_000;

/**
 * The profile's device set, read when the page opens and every `everyMs` while it shows (0: once). Null until read.
 * Not read behind a hidden window, and the same object while the set says the same (`useShownPoll`).
 */
export function useDeviceSet(everyMs = DEVICE_SET_EVERY_MS): DeviceSetView | null {
  return useShownPoll(readDeviceSet, everyMs);
}

/** How long the answer of Check connection stays under a device's row, while its link stays as it was. */
export const CHECK_ANSWER_MS = 10_000;

/**
 * Check connection on a device's row: `answers` holds what to say under each row, by device key, and `check` asks one
 * device. An answer is kept while it is news: it goes when that device's link changes, and ten seconds after it came.
 */
export function useConnectionCheck(devices: DeviceSetView["devices"]): { answers: Record<string, string>; check(key: string): Promise<void> } {
  const { t } = useI18n();
  const [answers, setAnswers] = useState<Record<string, { text: string; status?: string; run: number }>>({});
  const runs = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const links = devices.map((device) => `${device.key}:${device.status ?? ""}`).join(" ");
  const statusOf = useRef(new Map<string, string | undefined>());
  statusOf.current = new Map(devices.map((device) => [device.key, device.status]));
  useEffect(() => {
    setAnswers((was) => {
      const kept = Object.entries(was).filter(([key, answer]) => statusOf.current.get(key) === answer.status);
      return kept.length === Object.keys(was).length ? was : Object.fromEntries(kept);
    });
  }, [links]);
  useEffect(() => { const all = timers.current; return () => { for (const timer of all) clearTimeout(timer); }; }, []);
  const check = useCallback(async (key: string) => {
    const run = ++runs.current;
    setAnswers((was) => ({ ...was, [key]: { text: t("devices.section.checking"), status: statusOf.current.get(key), run } }));
    let text: string;
    try { text = t("devices.section.answered", { ms: Math.max(1, Math.round((await engine.call("devicePing", { key })).ms)) }); }
    catch { text = t("devices.section.noAnswer"); }
    // Not after the link changed meanwhile, nor over the answer of a later check.
    const mine = (was: typeof answers) => was[key]?.run === run;
    setAnswers((was) => (mine(was) ? { ...was, [key]: { ...was[key], text } } : was));
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setAnswers((was) => { if (!mine(was)) return was; const { [key]: _gone, ...rest } = was; return rest; });
    }, CHECK_ANSWER_MS);
    timers.current.add(timer);
  }, [t]);
  const texts: Record<string, string> = {};
  for (const [key, answer] of Object.entries(answers)) texts[key] = answer.text;
  return { answers: texts, check };
}

/** The lock password hash of a profile here, as its settings keep it: what a handover of the lock is checked against. */
const lockHashOf = (id: string): string | null => {
  try { return (JSON.parse(localStorage.getItem(settingsKeyFor(id)) ?? "{}") as { lockScreen?: { passwordHash?: string | null } }).lockScreen?.passwordHash ?? null; } catch { return null; }
};

/**
 * Starts the app again into the gate: where the engine outlives the page (the extension), it starts again too.
 * `keepUnlocked`: the lock this tab passed carries across this one reload (a device just added, one that took over or
 * read at start that it was replaced, `handOverUnlock`). Never from a page whose lock is closed (`useLockPassedNow`),
 * and only for this page's own profile: when another tab made another profile the one in use, the reload opens on its lock.
 */
export async function reloadIntoGate(options: { keepUnlocked?: boolean } = {}): Promise<void> {
  try { await getBrowserHost().restartEngine?.(); } catch { /* the reload says what is wrong now */ }
  const own = pageProfileId();
  if (options.keepUnlocked && own !== undefined && own === activeProfileId()) handOverUnlock(own, lockHashOf(own));
  reloadPage();
}

/** What the engine's `takeover-<reason>:` errors say to the person. */
const TAKEOVER_FAILURES: Record<string, TranslationKey> = {
  password: "devices.password.wrong", "locked-out": "devices.takeover.fail.lockedOut", refused: "devices.takeover.fail.refused",
  "no-copy": "devices.takeover.fail.noCopy", "no-password": "devices.takeover.fail.noPassword", name: "devices.takeover.fail.name",
  offline: "devices.takeover.fail.offline", state: "devices.takeover.fail.state", changed: "devices.takeover.fail.changed",
};

export function takeoverErrorKey(error: unknown): TranslationKey | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const reason = message.match(/^takeover-([a-z-]+):/)?.[1];
  return reason ? TAKEOVER_FAILURES[reason] ?? "devices.takeover.fail.state" : null;
}

/** What the engine's `remove-<reason>:` errors (Remove, New device secret) say to the person. */
export function removeErrorKey(error: unknown): TranslationKey | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const reason = message.match(/^remove-([a-z-]+):/)?.[1];
  if (!reason) return null;
  if (reason === "busy") return "devices.remove.fail.busy";
  if (reason === "offline") return "devices.fail.offline";
  if (reason === "unreachable") return "devices.fail.unreachable";
  if (reason === "replaced") return "devices.fail.replaced";
  return "devices.remove.fail.failed";
}

/** What a refused rename (`rename-<reason>:`) says; null for an error the engine did not word as one. */
export function renameErrorKey(error: unknown): TranslationKey | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const reason = message.match(/^rename-([a-z-]+):/)?.[1];
  if (!reason) return null;
  if (reason === "name" || reason === "long") return "devices.rename.fail.name";
  if (reason === "busy") return "devices.remove.fail.busy";
  if (reason === "offline") return "devices.fail.offline";
  if (reason === "unreachable") return "devices.fail.unreachable";
  if (reason === "replaced") return "devices.fail.replaced";
  return "devices.remove.fail.failed";
}

/** Names as a list a person reads in their language: "Desktop and Phone", "Desktop, Phone and Tablet". */
export function listNames(names: readonly string[], language: string): string {
  // Not in this build's TypeScript library, but in every browser the app runs in.
  const ListFormat = (Intl as unknown as { ListFormat?: new (locale: string, options: object) => { format(list: readonly string[]): string } }).ListFormat;
  try { if (ListFormat) return new ListFormat(language, { style: "long", type: "conjunction" }).format(names); } catch { /* below */ }
  return names.join(", ");
}

/**
 * The list of names for a sentence, each to be put back in its own direction: `[list, named]`, the list with a stand-in
 * per name and the names by stand-in, for `fillNames(t(key, { devices: list }), named)` (lib/fillNodes.tsx).
 */
export function listNamesFor(names: readonly string[], language: string): [string, Record<string, string>] {
  return [listNames(names.map((_, i) => `{{name${i}}}`), language), Object.fromEntries(names.map((name, i) => [`name${i}`, name]))];
}

const JOIN_REQUEST = "ghostly_join_device";

/**
 * What "Add this device to my profile" opens on (WISP 06 § User experience):
 * - nothing given: its first step, "Add this device to my profile" or "Restore a backup";
 * - `start: "scan"`: the scanner, the person already chose to add it;
 * - `code`: the one screen, "Add this phone to <profile>", with the device's name to change and one button;
 * - `start: "go"` with `code` and `name`: straight on to the digits, in a profile made for the code after that button.
 * `profile`: the name of the profile the code adds the device to, as its link said (shown, never trusted).
 */
export interface JoinRequest { code?: string; start?: "scan" | "go"; name?: string; profile?: string }

/**
 * A new, empty profile here, which opens on "Add this device to my profile" (WISP 06 § User experience). The profile
 * it leaves is not touched: nothing is written into it, and it is never started as a second copy. The request, with
 * the code when there is one, waits in this tab's session storage until the new profile reads it, once.
 */
export function joinInNewProfile(name: string, request: JoinRequest = {}): void {
  // The new profile has the lock of the one it leaves (`createProfile`), which the person passed in this tab already.
  const hash = lockHashOf(activeProfileId());
  const entry = createProfile(name);
  try { sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: entry.id, ...request })); } catch { /* the person opens it from the chat list */ }
  handOverUnlock(entry.id, hash);
  switchProfile(entry.id, { route: "/" });
}

/**
 * "Add this device to my profile" on a device that is out of its set (removed, or whose devices changed while it was
 * off, WISP 06 § Removing a device): a new profile here, under the same name, which opens on that dialog. The profile
 * it leaves keeps its frozen copy untouched.
 */
export function reenrollHere(): void {
  joinInNewProfile(currentProfile().name, { start: "scan" });
}

/** What this page was opened to do, when it was opened to add the device to a profile. Asked once: the request is used up. */
export function takeJoinRequest(profileId: string): JoinRequest | null {
  try {
    const raw = sessionStorage.getItem(JOIN_REQUEST);
    if (raw === null) return null;
    let stored: { id?: unknown; code?: unknown; start?: unknown; name?: unknown; profile?: unknown } | null;
    try { stored = JSON.parse(raw) as typeof stored; } catch { stored = { id: raw }; }
    if (!stored || typeof stored !== "object" || stored.id !== profileId) return null;
    sessionStorage.removeItem(JOIN_REQUEST);
    const code = typeof stored.code === "string" ? stored.code : undefined;
    // "name", from a build before the one screen: the scanner, or the one screen when a code came with it.
    const start = stored.start === "go" && code ? "go" as const : stored.start === "scan" || (stored.start === "name" && !code) ? "scan" as const : undefined;
    return {
      ...(code ? { code } : {}), ...(start ? { start } : {}),
      ...(typeof stored.name === "string" ? { name: stored.name } : {}), ...(typeof stored.profile === "string" ? { profile: stored.profile } : {}),
    };
  } catch { return null; }
}

/** What the join host (`JoinHost`) is asked to open: the join dialog, at the step the request names. */
export type JoinOpen = { kind: "join"; request: JoinRequest };
export const JOIN_OPEN_EVENT = "ghostly-open-join";

/** "I already use Ghostly": the join dialog, in this profile, over whatever the app shows (the chat list on a phone). */
export function openJoinProfile(request: JoinRequest = {}): void {
  window.dispatchEvent(new CustomEvent<JoinOpen>(JOIN_OPEN_EVENT, { detail: { kind: "join", request } }));
}

/**
 * "Add this device to another profile": the scanner, here. The code it reads goes to the one screen, which makes a new
 * profile for it when this one is in use (`joinInNewProfile`), as any route to a code does.
 */
export function openJoinAnother(): void {
  openJoinProfile({ start: "scan" });
}

/** What asks Add a device's host (`AddDeviceHost`) to open it. */
export const ADD_DEVICE_OPEN_EVENT = "ghostly-open-add-device";

/** Add a device, pressed on the Profile page's Devices: the dialog opens over whatever the app shows from then on. */
export function openAddDevice(): void {
  window.dispatchEvent(new Event(ADD_DEVICE_OPEN_EVENT));
}

/*
 * A device code opened as a link (WISP 06 § Adding a device). The active device's QR code is the code's link on the
 * web app, `https://app.ghostly.tools/#ghostly1z…`, so a phone's own camera opens the installed web app with the code
 * in the fragment, which no request carries. The app takes it out of the address before anything else reads it and
 * keeps it here, in memory, until the join host takes it.
 */
let pendingDeviceLink: DeviceLink | null = null;
export const DEVICE_LINK_EVENT = "ghostly-device-link";

/** A device code, and the name of the profile it adds the device to when its link says one. */
export interface DeviceLink { code: string; profile?: string }

/** The longest profile name a device link carries: enough to tell profiles apart, short enough for the QR code. */
export const LINK_PROFILE_MAX = 32;

/** A profile name as a link carries it: no `#`, at most `LINK_PROFILE_MAX` characters, escaped. Empty for none. */
/**
 * A profile's name as a link may carry it, made and read alike: no `#`, and cleaned as any display text another party
 * chooses (`sanitizeDisplayText`: no control, invisible or direction-changing character), at most `LINK_PROFILE_MAX` characters.
 */
const cleanProfileName = (name: string): string => sanitizeDisplayText(name.replace(/#/g, ""), LINK_PROFILE_MAX) ?? "";

const linkProfile = (profile: string | undefined): string => {
  const clean = cleanProfileName(profile ?? "");
  return clean ? encodeURIComponent(clean) : "";
};

/**
 * The link of a device code (WISP 06 § Adding a device): `<origin>/#ghostly1z…`, or, naming the profile it adds the
 * device to, `<origin>/#<profile>#ghostly1z…`. The name is only shown on the new device ("Add this phone to
 * <profile>"); nothing checks it, and the digits are the check, as before. It goes before the code because every reader
 * takes the code after the last `#`: an older app reads such a link as it reads a bare one.
 */
export function deviceLink(code: string, origin: string, profile?: string): string {
  const name = linkProfile(profile);
  return name ? inviteLink(`${name}#${code}`, origin) : inviteLink(code, origin);
}

/** The QR segments of `deviceLink`: the origin and the code in capitals (alphanumeric mode), the name as it is between them. */
export function deviceLinkQr(code: string, origin: string, profile?: string): string[] {
  const name = linkProfile(profile);
  const segments = inviteQrSegments(code, origin);
  return name && segments.length === 3 ? [segments[0], `#${name}#`, segments[2]] : segments;
}

/** The code, and the profile's name, in whatever was opened, pasted or scanned: a bare code or either form of the link. */
export function readDeviceLink(input: string): DeviceLink {
  const text = input.trim();
  // A phone's camera may hand the second `#` over escaped.
  const parts = text.replace(/%23/gi, "#").split("#");
  const code = parts[parts.length - 1].trim();
  if (parts.length < 3) return { code: parts.length === 2 ? code : text };
  // A `web+ghostly:` link's name, as the router hands it over while the app is open: read without the scheme, as a
  // fresh page reads it (`takeDeviceLinkFromAddress`): the scheme's escaping undone, then the name's own.
  let profile = protocolLinkCode(parts[parts.length - 2]) ?? parts[parts.length - 2];
  try { profile = decodeURIComponent(profile); } catch { /* as it is */ }
  // From whatever made the link: shown and used as a name, so cleaned as a link is made.
  profile = cleanProfileName(profile.replace(/^\//, ""));
  return profile ? { code, profile } : { code };
}

/** Whether this is a device code (version 2), good or not: a chat invite, or anything else, is not. */
export function isDeviceCode(code: string): boolean {
  const reading = readInviteCode(code);
  return !reading.ok && reading.reason === "device";
}

/** Whether this page was handed a device code: it opened to add this device to a profile, never to start a new one. */
let deviceLinkSeen = false;
export const deviceLinkOffered = () => deviceLinkSeen;

/** Hands a device code (bare, or its link, read by `readDeviceLink`) to the join host. */
export function offerDeviceLink(value: string): void {
  pendingDeviceLink = readDeviceLink(value);
  deviceLinkSeen = true;
  window.dispatchEvent(new Event(DEVICE_LINK_EVENT));
}

/** The device code a link handed over, once: it is forgotten as it is taken. */
export function takeDeviceLink(): DeviceLink | null {
  const link = pendingDeviceLink;
  pendingDeviceLink = null;
  return link;
}

/**
 * The device code in this page's address (`#ghostly1z…`, `#/ghostly1z…`, or a `web+ghostly:` link holding one), out
 * of the address and the history at once, and handed to the join host. Runs before the router reads the address, and
 * on a device on standby too, where no router runs. Anything else is left for the router.
 */
export function takeDeviceLinkFromAddress(): void {
  // A `/` the link ends with (typed, or added by a linkifier) is not the code's. Off in one pass (`trimEndOf`): any address
  // opens the app, and a `/\/+$/` retried from every `/` of a long run that does not end it, before anything was drawn.
  const rest = trimEndOf(window.location.hash.replace(/^#/, ""), "/");
  if (!rest) return;
  // As a link reads after its origin: `#ghostly1z…`, or `#<profile>#ghostly1z…`.
  const value = `#${protocolLinkCode(rest) ?? rest.replace(/^\//, "")}`;
  const { code } = readDeviceLink(value);
  if (!/^ghostly1/i.test(code) || !isDeviceCode(code)) return;
  window.history.replaceState(null, "", "#/");
  offerDeviceLink(value);
}

/** Wallets the lost device could spend from, as the checklist names them (WISP 06 § Removing a device, "Lost or stolen?"). */
export function lostWalletLines(wallet: WalletView | undefined): { cashu: boolean; phrase: string[]; remote: string[] } {
  // On-chain through Bitcoin Core is a node of the person's own, reached with its RPC password: a new wallet on that node
  // stays in the lost device's reach, so its line is the remote one. BDK (or a source not read yet) is a phrase wallet.
  const core = (w: WalletInstanceView) => w.type === "bitcoin" && wallet?.networks?.[w.network]?.bitcoin?.providerId === "bitcoind";
  const wallets = wallet?.wallets ?? [];
  const types = new Set(wallets.filter((w) => !core(w)).map((w) => w.type));
  const names: Record<string, string> = { arkade: "Ark", bark: "Bark", spark: "Spark", bitcoin: "Bitcoin", fedimint: "Fedimint", usdt: "USDT" };
  const phrase = Object.entries(names).filter(([type]) => types.has(type as never)).map(([, name]) => name);
  const remote: string[] = wallets.some(core) ? [names.bitcoin] : [];
  for (const network of Object.values(wallet?.networks ?? {})) {
    for (const card of network?.lightnings ?? []) {
      // The Cashu mints' card is the ecash line; Breez and Fedimint are phrase wallets; a WebLN wallet lives in the lost
      // browser's own extension, not in the profile; anything else is a node of the person's own, reached with a credential.
      if (card.isDefault || card.card === "cashu" || !card.providerId || card.providerId === "cashu-mint" || card.providerId === "webln") continue;
      if (card.providerId === "breez" || card.providerId === "fedimint") { if (!phrase.includes(card.name)) phrase.push(card.name); continue; }
      if (!remote.includes(card.name)) remote.push(card.name);
    }
  }
  return { cashu: types.has("cashu"), phrase, remote };
}

/**
 * The wallets at home on the device whose signing key is `key` (WISP 06 § Wallets that stay home): Remove <device>
 * names them, since removing that device clears their home and they open on this one instead.
 */
export function walletsAtHomeOn(wallet: WalletView | undefined, key: string): WalletInstanceView[] {
  return (wallet?.wallets ?? []).filter((w) => !!key && w.home?.key === key);
}
