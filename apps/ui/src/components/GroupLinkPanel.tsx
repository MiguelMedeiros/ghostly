import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { QRCodeSVG } from "qrcode.react";
import { engine } from "@ghostly/browser/platform/engine";
import type { GroupView } from "@ghostly/browser/shared/types";
import { useBackdropDismiss, useBackCloses } from "../hooks/useDismiss";
import { copySecret, shareLink } from "../lib/shareLink";
import { groupLinkUrl } from "../lib/groups";
import { COMMUNITY_LIMITS, MAX_GROUP_MEMBERS } from "@ghostly/core";
import { GroupAvatar } from "./GroupAvatar";
import { useI18n } from "../contexts/I18nContext";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { GroupLinkAskDialog } from "./GroupLinkAskDialog";
import { NAME, withName } from "./apps/aroundName";
import { isolate } from "../lib/ownStatus";

function ShareIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 16V3m0 0L7 8m5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></svg>;
}
function CopyIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3" /></svg>;
}

/** How many members the group takes, and whether it is at that: the panel's "full" line and the Share dialog's hint read it. */
function groupCap(group: GroupView) {
  const cap = group.profile === "community" ? COMMUNITY_LIMITS.members : MAX_GROUP_MEMBERS;
  return { cap, full: group.members.length >= cap };
}

/**
 * A group's link (`group-entry/1`) with everything to hand it out: the QR, the address, Copy and
 * Share, and what the link does. `large` is the screen a new group ends on and the header's Share
 * link; the compact one heads the members panel. The admin replaces it (the old one stops working)
 * or turns it off.
 */
export function GroupLinkPanel({ group, large = false }: { group: GroupView; large?: boolean }) {
  const { t } = useI18n();
  // What became of the link while the panel is open, said once: the address field took another link, or the panel
  // swapped to its "off" line, and nothing read either. The admin hears their New link; a member, what the admin did.
  // The admin's own Turn off and Turn on say themselves: the focus moves to the button in the pressed one's place.
  const url = groupLinkUrl(group), urlWas = useRef(url);
  // Emptied first and said a moment later, so a second New link (the same words) is said again.
  const [changed, setChanged] = useState("");
  const sayTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(sayTimer.current), []);
  useEffect(() => {
    const was = urlWas.current;
    urlWas.current = url;
    if (was === url) return;
    const text = group.isAdmin ? (was && url ? t("group.link.resetDone") : "") : url ? t("group.link.madeNew") : t("group.link.turnedOff");
    setChanged(""); clearTimeout(sayTimer.current);
    if (text) sayTimer.current = setTimeout(() => setChanged(text), 0);
  }, [url, group.isAdmin, t]);
  return <>
    <LinkPanel group={group} large={large} />
    <p role="status" data-testid="group-link-live" className="sr-only">{changed}</p>
  </>;
}

