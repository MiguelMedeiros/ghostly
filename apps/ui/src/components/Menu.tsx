import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { tabbables, useOutsideDismiss, useTabTrap } from "../hooks/useDismiss";
import { safeAreaInsets } from "../hooks/useFloatingBox";
import { useIsMobile } from "../hooks/useIsMobile";
import type { MenuPoint } from "../lib/contextMenu";
import { working } from "../lib/focus";

/** Space kept between a menu and the edges of the window. */
const MARGIN = 8;
/** Space between a menu and its opener (mt-1 / mb-1). */
const GAP = 4;
/** A field the on-screen keyboard types into. */
const TYPED = "input:not([type=checkbox], [type=radio], [type=range], [type=button], [type=submit], [type=file]), textarea, select, [contenteditable]:not([contenteditable=false])";
/**
 * Whether the rows are in a phone's sheet. There a row's hint, and the label of a row with no hint, wrap: cut, the rest
 * showed only in the row's `title`, which a touch screen never shows (the French New menu at a larger text size, an
 * Italian device's Check connection at 200 % text on a 320 px phone).
 */
const InSheet = createContext(false);

/**
 * The menus open now. One at a time, as a desktop's own menus: one that opens closes the others, but those it opens
 * from (its opener is in them). Their outside press could not do it for every way a menu opens: a right-click opens its
 * menu between the press and the release, so at the release the menu open before had a newer layer over it and stayed
 * (three right-clicks on three messages left three menus open), and the keyboard's menu key presses nothing.
 */
const openMenus = new Set<{ menu: RefObject<HTMLElement | null>; close: () => void }>();

/**
 * A dropdown of actions. Every row is one line in every language: the menu is as wide as its longest row
 * (between a floor and the window), and only a row wider than that is cut, with the full text on hover.
 * On a wide screen it drops from its opener and moves over, or up, to stay in the window; on a phone it is a
 * sheet from the bottom with full-width rows, where a row's hint wraps. A wide touch screen's rows (a phone on its side,
 * a tablet) are a thumb's 44 px tall (`md:pointer-coarse`; a phone's sheet keeps its 48). Outside clicks and Escape close it; the arrow keys, Home and End
 * move between the rows that can be used.
 */
export function Menu(props: MenuProps) {
  // Closed, a menu is nothing: no listeners, no media query, no measuring. Each message of a chat has a few, closed.
  return props.open ? <OpenMenu {...props} /> : null;
}

type MenuProps = {
  open: boolean;
  onClose: () => void;
  /** The opener and its positioned wrapper: the menu drops from its end edge, and clicks on it are not "outside". */
  anchorRef: RefObject<HTMLElement | null>;
  testId: string;
  id?: string;
  /** Which edge of the opener the popover lines up with. */
  align?: "start" | "end";
  /** Where it opens when there is room on both sides: under its opener, or over it (as a composer's menu does). */
  prefer?: "down" | "up";
  /** The first usable row takes the focus when the menu opens, so the keys work at once. */
  focusFirst?: boolean;
  /** What a screen reader calls the menu. */
  label?: string;
  /** With `label`: the id of a note inside the menu that says what its rows do, said with the group as the focus enters it. */
  describedBy?: string;
  /**
   * On a wide screen too, drawn over the whole page (placed by its opener, and following it on scroll) rather than
   * inside the opener's wrapper: for an opener in a scrolling list or a row, which would cut the popover off or
   * draw over it.
   */
  portal?: boolean;
  /**
   * A selector for an ancestor of the opener (a chat's message list) that the popover stays inside as well as the
   * window: it moves over, and flips, within the part of the window that ancestor covers.
   */
  within?: string;
  /**
   * Opened by a right-click (lib/contextMenu.ts): with `portal`, on a wide screen, it opens at this point instead of
   * its opener's edge, down and towards the line's end as the webview's menu would, and follows the opener on scroll.
   */
  at?: MenuPoint;
  /**
   * How high it is drawn, as a popover over the whole page or a phone's sheet: the menus' usual `z-50`, or higher for
   * an opener that is itself over everything (a call over a video filling the window).
   */
  stack?: string;
  /**
   * Where a popover over the whole page or a phone's sheet hangs: the page's body, or a modal window its opener is in
   * (a whole-window call), which a screen reader reads alone. On the body, the menu was outside it, out of its reach.
   */
  host?: HTMLElement | null;
  className?: string;
  children: ReactNode;
};

