/**
 * Where a mini-app runs in a 1:1 chat (WISP 1200 § Per client, web): the chat's own panel, beside the chat on a wide
 * screen and over it on a phone. The chat gives its panel's frame box and who the contact is (`registerAppSlot`); the
 * opener starts the app in that box and keeps it here, one app per chat.
 *
 * A frame reloads when it moves in the page, so the box never moves: the app is shown and hidden in place. Back on a
 * phone hides it, and opening the same app again in that chat shows it as it was. A chat with an app running stays
 * loaded (App.tsx), as one on a call does, so going to another chat or page and back finds the app where it was.
 *
 * An app's manifest says where it shows (`view`): a `chat` app is this panel's, beside the chat or over its whole width
 * as the person chooses; a `full` app covers the whole chat, with Back to it, and never sits beside it.
 */
import { useSyncExternalStore } from "react";
import { appFingerprint, appRefPublisher } from "@ghostly/core";
import type { RunningApp } from "./broker";
import type { AppTakedown } from "./open";
import type { Translate } from "../../locales/translate";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import type { OpenAppOptions } from "./open";
import { MOBILE_QUERY } from "../../hooks/useIsMobile";
import { isolate } from "../ownStatus";

export interface ChatApp {
  ref: string;
  title: string;
  /** On screen. A phone's Back hides it; it keeps running. */
  shown: boolean;
  /** Over the whole chat on a wide screen, instead of beside it (a `chat` app, the person's choice). */
  wide: boolean;
  /** Where its manifest says it shows: `full` covers the whole chat, with Back to it, at every width. */
  view: "chat" | "full";
  running: RunningApp;
  /** Opened with "Run anyway" (a version a store removed): this run's alone, Open again asks without it. */
  runAnyway?: boolean;
  /** Stopped by the client, for this reason: the panel says why until the person closes it (WISP 1200 § Takedowns). */
  stopped?: AppTakedown;
  /** It lets the contact's app read a file now (WISP 1200 § A read lane to the contact): the header says so. */
  serving?: boolean;
  /** Called once it leaves the chat (closed, or another app or Open again in its place): a stopped one's opener lets it go. */
  release?: () => void;
}

/** The chat's contact as its header shows them. */
export interface AppContact {
  name: string;
  /** The contact has a name (not only their key). */
  named: boolean;
}

interface Slot {
  box: HTMLElement;
  /** The chat's session (App.tsx keeps it loaded while its app runs). */
  sessionId: string;
  contact: AppContact;
}

const slots = new Map<string, Slot>();
/**
 * Who the contact was in each chat whose panel showed, kept once the panel goes: a Desktop app's window outlives its
 * chat page, and its title still names the contact while the app serves them a file.
 */
const contacts = new Map<string, AppContact>();
const apps = new Map<string, ChatApp>();
const listeners = new Set<() => void>();
let sessions: readonly string[] = [];

function changed() {
  const next = [...apps.keys()].map((linkId) => slots.get(linkId)?.sessionId).filter((id): id is string => !!id);
  if (next.length !== sessions.length || next.some((id, i) => id !== sessions[i])) sessions = next;
  for (const listener of [...listeners]) listener();
}

/**
 * The chat `linkId`'s frame box, its session and its contact, or null when its panel goes (the chat closed): an app
 * running there stops. Called again as the contact's name changes.
 */
export function registerAppSlot(linkId: string, slot: Slot | null): void {
  if (slot) { slots.set(linkId, slot); contacts.set(linkId, slot.contact); return; }
  slots.delete(linkId);
  const app = apps.get(linkId);
  if (app?.stopped) setChatApp(linkId, null);
  else app?.running.stop();
}

export function appSlot(linkId: string): HTMLElement | undefined {
  return slots.get(linkId)?.box;
}

/** Who the contact is in `linkId`, as its chat shows them, or last showed them once it closed. */
export function appContact(linkId: string): AppContact | undefined {
  return contacts.get(linkId);
}

export function chatApp(linkId: string): ChatApp | undefined {
  return apps.get(linkId);
}

export function setChatApp(linkId: string, app: ChatApp | null): void {
  const was = apps.get(linkId);
  if (app) apps.set(linkId, app);
  else if (!apps.delete(linkId)) return;
  if (was?.release && was.release !== app?.release) was.release();
  changed();
}

/**
 * Each chat's presses, in the order pressed: an Open (`webOpener.ts`), or "Back to <app>" on the one running there
 * (`ChatAppResume`). An Open counts as the person's choice only once nothing can refuse it any more (`noteChoice`):
 * one refused (revoked, offline, locked) chose nothing, so an older one still on its way there still opens.
 */
const pressed = new Map<string, number>();
/** The newest press that counted as the person's choice in each chat (`noteChoice`). */
const choices = new Map<string, number>();

/** An Open pressed in the chat `linkId`: its place in the order pressed, not a choice yet (`noteChoice`). */
export function pressTurn(linkId: string): number {
  const turn = (pressed.get(linkId) ?? 0) + 1;
  pressed.set(linkId, turn);
  return turn;
}

/**
 * The person chose what runs in the chat `linkId` now (`turn`, from `pressTurn`; a new press when not given): an open
 * pressed before it, still on its way there, starts nothing. Call it only once `isNewestChoice(linkId, turn)`.
 */