function LinkPanel({ group, large }: { group: GroupView; large: boolean }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  const [said, setSaid] = useState<"" | "copied" | "shared">("");
  const [showQr, setShowQr] = useState(large);
  const [asking, setAsking] = useState<"reset" | "disable" | null>(null);
  const saidTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const shareButton = useRef<HTMLButtonElement>(null), enableButton = useRef<HTMLButtonElement>(null);
  useEffect(() => () => clearTimeout(saidTimer.current), []);
  const url = groupLinkUrl(group);
  // Turning the link off or on swaps the panel and takes the button pressed with it: the focus follows to the one in
  // its place (Turn on the link, or Share), unless it went somewhere else meanwhile.
  const follow = useRef(false);
  const on = !!url;
  useEffect(() => {
    if (!follow.current) return;
    follow.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected && !(active instanceof HTMLDialogElement)) return;
    (on ? shareButton : enableButton).current?.focus();
  }, [on]);
  const community = group.profile === "community";
  const { cap, full } = groupCap(group);
  const flash = (what: "copied" | "shared") => {
    setSaid(what); clearTimeout(saidTimer.current);
    saidTimer.current = setTimeout(() => setSaid(""), 2500);
  };
  const run = async (action: () => Promise<unknown>, swaps = false) => {
    setBusy(true); setError(null); follow.current = swaps;
    try { await action(); } catch (e) { follow.current = false; setError(e instanceof Error ? problemText(e, t) : { tone: "error", title: t("group.error.generic") }); } finally { setBusy(false); }
  };
  // Emptied at each click, so a second Copied is said again.
  const copy = async () => {
    setError(null); setSaid("");
    try { await copySecret(url); flash("copied"); } catch { setError({ tone: "error", title: t("group.link.copyFailed") }); }
  };
  const share = async () => {
    setError(null); setSaid("");
    try {
      // The group's name isolated in the title the share sheet shows, a line in the app's direction.
      const outcome = await shareLink(url, group.name ? t("group.link.shareTitle", { name: isolate(group.name) }) : t("group.link.shareTitleUnnamed"), shareButton.current);
      if (outcome !== "cancelled") flash(outcome);
    } catch { setError({ tone: "error", title: t("group.link.shareFailed") }); }
  };
  // A screen reader says neither button's new label: Copied and Shared are said here, a refusal by its error's alert.
  const saidStatus = <span role="status" data-testid="group-link-said" className="sr-only">{said === "copied" ? t("group.link.copied") : said === "shared" ? t("group.link.shared") : ""}</span>;
  const note = full ? t("group.link.full", { count: cap }) : community ? t("group.link.noteCommunity", { count: cap }) : t("group.link.note", { count: cap });

  // A community member's panel stays open while the admin turns the link off (the Share dialog): only the admin turns it
  // on again, so a member is told so, with no button the engine would refuse. Turn on is a thumb's height on a phone.
  if (!url) return <div className={large ? "text-center" : "mt-4"} data-testid="group-link" data-state="off">
    {!large && <h3 className="text-xs font-bold uppercase tracking-wider text-accent">{t("group.link.title")}</h3>}
    <p className="mt-1 text-sm text-text-muted">{group.isAdmin ? t("group.link.off") : t("group.link.offMember")}</p>
    {group.isAdmin && <button ref={enableButton} disabled={full} aria-disabled={busy || undefined} onClick={() => { if (!busy) void run(() => engine.call("enableGroupLink", { groupId: group.id }), true); }} data-testid="group-link-enable"
      className="mt-2 min-h-9 rounded-lg bg-accent px-3 py-1.5 touch:min-h-11 text-sm font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] disabled:opacity-40 aria-disabled:opacity-40">{full ? t("group.link.fullShort") : t("group.link.enable")}</button>}
    {error && <Notice problem={error} className="mt-2 text-xs" />}
  </div>;

  const field = <input readOnly dir="ltr" value={url} aria-label={t("group.link.title")} data-testid="group-link-url" onFocus={e => e.currentTarget.select()}
    className={`min-w-0 flex-1 rounded-lg bg-input-bg px-3 font-mono text-text-secondary focus:outline-none focus:ring-1 focus:ring-accent ${large ? "py-2.5 text-xs" : "py-1.5 text-[11px]"}`} />;
  // Copy and Share are drawn by their fill: a border in forced colors only, where the fill is gone (as devices/DeviceDialog's primaryButton).
  // Large, they share a row from their own width up (flex-auto), so at a larger text size the second goes under the
  // first rather than past the dialog's edge.
  const copyButton = <button onClick={() => void copy()} data-testid="group-link-copy"
    className={`inline-flex items-center justify-center gap-1.5 rounded-lg font-semibold forced-colors:border forced-colors:border-[color:ButtonText] ${large ? "min-h-11 flex-auto bg-surface-alt px-4 text-sm text-text-primary hover:bg-surface-hover" : "shrink-0 bg-surface-alt px-2.5 py-1.5 text-xs text-text-primary hover:bg-surface-hover touch:min-h-11 touch:px-3"}`}>
    <CopyIcon /><span>{said === "copied" ? t("group.link.copied") : t("common.copy")}</span>
  </button>;
  const shareButtonEl = <button ref={shareButton} onClick={() => void share()} data-testid="group-link-share"
    className={`inline-flex items-center justify-center gap-1.5 rounded-lg bg-accent font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] ${large ? "min-h-11 flex-auto px-4 text-sm" : "shrink-0 px-2.5 py-1.5 text-xs touch:min-h-11 touch:px-3"}`}>
    <ShareIcon /><span>{said === "shared" ? t("group.link.shared") : t("group.link.share")}</span>
  </button>;
  // For every member who sees the panel, not the admin alone: a community group's member hands its link out too.
  // On a phone the panel's everyday buttons (Share, Copy, this one) are a thumb's height, as the two that end the link.
  const qrToggle = <button onClick={() => setShowQr(v => !v)} aria-expanded={showQr} data-testid="group-link-qr-toggle" className="rounded px-2 py-1 text-xs text-text-secondary hover:bg-surface-hover hover:text-text-primary touch:min-h-11 touch:px-3">{showQr ? t("group.link.hideQr") : t("group.link.showQr")}</button>;
  // On a phone the two that end the shared link are a thumb's height, on a row of their own: not one mis-tap from Show QR.
  // While the engine works they are aria-disabled, not disabled: the ask dialog gives the focus back to the one pressed,
  // and a disabled button drops it to the page (New link stays, as do both on a refusal).
  const adminControls = group.isAdmin && <div className={`flex flex-wrap gap-1 max-md:basis-full touch:gap-2 ${large ? "justify-center" : ""}`}>
    <button aria-disabled={busy || undefined} onClick={() => { if (!busy) setAsking("reset"); }} data-testid="group-link-reset"
      title={t("group.link.resetHint")} className="rounded px-2 py-1 text-xs text-text-secondary hover:bg-surface-hover hover:text-text-primary aria-disabled:opacity-40 touch:min-h-11 touch:px-3">{t("group.link.reset")}</button>
    <button aria-disabled={busy || undefined} onClick={() => { if (!busy) setAsking("disable"); }} data-testid="group-link-disable"
      title={t("group.link.disableHint")} className="rounded px-2 py-1 text-xs text-danger hover:bg-danger/10 aria-disabled:opacity-40 touch:min-h-11 touch:px-3">{t("group.link.disable")}</button>
    {asking && <GroupLinkAskDialog kind={asking} onClose={() => setAsking(null)}
      onConfirm={() => { const reset = asking === "reset"; setAsking(null); void run(() => reset ? engine.call("enableGroupLink", { groupId: group.id, reset: true }) : engine.call("disableGroupLink", { groupId: group.id }), !reset); }} />}
  </div>;
  // Large, on a short screen it gives up some of its size (never under 140px) before the dialog has to scroll.
  const qr = <div data-testid="group-link-qr" className={`mx-auto w-fit max-w-full rounded-2xl bg-white p-3 [&_svg]:h-auto [&_svg]:max-w-full ${large ? "[&_svg]:w-[clamp(140px,28dvh,248px)]" : "mt-2"}`}>
    <QRCodeSVG value={url} size={large ? 248 : 184} marginSize={1} title={t("group.link.qrTitle")} bgColor="#ffffff" fgColor="#0b0f1a" level="M" />
  </div>;

  if (large) return <div className="flex flex-col gap-3" data-testid="group-link" data-state="on">
    {qr}
    <div className="flex">{field}</div>
    <div className="flex flex-wrap gap-2">{saidStatus}{shareButtonEl}{copyButton}</div>
    <p data-testid="group-link-note" className={`rounded-lg bg-surface-alt/80 p-3 text-xs leading-relaxed ${full ? "text-warn-ink" : "text-text-secondary"}`}>{note}</p>
    {adminControls}
    {error && <Notice problem={error} className="text-center text-xs" />}
  </div>;

  return <div className="mt-4 rounded-xl border border-border bg-surface-alt/40 p-3" data-testid="group-link" data-state="on">
    <h3 className="text-xs font-bold uppercase tracking-wider text-accent">{t("group.link.title")}</h3>
    <div className="mt-2 flex">{field}</div>
    <div className="mt-2 flex flex-wrap items-center gap-1.5">{saidStatus}{shareButtonEl}{copyButton}{qrToggle}{adminControls}</div>
    <p data-testid="group-link-note" className={`mt-2 text-xs ${full ? "text-warn-ink" : "text-text-muted"}`}>{note}</p>
    {showQr && qr}
    {error && <Notice problem={error} className="mt-2 text-xs" />}
  </div>;
}

