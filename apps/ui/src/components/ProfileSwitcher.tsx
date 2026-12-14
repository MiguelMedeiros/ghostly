import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type RefObject } from "react";
import { useI18n } from "../contexts/I18nContext";
import { useSettings } from "../contexts/SettingsContext";
import { useMyAvatar } from "../hooks/useAvatars";
import { shortcutLabel, type OtherProfile, type useProfileGlances } from "../hooks/useProfileSwitcher";
import { THEME_COLOR, switchProfile, themeOf } from "../lib/profiles";
import { ProfileBadge } from "./ProfileBadge";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { useOutsideDismiss } from "../hooks/useDismiss";
import { InstallMenuItem } from "./InstallApp";
import { openJoinAnother } from "../lib/devices";
import { listText } from "../lib/listText";
import { StatusMenuItem } from "./StatusPicker";
import { safeAreaInsets } from "../hooks/useFloatingBox";

const LockIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
);

/** The popover's gap over the account bar (`mb-1`), and what it keeps clear of the top of the window. */
const POPOVER_GAP = 4;
const POPOVER_MARGIN = 8;

/**
 * The switcher itself: the active profile on top in its colors, which opens the Profile page, and its status (StatusPicker.tsx); the others
 * below with their picture, what they left unread and whether something new waits for them, one tap each; then Add a profile and Manage profiles,
 * and Install app while the web app can be installed.
 * A popover over the account bar on a wide screen, a sheet from the bottom on a phone. Arrow keys, Home/End,
 * Enter; Escape closes.
 */