function OpenMenu({ open, onClose, anchorRef, testId, id, align: edge = "end", prefer: wanted = "down", focusFirst, label, describedBy, portal, within, at, stack = "z-50", host, className = "", children }: MenuProps) {
  const pointed = !!at && !!portal;
  const align = pointed ? "start" : edge, prefer = pointed ? "down" : wanted;
  const phone = useIsMobile();
  const ref = useRef<HTMLDivElement>(null);
  useOutsideDismiss(ref, open, onClose, anchorRef);
  // A phone's sheet covers the page with its backdrop, as a dialog does: Tab and Shift+Tab go round its rows. They went
  // on to the page behind it, the sheet still open (the composer's + there opened a second sheet over it).
  useTabTrap(ref, open && phone);
  const [place, setPlace] = useState<{ shift: number; up: boolean; room?: number }>({ shift: 0, up: prefer === "up" });
  const [fixed, setFixed] = useState<{ left: number; top: number; room?: number }>();

  useLayoutEffect(() => {
    if (!open || phone) return;
    /**
     * Up or down, and how tall it may be: on the side with room for it (the preferred one when both have), else on the
     * roomier side, as tall as that room, scrolling. A phone on its side has no room either way for a chat's ⋮ menu,
     * which ran off the screen's bottom edge with nothing to scroll to its last rows.
     */
    const side = (opener: Rect, height: number, box: Rect) => {
      const roomBelow = box.bottom - opener.bottom - GAP - MARGIN, roomAbove = opener.top - box.top - GAP - MARGIN;
      const below = height <= roomBelow, above = height <= roomAbove;
      if (below || above) return { up: prefer === "up" ? above : !below };
      const up = roomAbove > roomBelow;
      return { up, room: Math.max(0, up ? roomAbove : roomBelow) };
    };
    // A right-click's point, kept where it was on its opener as the page scrolls under it.
    const start = at && anchorRef.current?.getBoundingClientRect();
    const opening = (anchor: HTMLElement): Rect => {
      const rect = anchor.getBoundingClientRect();
      if (!at || !start) return rect;
      const x = at.x + rect.left - start.left, y = at.y + rect.top - start.top;
      return { left: x, right: x, top: y, bottom: y };
    };
    const fit = () => {
      const menu = ref.current, anchor = anchorRef.current;
      if (!menu || !anchor) return;
      // In use with the keyboard up, a menu with a field of its own (the reaction picker's search on a phone on its side)
      // has the room left above the keyboard, not the `within` ancestor's. The message list is a few px tall then, and the picker was a
      // sliver in it, its field and what it found out of view.
      const typing = !!portal && typingIn(menu);
      const box = bounds(anchor, typing ? undefined : within);
      // Measured at its own height, without a cap from an earlier fit. Uncapped it has nothing to scroll, so a menu
      // scrolled to its last rows went back to its top: its scroll is put back with the cap.
      const cap = menu.style.maxHeight, scrolled = menu.scrollTop;
      menu.style.maxHeight = "";
      if (portal) {
        // Without the reaction picker's own cap from an earlier fit too (`--menu-room`, index.css): measured at the
        // earlier room, a picker in use could find that it fits beside an opener just out of view, and was drawn there
        // at its full height, its field above the screen and its end under the keyboard.
        const kept = menu.style.getPropertyValue("--menu-room");
        menu.style.removeProperty("--menu-room");
        const rect = menu.getBoundingClientRect(), opener = opening(anchor);
        if (kept) menu.style.setProperty("--menu-room", kept);
        menu.style.maxHeight = cap;
        menu.scrollTop = scrolled;
        const { up, room } = side(opener, rect.height, box);
        const height = room ?? rect.height;
        // Lined up with the opener's start or end edge (the end is the left one in a right-to-left page), kept in the bounds.
        const left = (align === "start") === (getComputedStyle(anchor).direction !== "rtl") ? opener.left : opener.right - rect.width;
        const x = Math.max(box.left + MARGIN, Math.min(left, box.right - MARGIN - rect.width));
        // Too tall for either side of its opener while typing: over it, as tall as all the room above the keyboard.
        const next = typing && room !== undefined ? { left: x, top: box.top + MARGIN, room: Math.max(0, box.bottom - box.top - 2 * MARGIN) }
          : { left: x, top: up ? opener.top - GAP - height : opener.bottom + GAP, room };
        setFixed(was => was?.left === next.left && was.top === next.top && was.room === next.room ? was : next);
        return;
      }
      // Measured where it would open without any correction.
      const before = menu.style.translate;
      menu.style.translate = "0";
      const rect = menu.getBoundingClientRect(), opener = anchor.getBoundingClientRect();
      const left = box.left + MARGIN, right = box.right - MARGIN;
      const shift = rect.left < left ? left - rect.left : rect.right > right ? Math.max(left - rect.left, right - rect.right) : 0;
      const { up, room } = side(opener, rect.height, box);
      menu.style.translate = before;
      menu.style.maxHeight = cap;
      menu.scrollTop = scrolled;
      setPlace(was => was.shift === shift && was.up === up && was.room === room ? was : { shift, up, room });
    };
    // A scroll of the page under it moves its opener; one of its own rows (the wheel, its scrollbar, End) moves nothing.
    const pageScrolled = (e: Event) => { if (!(e.target instanceof Node && ref.current?.contains(e.target))) fit(); };
    // The keyboard coming up or going down moves the opener (the message field's row rides it) while the window hears
    // no resize on iOS: fitted again once the page has its new height.
    let frame = 0;
    const keyboardMoved = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fit); };
    fit();
    window.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("resize", keyboardMoved);
    if (portal) window.addEventListener("scroll", pageScrolled, true);
    // The focus coming into it or leaving it with the keyboard up: over the opener, or back beside it.
    const menu = ref.current;
    menu?.addEventListener("focusin", keyboardMoved);
    menu?.addEventListener("focusout", keyboardMoved);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", fit);
      window.visualViewport?.removeEventListener("resize", keyboardMoved);
      window.removeEventListener("scroll", pageScrolled, true);
      menu?.removeEventListener("focusin", keyboardMoved);
      menu?.removeEventListener("focusout", keyboardMoved);
    };
  }, [open, phone, anchorRef, prefer, portal, align, within, at]);

  // A sheet opened while typing (a long press on a message, the composer's +): the keyboard goes down, as in a native
  // app. iOS keeps it up otherwise, over the sheet's bottom rows, and the keys went on into the field behind the sheet:
  // it moves no focus to a button from a timer (the long press) nor from a tap. A popover too while a keyboard is up
  // (a phone on its side is two panes wide): the composer's + menu opened under the keyboard, every row of it.
  useEffect(() => {
    if (!open || !(phone || keyboardUp())) return;
    const at = document.activeElement;
    if (at instanceof HTMLElement && !ref.current?.contains(at) && at.matches(TYPED)) at.blur();
  }, [open, phone]);

  useEffect(() => {
    if (open && focusFirst) usable(ref.current)[0]?.focus({ preventScroll: true });
  }, [open, focusFirst, phone]);

  // A menu button's way: a menu that closes with the focus in it (Escape, a row chosen) gives the focus back to what
  // had it as the menu opened, its button. A row that moved the focus elsewhere keeps it there, and a field is left
  // alone (on a phone the keyboard would come back up). In the layout phase, as the menu leaves: a dialog a row opens
  // then finds the button focused, and gives the focus back there when it closes. Before, it all went to the page.
  const openedFrom = useRef<Element | null>(null);
  // Closed because another menu opened: the focus is the new one's, never taken back to this one's button.
  const replaced = useRef(false);
  useLayoutEffect(() => {
    const opener = document.activeElement, menu = ref.current;
    openedFrom.current = opener;
    return () => {
      if (replaced.current || !(opener instanceof HTMLElement) || opener === document.body || !opener.isConnected || opener.matches(TYPED)) return;
      if (menu?.contains(document.activeElement)) opener.focus({ preventScroll: true });
    };
  }, []);

  // One menu at a time (openMenus): after the line above, so this one's opener is read before another one closes.
  const closing = useRef(onClose); closing.current = onClose;
  useLayoutEffect(() => {
    const self = { menu: ref, close: () => { replaced.current = true; closing.current(); } };
    const from = anchorRef.current;
    for (const other of [...openMenus]) if (!(from && other.menu.current?.contains(from))) other.close();
    openMenus.add(self);
    return () => { openMenus.delete(self); };
  }, [anchorRef]);

  if (!open) return null;

  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const rows = usable(ref.current);
    // Hung on the page's body, a portal's popover comes last in the Tab order: Tab past its last row went to the top of
    // the page, behind whatever layer it opened from (a whole-window call), the menu still open. It takes the place a
    // menu beside its button has: Tab goes on from the button, Shift+Tab goes back to it, and the menu closes. Its own
    // stops, not only its rows: a group call's volume menu is a slider alone, and Shift+Tab from it went to Leave call.
    const tab = portal && !phone && (e.key === "Tab" || e.code === "Tab");
    const stops = tab && ref.current ? tabbables(ref.current) : [];
    if (tab && stops.length) {
      const opener = openedFrom.current;
      const leaving = e.shiftKey ? document.activeElement === stops[0] : document.activeElement === stops[stops.length - 1];
      if (!leaving || !(opener instanceof HTMLElement) || opener === document.body || !opener.isConnected) return;
      opener.focus({ preventScroll: true });
      if (e.shiftKey) e.preventDefault();
      onClose();
      return;
    }
    if (!rows.length || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1
      : e.key === "ArrowDown" ? (at + 1) % rows.length : (at <= 0 ? rows.length : at) - 1;
    rows[next].focus();
  };

  if (phone) return createPortal(<>
    <div aria-hidden="true" data-testid="menu-backdrop" className={`fixed inset-0 ${stack} bg-black/40 animate-fade-in`} />
    <div ref={ref} id={id} data-testid={testId} data-menu="sheet" role={label ? "group" : undefined} aria-label={label} aria-describedby={describedBy} onKeyDown={keys}
      className={`menu-sheet fixed inset-x-0 bottom-0 ${stack} max-h-[80vh] overflow-y-auto rounded-t-2xl border-t border-border bg-surface-alt pl-[max(0.25rem,env(safe-area-inset-left))] pr-[max(0.25rem,env(safe-area-inset-right))] pt-2 pb-safe shadow-2xl animate-fade-in ${className}`}>
      <div aria-hidden="true" className="mx-auto mb-2 h-1 w-9 rounded-full bg-border-bright" />
      <InSheet.Provider value>{children}</InSheet.Provider>
    </div>
  </>, host ?? document.body);

  if (portal) return createPortal(
    <div ref={ref} id={id} data-testid={testId} data-menu="popover" role={label ? "group" : undefined} aria-label={label} aria-describedby={describedBy} onKeyDown={keys}
      style={{ left: fixed?.left ?? 0, top: fixed?.top ?? 0, maxHeight: fixed?.room, "--menu-room": fixed?.room === undefined ? undefined : `${fixed.room}px` } as CSSProperties}
      className={`fixed ${stack} w-max min-w-44 max-w-[min(20rem,calc(100vw-1rem))] ${fixed?.room === undefined ? "" : "overflow-y-auto overscroll-contain"} rounded-lg border border-border bg-surface-alt py-1 shadow-lg animate-fade-in ${className}`}>
      {children}
    </div>, host ?? document.body);

  return (
    <div ref={ref} id={id} data-testid={testId} data-menu="popover" role={label ? "group" : undefined} aria-label={label} aria-describedby={describedBy} onKeyDown={keys}
      style={{ translate: place.shift ? `${place.shift}px 0` : undefined, maxHeight: place.room } as CSSProperties}
      className={`absolute ${align === "start" ? "start-0" : "end-0"} z-50 w-max min-w-44 max-w-[min(20rem,calc(100vw-1rem))] ${place.room === undefined ? "" : "overflow-y-auto overscroll-contain"} rounded-lg border border-border bg-surface-alt py-1 shadow-lg animate-fade-in ${place.up ? "bottom-full mb-1" : "top-full mt-1"} ${className}`}>
      {children}
    </div>
  );
}