/**
 * The group's link as the main thing on screen: after creating a group (`created`), and from the
 * header's Share link. Closed, it gives the focus back to what opened it, or to `returnFocus` when nothing did (a
 * new group opens on it by itself) or that is gone.
 */
export function GroupShareDialog({ group, created = false, onClose, returnFocus }: { group: GroupView; created?: boolean; onClose(): void; returnFocus?: RefObject<HTMLElement | null> }) {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useBackCloses(onClose);
  useEffect(() => {
    // `opener` read as it closes, not now: what it names may have changed meanwhile (the header's Share, gone with the link).
    const before = document.activeElement as HTMLElement | null, opener = () => returnFocus?.current;
    const element = dialog.current!; element.showModal();
    // Share first, not the address field (which would select itself and scroll to its end). Then scrolled into view by
    // scrollIntoView, which keeps it clear of the sticky footer (the dialog's scroll-padding below) in every engine.
    const share = element.querySelector<HTMLButtonElement>('[data-testid="group-link-share"]');
    share?.focus({ preventScroll: true });
    share?.scrollIntoView?.({ block: "nearest" });
    return () => {
      element.close();
      const back = before && before !== document.body && before.isConnected ? before : opener();
      if (back?.isConnected) back.focus();
    };
  }, [returnFocus]);
  // The link turned off or on elsewhere (the admin, another of my devices) swaps the panel with what had the focus:
  // Done, the dialog's next stop, has it rather than the page.
  const done = useRef<HTMLButtonElement>(null);
  const linkOn = !!group.entryLink, wasOn = useRef(linkOn);
  const { full } = groupCap(group);
  useEffect(() => {
    if (wasOn.current === linkOn) return;
    wasOn.current = linkOn;
    const active = document.activeElement;
    if (!active || active === document.body || active === dialog.current) done.current?.focus();
  }, [linkOn]);
  return createPortal(<dialog ref={dialog} {...backdrop} onCancel={e => { e.preventDefault(); onClose(); }} aria-labelledby={`${id}-title`} data-testid="group-share-dialog"
    className="m-auto w-[calc(100%_-_2_*_max(1rem,env(safe-area-inset-left),env(safe-area-inset-right)))] max-w-sm max-h-[min(92dvh,calc(100dvh_-_2_*_max(0.75rem,env(safe-area-inset-top),env(safe-area-inset-bottom))))] overflow-y-auto scroll-pb-20 rounded-2xl border border-border bg-sidebar-bg p-5 text-text-primary shadow-2xl backdrop:bg-black/60">
    <div className="mb-4 text-center">
      <GroupAvatar picture={group.picture} size={64} testId="group-share-avatar" className="mx-auto mb-3 bg-accent/15" />
      <h2 id={`${id}-title`} className="break-words text-lg font-semibold">{created ? (group.name ? withName(t("group.share.ready", { name: NAME }), group.name) : t("group.share.readyUnnamed")) : (group.name ? withName(t("group.share.title", { name: NAME }), group.name) : t("group.share.titleUnnamed"))}</h2>
      {/* What opening the link does, while there is one and room: turned off under the open dialog, or the group full,
          the panel says so instead. */}
      {linkOn && !full && <p className="mt-1 text-sm text-text-muted">{created ? t("group.share.createdHint") : t("group.share.hint")}</p>}
    </div>
    <GroupLinkPanel group={group} large />
    {/* The way out stays in view at the dialog's foot while the rest scrolls: on a phone it was under the fold. It is
        4.5rem high (pt-2, a min-h-11 button, pb-5); the dialog's scroll-pb-20 is that plus room for a focus ring, so
        whatever the focus or a scroll into view brings up (Share on open, the next button on Tab) stops above it. */}
    <div className="sticky -bottom-5 -mx-5 -mb-5 mt-4 bg-sidebar-bg px-5 pb-5 pt-2">
      <button ref={done} onClick={onClose} data-testid="group-share-done" className="min-h-11 w-full rounded-lg px-4 text-sm text-text-secondary hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent">
        {created ? t("group.share.open") : t("group.share.done")}
      </button>
    </div>
  </dialog>, document.body);
}
