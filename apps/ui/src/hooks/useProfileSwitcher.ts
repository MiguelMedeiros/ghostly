import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent } from "react";
import { isAltLetterKey } from "../lib/appCommands";
import { canTakeFocus } from "../lib/focus";
import { changesGlance, profileGlance, recounted, type ProfileGlance } from "../lib/profileData";
import { currentProfile, listProfiles, onOwnThemeSaved, type ProfileEntry } from "../lib/profiles";
import { PEEK_EVENT } from "../lib/profilePeek";
import { modalOpen } from "./useAppCommands";

/**
 * The account switcher (WISP 04): the profiles saved on this device, one tap from any of them, like the
 * account switcher of other social apps. The Profile page stays where profiles are made and managed.
 */

const OPEN_EVENT = "open-profile-switcher";
/** Opens the switcher of whichever place holds it now: the account bar on a wide screen, the tab bar on a phone. */
export function openProfileSwitcher(): void {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

/** Alt+Shift+P (⌥⇧P): Ctrl/Cmd+Shift+P is Firefox's private window and cannot be taken from it. */
export const SWITCHER_SHORTCUT = "Alt+Shift+P";
const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const shortcutLabel = () => (isMac() ? "⌥⇧P" : SWITCHER_SHORTCUT);
// The key that types P, as Ctrl+N's (appCommands.ts): on Dvorak the key at a US keyboard's P types L (the rail's).
const isShortcut = (e: globalThis.KeyboardEvent) => e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && isAltLetterKey(e, "p");

export interface OtherProfile { entry: ProfileEntry; glance?: ProfileGlance }

/**
 * The active profile and the others with what can be known of them without starting them (their picture,
 * unread messages left in them, new ones seen waiting for them, whether they are locked). Re-read when
 * profiles or chats change, and when a look at the other profiles found something.
 */
export function useProfileGlances(): { current: ProfileEntry; others: OtherProfile[]; othersUnread: number; othersFresh: number } {
  const [state, setState] = useState(() => ({ current: currentProfile(), others: listProfiles().filter((p) => p.id !== currentProfile().id).map((entry) => ({ entry }) as OtherProfile) }));
  useEffect(() => {
    let alive = true;
    // The last load's number while it reads, 0 once its glances are in.
    let loads = 0, reading = 0;
    const load = () => {
      const current = currentProfile();
      const entries = listProfiles().filter((p) => p.id !== current.id);
      const mine = reading = ++loads;
      setState((old) => ({ current, others: entries.map((entry) => ({ entry, glance: old.others.find((o) => o.entry.id === entry.id)?.glance })) }));
      void Promise.all(entries.map(async (entry) => ({ entry, glance: await profileGlance(entry.id).catch(() => undefined) })))
        .then((others) => { if (alive && mine === reading) { reading = 0; setState({ current, others }); } });
    };
    // Another window's write: only one that can change another profile's glance (not each key typed in a draft); a
    // chat or read mark recounts that profile's unread messages, without opening its database again.
    const onStorage = (e: Event) => {
      const key = e instanceof StorageEvent ? e.key : null;
      const current = currentProfile().id;
      const changes = listProfiles().filter((p) => p.id !== current).map((p) => ({ id: p.id, change: changesGlance(key, p.id) }));
      const ids = new Set(changes.filter((c) => c.change === "unread").map((c) => c.id));
      // A load still reading may have counted before this write: a new one counts after it.
      if (changes.some((c) => c.change === "glance") || (ids.size && reading)) return load();
      if (ids.size) setState((old) => ({ ...old, others: old.others.map((o) => (ids.has(o.entry.id) && o.glance ? { ...o, glance: recounted(o.entry.id, o.glance) } : o)) }));
    };
    load();
    const events = ["profiles-updated", PEEK_EVENT];
    for (const name of events) window.addEventListener(name, load);
    window.addEventListener("storage", onStorage);
    // This profile's own settings change no other profile's glance: only a new colour of its own is drawn.
    const stopTheme = onOwnThemeSaved(() => setState((old) => ({ ...old, current: currentProfile() })));
    return () => {
      alive = false;
      for (const name of events) window.removeEventListener(name, load);
      window.removeEventListener("storage", onStorage);
      stopTheme();
    };
  }, []);
  const othersUnread = state.others.reduce((sum, o) => sum + (o.glance?.unread ?? 0), 0);
  const othersFresh = state.others.reduce((sum, o) => sum + (o.glance?.fresh ?? 0), 0);
  return { ...state, othersUnread, othersFresh };
}

function findSwitcherOpener(): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>("[data-switcher-opener]")) {
    if (canTakeFocus(el)) return el;
  }
  return null;
}

/**
 * Open/closed state of a switcher, opened by `openProfileSwitcher()` and by the keyboard shortcut. Only
 * one place holds it at a time (the account bar and the tab bar are never on screen together).
 */
export function useProfileSwitcher(available: boolean) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  openRef.current = open;
  const returnFocus = useRef<HTMLElement | null>(null);
  const captureFocus = () => {
    const active = document.activeElement;
    returnFocus.current = active instanceof HTMLElement && active !== document.body ? active : null;
  };
  const show = useCallback(() => {
    if (!available) return;
    captureFocus();
    setOpen(true);
  }, [available]);
  const close = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (!restoreFocus) return;
    const target = canTakeFocus(returnFocus.current) ? returnFocus.current : findSwitcherOpener();
    target?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!available) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      // Not behind a modal dialog or the lock screen: the menu would open under it, out of reach.
      if (!isShortcut(e) || modalOpen()) return;
      e.preventDefault();
      // Held down, once (appCommands.ts): each repeat closed and opened it again.
      if (e.repeat) return;
      if (openRef.current) close(true);
      else show();
    };
    window.addEventListener(OPEN_EVENT, show);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener(OPEN_EVENT, show); window.removeEventListener("keydown", onKey); };
  }, [available, show, close]);
  return { open, show, close, toggle: () => (open ? close() : show()) };
}

/**
 * A press held for about half a second (touch or pen), and a right-click: the same as the switcher's
 * chevron. The tap that ends a long press does not also count as a tap.
 */
export function useLongPress(onLongPress: () => void, ms = 480) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pressing = useRef(false), fired = useRef(false), origin = useRef({ x: 0, y: 0 });
  const cancel = () => { clearTimeout(timer.current); pressing.current = false; };
  return {
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.pointerType === "mouse") return;
      fired.current = false; pressing.current = true; origin.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => { pressing.current = false; fired.current = true; navigator.vibrate?.(10); onLongPress(); }, ms);
    },
    onPointerMove: (e: ReactPointerEvent) => { if (pressing.current && Math.hypot(e.clientX - origin.current.x, e.clientY - origin.current.y) > 10) cancel(); },
    onPointerUp: cancel, onPointerCancel: cancel, onPointerLeave: cancel,
    onContextMenu: (e: ReactMouseEvent) => {
      e.preventDefault();
      if (fired.current) return;
      // A right-click, or a phone's own long-press menu arriving before the timer.
      if (pressing.current) { cancel(); fired.current = true; }
      onLongPress();
    },
    onClickCapture: (e: ReactMouseEvent) => { if (fired.current) { fired.current = false; e.preventDefault(); e.stopPropagation(); } },
  };
}