type Rect = { left: number; right: number; top: number; bottom: number };

/** Whether an on-screen keyboard is up (hooks/useViewportHeight.ts). */
const keyboardUp = () => document.documentElement.dataset.keyboard === "true";

/**
 * Whether a menu with a field of its own (the reaction picker's search) has the focus with the keyboard up: in the
 * field, or on what it found, a tap there keeping the place it was tapped in (`.menu-sheet:has(input):focus-within`).
 */
const typingIn = (menu: HTMLElement) => keyboardUp() && menu.contains(document.activeElement) && !!menu.querySelector(TYPED);

/**
 * The window's safe area, or the part of it the opener's `within` ancestor covers. On a phone on its side the notch's
 * side, the rounded corners and the home indicator are off limits: with larger text a menu kept to the window's edges
 * reached into them.
 */
function bounds(anchor: HTMLElement, within?: string): Rect {
  // With a keyboard up iOS keeps the window's height: the room ends where the keyboard starts.
  const width = document.documentElement.clientWidth || window.innerWidth, height = keyboardUp() ? Math.min(window.innerHeight, window.visualViewport?.height ?? window.innerHeight) : window.innerHeight;
  const safe = safeAreaInsets();
  const box = { left: safe.left, top: safe.top, right: width - safe.right, bottom: height - safe.bottom };
  const area = within ? anchor.closest(within)?.getBoundingClientRect() : undefined;
  // An ancestor with no size (not laid out) bounds nothing.
  if (!area?.width || !area.height) return box;
  return { left: Math.max(box.left, area.left), top: Math.max(box.top, area.top), right: Math.min(box.right, area.right), bottom: Math.min(box.bottom, area.bottom) };
}