export function ProfileSwitcherMenu({ variant, glances, onClose }: {
  variant: "popover" | "sheet";
  glances: ReturnType<typeof useProfileGlances>;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const { t } = useI18n();
  const nav = useAppNavigation();
  const { settings } = useSettings();
  const myAvatar = useMyAvatar();
  const menuRef = useRef<HTMLDivElement>(null);
  const { current, others } = glances;
  const items = () => [...(menuRef.current?.querySelectorAll<HTMLElement>("[role^='menuitem']") ?? [])];

  // Over the account bar the popover is as tall as its rows: on a phone on its side (390px high) a second profile
  // already put its top off the screen, with nothing to scroll. It takes the room above the bar and scrolls in it.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (variant !== "popover" || !menu) return;
    const parent = menu.offsetParent;
    const fit = () => {
      const bar = menu.offsetParent?.getBoundingClientRect();
      if (!bar) return;
      menu.style.maxHeight = `${Math.max(0, Math.floor(bar.top - safeAreaInsets().top - POPOVER_GAP - POPOVER_MARGIN))}px`;
    };
    fit();
    const observer = typeof ResizeObserver === "function" && parent ? new ResizeObserver(fit) : null;
    if (parent) observer?.observe(parent);
    window.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("resize", fit);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", fit);
      window.visualViewport?.removeEventListener("resize", fit);
    };
  }, [variant, others.length]);
  // The most likely next step has focus: the first other profile, or adding one (past this profile and its status).
  useEffect(() => {
    const target = items()[2];
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
  }, []);
  // Escape, Back and outside presses go through `useOutsideDismiss`: a tap on the phone sheet's backdrop drops its
  // trailing click so controls behind it are not pressed, an Escape works even when the focus left the rows, and open
  // `<dialog>` layers over the switcher take precedence. Outside presses leave focus where the person clicked.
  const pointerOutside = useRef(false);
  const openerRef = useMemo<RefObject<HTMLElement | null>>(() => ({
    get current() { return document.querySelector<HTMLElement>("[data-switcher-opener]"); },
  }), []);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      pointerOutside.current = !menuRef.current?.contains(target) && !target?.closest?.("[data-switcher-opener]");
    };
    const onKey = () => { pointerOutside.current = false; };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, []);
  useOutsideDismiss(menuRef, true, () => {
    const restore = !pointerOutside.current;
    pointerOutside.current = false;
    onClose(restore);
  }, openerRef);

  const onKeyDown = (e: KeyboardEvent) => {
    const list = items(), at = list.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) => { e.preventDefault(); list[(to + list.length) % list.length]?.focus(); };
    // With the menu itself focused (a press on its title), ArrowUp starts from its last row, as ArrowDown from its first.
    if (e.key === "ArrowDown") move(at + 1);
    else if (e.key === "ArrowUp") move(at < 0 ? list.length - 1 : at - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(list.length - 1);
    // Tab leaves it as from its button (the menu button pattern, Menu.tsx's popover): the focus goes back to what opened
    // it, Tab goes on from there and Shift+Tab stays on it. Closed with the focus still in it, Tab started from where it
    // was: after every control from the phone's sheet, the last thing on the page, and the focus fell to the page's body.
    else if (e.key === "Tab" || e.code === "Tab") {
      onClose();
      if (e.shiftKey && !menuRef.current?.contains(document.activeElement)) e.preventDefault();
    }
  };
  // On a phone the Profile page has no tab: it lives under Settings, whose tab holds this sheet. On a wide
  // screen it is a place of the account bar.
  const go = (path: string, state?: Record<string, unknown>) => { onClose(false); if (variant === "sheet") nav.openUnder("/settings", path, state); else nav.place(path, state); };
  const switchTo = (other: OtherProfile) => switchProfile(other.entry.id, { avatar: other.glance?.avatar });

  const itemClass = "w-full flex items-center gap-3 px-3 text-start rounded-lg cursor-pointer hover:bg-surface-hover focus-visible:outline-none focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent";
  const color = THEME_COLOR[themeOf(current.id)];
  const nickname = settings.defaultNickname || t("common.anonymous");

  const menu = (
    <div ref={menuRef} tabIndex={-1} role="menu" aria-label={t("profileSwitcher.title")} data-testid="profile-switcher" data-app-height={variant === "sheet" ? "" : undefined} onKeyDown={onKeyDown}
      className={variant === "sheet"
        ? "profile-switcher-sheet fixed inset-x-0 bottom-[calc(100%-var(--app-height,100%))] !max-h-[min(80dvh,calc(var(--app-height,100dvh)-env(safe-area-inset-top)-1rem))] z-50 rounded-t-2xl border-t border-border bg-panel-header pt-2 pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))] pb-safe [[data-keyboard=true]_&]:!pb-2 shadow-2xl"
        : "profile-switcher-popover absolute left-2 right-2 bottom-full mb-1 z-50 max-w-80 overflow-y-auto overscroll-contain rounded-xl border border-border bg-panel-header p-1.5 shadow-2xl"}>
      {variant === "sheet" && <div aria-hidden="true" className="mx-auto mb-2 mt-0.5 h-1 w-9 rounded-full bg-border-bright" />}
      <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-1.5">
        <span className="text-xs font-semibold uppercase tracking-wide text-text-muted">{t("profileSwitcher.title")}</span>
        {variant === "popover" && <kbd className="text-[10px] text-text-muted font-sans" aria-hidden="true">{shortcutLabel()}</kbd>}
      </div>

      <button type="button" role="menuitem" data-testid="profile-switcher-current"
        aria-label={t("common.sentences", { first: listText([current.name, nickname, t("profileSwitcher.current")], t), second: t("profileSwitcher.open") })}
        onClick={() => go("/profile")} className={`${itemClass} min-h-14 py-2`}>
        <span className="shrink-0 rounded-full" style={{ boxShadow: `0 0 0 2px var(--theme-panel-header), 0 0 0 4px ${color}` }}>
          <ProfileBadge entry={current} size={38} avatar={myAvatar} />
        </span>
        {/* The person's own words, in their own direction, on the box that cuts them, as a chat's name: a Latin name in
            Arabic is cut at its end, not its start. Each box is as wide as its words, so a short one stays at the start. */}
        <span className="flex-1 min-w-0 flex flex-col items-start">
          <span dir="auto" className="max-w-full truncate text-sm font-semibold text-text-primary">{current.name}</span>
          <span dir="auto" className="max-w-full truncate text-xs text-text-muted">{nickname}</span>
        </span>
        <span className="shrink-0 flex items-center gap-0.5 text-xs text-text-secondary" aria-hidden="true">
          {t("profileSwitcher.open")}
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className="rtl:-scale-x-100"><path d="m9 6 6 6-6 6" /></svg>
        </span>
      </button>
      <StatusMenuItem className={itemClass} onClose={onClose} />

      {others.length > 0 && <div role="none" className="my-1 border-t border-border" />}
      {others.map((other) => {
        const { entry, glance } = other;
        const unread = glance?.unread ?? 0, fresh = glance?.fresh ?? 0;
        const status = glance?.locked ? t("profileSwitcher.locked")
          : glance?.standby ? t("profileSwitcher.standby")
          : listText([fresh ? t("profileSwitcher.new") : "", unread ? t("profileSwitcher.unread", { count: unread }) : ""].filter(Boolean), t);
        return (
          <button key={entry.id || "default"} type="button" role="menuitemradio" aria-checked="false" data-testid="profile-switcher-item"
            aria-label={listText([t("profileSwitcher.switchTo", { name: entry.name }), ...(status ? [status] : [])], t)}
            onClick={() => switchTo(other)} className={`${itemClass} min-h-12 py-1.5`}>
            <span className="shrink-0 rounded-full" style={{ boxShadow: `0 0 0 2px ${THEME_COLOR[themeOf(entry.id)]}66` }}>
              <ProfileBadge entry={entry} size={32} avatar={glance?.avatar} />
            </span>
            <span className="flex-1 min-w-0 flex"><span dir="auto" className="min-w-0 truncate text-sm text-text-primary">{entry.name}</span></span>
            {glance?.locked
              ? <span className="shrink-0 text-text-muted" title={t("profileSwitcher.locked")} data-testid="profile-switcher-locked"><LockIcon /></span>
              : glance?.standby
              // On standby here (WISP 06): the profile runs on another device, so no count is shown for it.
              ? <span data-testid="profile-switcher-standby" aria-hidden="true" className="shrink-0 h-5 px-1.5 rounded-full border border-border-bright text-[11px] font-semibold leading-[18px] text-text-secondary">{t("profileSwitcher.standby")}</span>
              : <>
                {/* Seen waiting for it since it last ran (WISP 04 § Checking other profiles): it arrives when it runs. */}
                {fresh > 0 && <span data-testid="profile-switcher-new" aria-hidden="true" className="shrink-0 h-5 px-1.5 rounded-full border border-accent text-[11px] font-semibold leading-[18px] text-accent">{t("profileSwitcher.newShort")}</span>}
                {unread > 0 && <span data-testid="profile-switcher-unread" aria-hidden="true" className="shrink-0 min-w-5 h-5 px-1.5 rounded-full bg-accent text-[11px] font-bold leading-5 text-center text-on-accent tabular-nums">{unread > 99 ? "99+" : unread}</span>}
              </>}
          </button>
        );
      })}

      <div role="none" className="my-1 border-t border-border" />
      <button type="button" role="menuitem" data-testid="profile-switcher-add" onClick={() => go("/profile", { newProfile: true })} className={`${itemClass} min-h-11 py-1.5 text-sm text-text-secondary`}>
        <span aria-hidden="true" className="grid place-items-center w-8 h-8 shrink-0 rounded-full border border-dashed border-border-bright text-lg leading-none">+</span>
        {t("profileSwitcher.add")}
      </button>
      {/* A profile that lives on another device (WISP 06): a new profile here, which opens on adding this device. */}
      {/* The menu gives the focus back to its button as it closes: the scanner hands it back there, as the status's picker. */}
      <button type="button" role="menuitem" data-testid="profile-switcher-join" onClick={() => { onClose(); openJoinAnother(); }} className={`${itemClass} min-h-11 py-1.5 text-sm text-text-secondary`}>
        <span aria-hidden="true" className="grid place-items-center w-8 h-8 shrink-0">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="4" width="13" height="10" rx="1.5" /><path d="M5 18h7" /><rect x="16" y="8" width="6" height="12" rx="1.5" /><path d="M19 17h.01" /></svg>
        </span>
        {t("devices.join.another")}
      </button>
      <button type="button" role="menuitem" data-testid="profile-switcher-manage" onClick={() => go("/profile")} className={`${itemClass} min-h-11 py-1.5 text-sm text-text-secondary`}>
        <span aria-hidden="true" className="grid place-items-center w-8 h-8 shrink-0">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="8" r="4" /><path d="M2 21a7 7 0 0 1 14 0" /><path d="M19 8v6M16 11h6" /></svg>
        </span>
        {t("profileSwitcher.manage")}
      </button>
      <InstallMenuItem onClose={() => onClose()} className={`${itemClass} min-h-11 py-1.5 text-sm text-text-secondary`} />
    </div>
  );

  if (variant === "popover") return menu;
  return (
    <>
      <div aria-hidden="true" className="fixed inset-0 z-40 bg-black/40" data-testid="profile-switcher-backdrop" />
      {menu}
    </>
  );
}