export function noteChoice(linkId: string, turn = pressTurn(linkId)): number {
  choices.set(linkId, turn);
  return turn;
}

/** Whether no press after `turn` (from `pressTurn`) counted as the person's choice in the chat `linkId` yet. */
export function isNewestChoice(linkId: string, turn: number): boolean {
  return (choices.get(linkId) ?? 0) <= turn;
}

/** Shows or hides the app in `linkId`, or puts it over the whole chat (`wide`). */
export function updateChatApp(linkId: string, patch: Partial<Pick<ChatApp, "shown" | "wide" | "serving">>): void {
  const app = apps.get(linkId);
  if (!app) return;
  apps.set(linkId, { ...app, ...patch });
  changed();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/**
 * The app running in the chat `linkId`, if one is. A change to another chat's app (an app there serving and unserving
 * a file, up to 50 times a second) does not draw this one again: each change makes a new object for its own chat only.
 */
export function useChatApp(linkId: string | undefined): ChatApp | undefined {
  const snapshot = () => (linkId ? apps.get(linkId) : undefined);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * The chats whose page is too narrow for an app beside a chat that still works, on a screen wider than a phone (a
 * tablet held upright, a narrow window): an app there covers the chat, as a `full` one does. Beside it, at 768 px with
 * the chat list open, the chat was 0 px wide, and at 1024 px its name was gone and the message field 84 px.
 */
const narrow = new Set<string>();

/** The chat `linkId`'s page is too narrow for an app beside it, or no longer (its panel measures it, ChatAppPanel.tsx). */
export function setChatAppNarrow(linkId: string, on: boolean): void {
  if (narrow.has(linkId) === on) return;
  if (on) narrow.add(linkId); else narrow.delete(linkId);
  changed();
}

/** Whether an app in the chat `linkId` covers the chat, with Back to it, whatever it is: its page is too narrow. */
export function useChatAppNarrow(linkId: string | undefined): boolean {
  const snapshot = () => !!linkId && narrow.has(linkId);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const covers = (linkId: string, app: ChatApp | undefined) => !!app?.shown && (app.wide || app.view === "full" || narrow.has(linkId));

/** Whether the app in the chat `linkId` covers the chat (over its whole width, a `full` one, or no room beside it): all its page needs. */
export function useChatAppCovers(linkId: string | undefined): boolean {
  const snapshot = () => !!linkId && covers(linkId, apps.get(linkId));
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * Whether the app in the chat `linkId` is shown over the chat now, the chat's own dialogs (+ → Apps) out of sight under
 * it: over its whole width, a `full` one or one with no room beside it, and any on a phone.
 */
export function chatAppOver(linkId: string): boolean {
  const app = apps.get(linkId);
  return covers(linkId, app) || (!!app?.shown && window.matchMedia(MOBILE_QUERY).matches);
}

/** The chats an app runs in, by session: App.tsx keeps them loaded. */
export function useAppSessions(): readonly string[] {
  return useSyncExternalStore(subscribe, () => sessions, () => sessions);
}

/**
 * Opened from the Apps page in a chat the person picked (a `chat` app runs in a chat only): the chat takes it as it
 * shows, once its panel is there (Chat.tsx), and opens it as its own + → Apps would. One not taken within a minute (the
 * person went elsewhere) is dropped. Its age is read on the monotonic clock (the map lives only as long as the page): a
 * device clock set back never keeps a stale one, to open by itself the next time that chat shows.
 */
export interface OpenRequest { app: InstalledAppView; options?: OpenAppOptions }
const OPEN_REQUEST_MS = 60_000;
const requests = new Map<string, OpenRequest & { at: number }>();

export function requestOpenInChat(linkId: string, request: OpenRequest): void {
  requests.set(linkId, { ...request, at: performance.now() });
  changed();
}

/** Whether an open request waits for the chat `linkId`. */
export function useOpenRequested(linkId: string | undefined): boolean {
  const snapshot = () => !!linkId && requests.has(linkId);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The open request for the chat `linkId`, once: taken, it is gone. */
export function takeOpenRequest(linkId: string): OpenRequest | undefined {
  const request = requests.get(linkId);
  if (!request) return undefined;
  requests.delete(linkId);
  changed();
  return performance.now() - request.at <= OPEN_REQUEST_MS ? { app: request.app, ...(request.options && { options: request.options }) } : undefined;
}

/**
 * "Chess with Ana": a panel's name, and a Desktop app window's title; "Chess · sharing a file with Ana" while it serves
 * the contact a file (`serving`). Opened alone, given its `ref`: "Chess · app by <fingerprint>", as the web's bar says
 * it, since its title is any words its publisher chose ("Ghostly"). Each name keeps its own direction (an Arabic name in
 * an English title, "Hunt!" in an Arabic one).
 */
export function appWithContact(title: string, linkId: string | null, t: Translate, serving = false, ref?: string): string {
  const contact = linkId ? appContact(linkId) : undefined;
  if (contact) return t(serving ? "apps.view.withSharing" : "apps.view.with", { title: isolate(title), name: isolate(contact.name) });
  return ref ? t("apps.view.aloneTitle", { title: isolate(title), fingerprint: appFingerprint(appRefPublisher(ref)) }) : title;
}