/** The rows the keys move between: those that can be used now. */
const usable = (menu: HTMLElement | null) => [...menu?.querySelectorAll<HTMLElement>("[data-menu-item]:not(:disabled)") ?? []];

/** Shows the whole text on hover only when the row had to cut it. */
function titleIfCut(row: HTMLElement) {
  const cut = [...row.querySelectorAll<HTMLElement>("[data-menu-text]")].some(el => el.scrollWidth > el.clientWidth);
  if (cut) row.title = row.innerText.replace(/\s+/g, " ").trim();
  else row.removeAttribute("title");
}

export function MenuItem({ icon, children, hint, onClick, danger, disabled, busy, title, testId, className = "", data, checked, radio }: {
  icon?: ReactNode;
  children: ReactNode;
  /**
   * A second, quieter line under the label; one line too in a popover, wrapped in a phone's sheet. A row with a hint
   * keeps its label (a name) on one line; a row with none is an action, whose label wraps in a sheet as a hint does.
   */
  hint?: ReactNode;
  onClick: () => void;
  danger?: boolean;
  /** A row that cannot be used now; its `title` (and hint) say why. */
  disabled?: boolean;
  /**
   * A row whose action is still under way: said busy and unavailable (`working`, lib/focus.ts), a press does nothing.
   * Not `disabled`: it keeps its place in the menu's arrow keys and the focus it has.
   */
  busy?: boolean;
  /** A hover text kept whether or not the row is cut. */
  title?: string;
  testId?: string;
  className?: string;
  /** `data-*` attributes for the row. */
  data?: Record<`data-${string}`, string | number | undefined>;
  /**
   * A row that turns something on or off: whether it is on. A checkbox (`role="checkbox"`, `aria-checked`), not a
   * `menuitemcheckbox`: that role is only valid inside a `role="menu"`, and these menus are groups of buttons (no
   * `menuitem` rows, a note or a field among them), so a screen reader heard a menu item checkbox with no menu around
   * it (axe's aria-required-parent). The keys stay the menu's: arrows, Home and End move to it; Space or Enter toggle.
   */
  checked?: boolean;
  /**
   * With `checked`: a row of a pick-one list (a device, a language, a folder), the one picked checked. A radio
   * (`role="radio"`), so a screen reader does not say the others could be on too; wrap the list in a `role="radiogroup"`
   * named for what it picks where the menu holds more than one.
   */
  radio?: boolean;
}) {
  const sheet = useContext(InSheet);
  const fitTitle = (row: HTMLElement) => { if (!title) titleIfCut(row); };
  return (
    <button type="button" data-testid={testId} data-menu-item onClick={() => { if (!busy) onClick(); }} disabled={disabled} title={title} {...data} {...working(!!busy)}
      {...(checked === undefined ? {} : { role: radio ? "radio" : "checkbox", "aria-checked": checked })}
      onPointerEnter={e => fitTitle(e.currentTarget)} onFocus={e => fitTitle(e.currentTarget)}
      className={`flex w-full min-w-0 items-center whitespace-nowrap px-3 py-2 text-start text-sm transition-colors enabled:hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed data-[loading]:cursor-progress data-[loading]:opacity-80 max-md:min-h-12 max-md:rounded-lg md:pointer-coarse:min-h-11 ${hint ? "gap-3" : "gap-2"} ${danger ? "text-danger-ink" : hint ? "text-text-primary" : "text-text-secondary hover:text-text-primary"} ${className}`}>
      {icon && <span aria-hidden="true" data-menu-icon className={`flex shrink-0 ${hint ? "text-accent" : ""}`}>{icon}</span>}
      {hint
        ? <span className="min-w-0"><span data-menu-text className="block truncate">{children}</span><span data-menu-text className={`block ${sheet ? "whitespace-normal break-words" : "truncate"} text-xs text-text-muted`}>{hint}</span></span>
        : <span data-menu-text className={`min-w-0 ${sheet ? "whitespace-normal break-words" : "truncate"}`}>{children}</span>}
    </button>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 border-t border-border" />;
}
