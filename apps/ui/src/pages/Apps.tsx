import { Fragment, Suspense, lazy, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Navigate } from "react-router-dom";
import { engine } from "@ghostly/browser/platform/engine";
import type { AppStoreSummary, BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { appsListed, type AppListing } from "@ghostly/core";
import { Block, Page, PageAction, Section } from "../components/layout";
import { Button, Notice } from "../components/wallet/ui";
import { Toast } from "../components/ui/Toast";
import { SearchStatus } from "../components/ui/SearchStatus";
import { useToast } from "../hooks/useToast";
import { useFocusBack } from "../hooks/useFocusBack";
import { useI18n, type Translate } from "../contexts/I18nContext";
import { draftDirection } from "../lib/documentLanguage";
import { AppIcon, Fingerprint } from "../components/apps/AppIcon";
import { AppInstallDialog, InstalledAppDialog } from "../components/apps/AppInstallDialog";
import { removedLine } from "../components/apps/removedLine";
import { stoppedSaid } from "../components/apps/stoppedSaid";
import { AddAppDialog } from "../components/apps/AddAppDialog";
import { AppChatPicker } from "../components/apps/AppChatPicker";
import { StudioLoading } from "../components/apps/StudioLoading";
import { NAME, withName } from "../components/apps/aroundName";
import { useAppsState } from "../lib/apps/flag";
import { appStopped, appsTold, refreshInstalledApps, refreshInstalledAppsAfter, useBuiltInApps, useInstalledApps, useInstalledAppsFailure } from "../lib/apps/installed";
import { useTryAgain } from "../lib/apps/tryAgain";
import { kept } from "../lib/apps/kept";
import { openApp, type OpenAppOptions } from "../lib/apps/open";
import { appErrorCode, appErrorText, appErrorView, appStoreProblemText } from "../lib/apps/errors";
import { date } from "../lib/identities";
import { listParts } from "../lib/listText";
import { isolate } from "../lib/ownStatus";
import { sameNameForm } from "../lib/groups";
import { studioLauncherCopy } from "../miniapps/studioRegistry";

const LazyPlsEscrowStudioHost = lazy(() =>
  import("../miniapps/PlsEscrowStudioHost").then((m) => ({ default: m.PlsEscrowStudioHost })),
);

/*
 * Apps (WISP 1200 § Discovery, § Stores, § Updates), a page beside the chat list as Wallets and Identities are: the
 * mini-apps installed in this profile, the stores the person added and what each lists, and Add for a pasted app or
 * store link. Opening it is when the update check runs (the engine asks nothing while no app is installed); a store
 * is read when the person adds it or refreshes it. Shown only where Apps is available (`useAppsAvailable`).
 */

/** What a line under an installed app says: what needs the person first, else its tagline. */
function appHint(app: InstalledAppView, t: Translate): { lead?: string; text: string; tone: "muted" | "warning" | "danger" } {
  if (appStopped(app)) return { text: t("apps.app.stopped"), tone: "danger" };
  if (app.run.status === "needs-files") return { text: t("apps.app.needsFiles"), tone: "warning" };
  if (app.pending) return { text: t("apps.app.updateAsks"), tone: "warning" };
  // The version this client's own list pins is no stranger's (WISP 1200 § Built-in apps).
  // What the row is there to say comes first: on a phone the one line is cut at its end, and a tagline is long.
  if (app.unknownPublisher && !app.builtIn) return { lead: t("apps.install.unknownPublisher"), text: app.tagline, tone: "muted" };
  return { text: app.tagline, tone: "muted" };
}

/**
 * A row's one line under its title: Ghostly's own words (`lead`), then the app's tagline. Each reads in its own direction
 * and only the tagline is cut: in Arabic an English tagline in the same run took "Ghostly" and its start off the line.
 * The tagline goes under Ghostly's words when the line leaves it less than a few words (a large text size on a phone):
 * beside them, Japanese kept 2 px of it, not even its "…", and French ran the words themselves past the screen.
 */
function HintLine({ lead, text, testId, className }: { lead?: string; text: string; testId: string; className: string }) {
  if (!lead) return <span dir="auto" data-testid={testId} className={`text-match-parent block text-xs truncate ${className}`}>{text}</span>;
  return (
    <span data-testid={testId} className={`flex flex-wrap min-w-0 text-xs ${className}`}>
      <span className="max-w-full whitespace-pre-wrap">{`${lead} · `}</span>
      <span dir="auto" className="min-w-0 flex-[1_1_4rem] truncate">{text}</span>
    </span>
  );
}

/** Which of an app's row's controls had the focus as the row went: the next row's same one takes it. */
type RowControl = "open" | "details" | "remove";
const ROW_CONTROL: Record<RowControl, readonly string[]> = {
  open: ["installed-app-open", "built-in-app-open"],
  details: ["installed-app-details"],
  remove: ["built-in-app-remove"],
};
/** An app's row on the page, by its kind and app: an app allowed in another tab has both for a draw. */
const rowOf = (kind: "installed-app" | "built-in-app", ref: string) => `[data-testid=${kind}][data-ref="${CSS.escape(ref)}"]`;
/** A row gone from under the focus: its control that had it, and the rows after and before it as last drawn, nearest first. */
type HandOver = { control: RowControl; after: readonly string[]; before: readonly string[] };
type RowGone = (row: string, ref: string, control: RowControl) => void;

/** Called by an app's row as it goes (its ref's cleanup, while it is still there): its control that has the focus, if any. */
function focusedIn(row: HTMLElement, control: (active: Element) => RowControl): RowControl | null {
  const active = document.activeElement;
  return active && row.contains(active) ? control(active) : null;
}

/** The control a gone row's focus goes to: the same one in the nearest row still there after it, else before it. */
function handOverTarget(to: HandOver): HTMLElement | null {
  const list = document.querySelector("[data-testid=apps-installed]");
  const same = ROW_CONTROL[to.control].map((id) => `[data-testid=${id}]:not(:disabled)`).join(",");
  for (const selector of [...to.after, ...to.before]) {
    const row = list?.querySelector(selector);
    const target = row?.querySelector<HTMLElement>(same) ?? row?.querySelector<HTMLElement>("button:not(:disabled)");
    if (target) return target;
  }
  return null;
}

/**
 * Where an install screen gives the focus back when the control that opened it went while it was open (the app
 * installed or allowed in another tab, its listing taken down by the page's update check): the listing's row, which
 * says why its Install went (it takes the focus then too); the app's row in the installed list, its Open first (as
 * after an install here); the listing's store; else Add. Never the page.
 */
function installScreenBack(ref: string, store?: string): RefObject<HTMLElement | null> {
  return {
    get current() {
      const block = store === undefined ? null : document.querySelector(`[data-testid=app-store][data-key="${CSS.escape(store)}"]`);
      const listing = block?.querySelector<HTMLElement>(`[data-testid=app-listing][data-ref="${CSS.escape(ref)}"][tabindex]`);
      const row = document.querySelector(rowOf("installed-app", ref));
      return listing ?? row?.querySelector<HTMLElement>("[data-testid=installed-app-open]") ?? row?.querySelector<HTMLElement>("button")
        ?? block?.querySelector<HTMLElement>("button:not(:disabled)") ?? document.querySelector<HTMLElement>("[data-testid=apps-add]");
    },
  };
}

/** Drawn again only when its app changed, not for the page's toast, screens or a store's read (each callback is the page's one). */
const InstalledRow = memo(function InstalledRow({ app, shared, onDetails, onOpen, onGone }: { app: InstalledAppView; shared: boolean; onDetails: (ref: string) => void; onOpen: (app: InstalledAppView) => void; onGone: RowGone }) {
  const { t } = useI18n();
  const hint = appHint(app, t);
  const color = { muted: "text-text-muted", warning: "text-test-money-ink", danger: "text-danger-ink" }[hint.tone];
  // Named with all it shows, in its order, then "details": "Chess 1.2.0 Stopped: details". A voice saying what is on
  // screen finds it (Label in Name), and a screen reader hears the line under the title (Stopped, an update that asks).
  // The title, version and line (a tagline is the app's words) are isolated, each in its own direction: in Arabic
  // "Hunt!" read as "!Hunt".
  const shown = [isolate(app.title), isolate(app.version), shared && app.fingerprint, hint.lead && `${hint.lead} ·`, hint.text && isolate(hint.text)].filter(Boolean).join(" ");
  // Open goes when the app stops (an update check found it revoked or removed): its focus would drop to the page. The
  // ref's cleanup runs while the button is still there; the row's name, which now says why, takes the focus, never
  // taken from where the person went meanwhile.
  const details = useRef<HTMLButtonElement>(null);
  const openHadFocus = useRef(false);
  const openRef = useCallback((button: HTMLButtonElement) => () => { openHadFocus.current = document.activeElement === button; }, []);
  useLayoutEffect(() => {
    if (!openHadFocus.current) return;
    openHadFocus.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) details.current?.focus({ preventScroll: true });
  });
  // The row goes (another tab uninstalled the app): with the focus in it, the page hands the focus to the next row.
  const rowRef = useCallback((row: HTMLDivElement) => () => {
    const control = focusedIn(row, (active) => active.getAttribute("data-testid") === "installed-app-open" ? "open" : "details");
    if (control) onGone(rowOf("installed-app", app.ref), app.ref, control);
  }, [app.ref, onGone]);
  return (
    // Open goes under the name when both don't fit (a large text size on a phone), as in a built-in app's row.
    <div ref={rowRef} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-testid="installed-app" data-ref={app.ref}>
      <button ref={details} type="button" data-testid="installed-app-details" onClick={() => onDetails(app.ref)} className="flex items-center gap-3 min-w-0 flex-[1_1_12rem] touch:min-h-11 text-start cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        aria-label={t("apps.page.details", { title: shown })}>
        <AppIcon installed={app} />
        <span className="min-w-0">
          {/* A long title is cut alone: the version stays whole after it, unless it is too long for half the line (a
              pre-release with build data), cut at its end then, or it took the title's place. The row goes the page's
              way, from the icon; the title and version read in their own. */}
          <span className="flex items-baseline gap-1 text-sm text-text-primary">
            <span dir="auto" className="truncate min-w-0">{app.title}</span>{" "}
            <span dir="ltr" className="shrink-0 max-w-[50%] truncate text-text-muted text-xs">{app.version}</span>
          </span>
          {/* A space between the lines in the text, as in the name: the version's last digit and the line's first word apart. */}
          {" "}
          {shared && <><span className="block truncate leading-tight" data-testid="installed-app-publisher"><Fingerprint value={app.fingerprint} /></span>{" "}</>}
          <HintLine testId="installed-app-hint" className={color} lead={hint.lead} text={hint.text} />
        </span>
      </button>
      {app.run.status === "ok" && <Button ref={openRef} data-testid="installed-app-open" className="ms-auto" aria-label={t("apps.builtIn.openNamed", { title: shared ? `${isolate(app.title)} ${app.fingerprint}` : isolate(app.title) })} onClick={() => onOpen(app)}>{t("apps.page.open")}</Button>}
    </div>
  );
});

/**
 * An app that comes with Ghostly and was never opened here (WISP 1200 § Built-in apps): nothing of it is installed yet.
 * Open is the install screen with what it asks; Remove takes it off the list for good (it stays in the store).
 */
const BuiltInRow = memo(function BuiltInRow({ app, busy, onOpen, onRemove, onGone }: { app: BuiltInAppOffer; busy: boolean; onOpen: (app: BuiltInAppOffer) => void; onRemove: (app: BuiltInAppOffer) => void; onGone: RowGone }) {
  const { t } = useI18n();
  // Remove asks first, as a store's Remove does: it is the one removal that cannot be undone here (the copy the build
  // carries is not offered again). The question takes the place of the buttons, the focus goes to its Cancel, and
  // Cancel or Escape gives it back to Remove.
  const [asking, setAsking] = useState(false);
  const questionId = useId();
  const keep = useRef<HTMLButtonElement>(null), remove = useRef<HTMLButtonElement>(null), asked = useRef(false);
  useEffect(() => {
    if (!asking && !asked.current) return;
    asked.current = true;
    (asking ? keep : remove).current?.focus({ preventScroll: true });
  }, [asking]);
  // The row goes (another tab allowed or removed the app): with the focus in it, the page hands the focus to the next row.
  const rowRef = useCallback((row: HTMLDivElement) => () => {
    const control = focusedIn(row, (active) => active.getAttribute("data-testid") === "built-in-app-open" ? "open" : "remove");
    if (control) onGone(rowOf("built-in-app", app.ref), app.ref, control);
  }, [app.ref, onGone]);
  return (
    <div ref={rowRef} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-testid="built-in-app" data-ref={app.ref}>
      <div className="flex items-center gap-3 min-w-0 flex-[1_1_12rem]">
        <AppIcon />
        <span className="min-w-0">
          <span dir="auto" className="text-match-parent block text-sm text-text-primary truncate">{app.title}</span>
          <HintLine testId="built-in-app-hint" className="text-text-muted" lead={t("apps.builtIn.hint")} text={app.tagline} />
        </span>
      </div>
      {!asking && (
        // Open goes under Remove when both don't fit (a large text size on a phone): side by side, it ran past the screen.
        <div className="flex flex-wrap items-center justify-end gap-2 ms-auto">
          <Button ref={remove} data-testid="built-in-app-remove" disabled={busy} aria-label={t("apps.builtIn.removeNamed", { title: isolate(app.title) })} onClick={() => setAsking(true)}>{t("apps.builtIn.remove")}</Button>
          <Button variant="primary" data-testid="built-in-app-open" disabled={busy} aria-label={t("apps.builtIn.openNamed", { title: isolate(app.title) })} onClick={() => onOpen(app)}>{t("apps.page.open")}</Button>
        </div>
      )}
      {asking && (
        // Its line is its description: entered at Cancel, a screen reader read only the title, never that it is for good.
        <div role="group" aria-labelledby={questionId} aria-describedby={`${questionId}-body`} data-testid="built-in-app-remove-question" className="basis-full space-y-2"
          onKeyDown={(e) => { if (e.key === "Escape" && !busy) { e.stopPropagation(); setAsking(false); } }}>
          <p id={questionId} dir="auto" className="text-sm text-text-primary [overflow-wrap:anywhere]">{withName(t("apps.builtIn.removeTitle", { title: NAME }), app.title)}</p>
          <p id={`${questionId}-body`} className="text-xs text-text-secondary">{t("apps.builtIn.removeText")}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button ref={keep} disabled={busy} onClick={() => setAsking(false)}>{t("common.cancel")}</Button>
            <Button variant="danger" data-testid="built-in-app-remove-confirm" loading={busy} onClick={() => onRemove(app)}>{t("apps.builtIn.remove")}</Button>
          </div>
        </div>
      )}
    </div>
  );
});

const StudioRow = memo(function StudioRow({ onOpen }: { onOpen: () => void }) {
  const { t, language } = useI18n();
  const studioCopy = studioLauncherCopy(language);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-testid="studio-app-pls-escrow">
      <div className="flex items-center gap-3 min-w-0 flex-[1_1_12rem]">
        <AppIcon />
        <span className="min-w-0">
          <span className="flex flex-wrap items-baseline gap-1.5 text-sm text-text-primary">
            <span dir="auto" className="truncate min-w-0">{studioCopy.title}</span>
            <span dir="ltr" translate="no" className="shrink-0 rounded bg-test-money/15 px-1.5 py-0.5 text-[11px] font-medium text-test-money-ink">{studioCopy.badge}</span>
          </span>
          <span dir="auto" className="text-match-parent block text-xs text-text-muted [overflow-wrap:anywhere]">{studioCopy.tagline}</span>
        </span>
      </div>
      <Button variant="primary" data-testid="studio-app-pls-escrow-open" className="ms-auto" aria-label={t("apps.builtIn.openNamed", { title: isolate(studioCopy.title) })} onClick={onOpen}>{t("apps.page.open")}</Button>
    </div>
  );
});

/**
 * A line naming apps ("It lists apps you installed: Chess!, Notes (beta)."): each title keeps its own direction, the
 * language's "and" between them. Shared with the sentence, "Chess!" read "!Chess" in Arabic, and an Arabic title took
 * an English line's commas and period into its run.
 */
function withTitles(text: string, titles: readonly string[], t: Translate) {
  return text.split(NAME).flatMap((part, i) => [i > 0 && listParts(titles, t).map((piece, j) =>
    piece.item ? <bdi key={`title-${i}-${j}`}>{piece.text}</bdi> : <Fragment key={`and-${i}-${j}`}>{piece.text}</Fragment>), part]);
}

/** How many listings a store's block shows at a time: a page a phone draws in a frame or two. */
const LISTING_PAGE = 50;

/** A store that lists this many apps or fewer shows them without being asked, beside other stores too. */
const LISTING_FEW = 6;

/**
 * The listings a store's block shows: a version its own index revokes is left out, as the website's store page leaves
 * it out (the install screen would only refuse it), by the check that refuses it (`appRevocationFor`). Add's count of a
 * store's apps, before it is added, is by the same rule (`appsListed`).
 */
function listedOf(store: AppStoreSummary): AppListing[] {
  return appsListed(store.apps, store.revoked ?? []);
}

/**
 * One app a store lists: drawn again only when what it shows changed (its listing, the app installed under its ref, the
 * store's takedown of it), not for its store's Refresh or Remove, a Show more, or the page's card.
 */
const ListingRow = memo(function ListingRow({ listing, app, removed, storeName, focusable, onInstall }: {
  listing: AppListing;
  /** The app installed here under its ref, if any. */
  app: InstalledAppView | undefined;
  /** The store's takedown of this version, if any. */
  removed: AppStoreSummary["removed"][number] | undefined;
  /** The store's own name, for its takedown's line. */
  storeName: string;
  /** The first row a Show more added: it takes the focus when it has no Install. */
  focusable: boolean;
  onInstall: (listing: AppListing) => void;
}) {
  const { t } = useI18n();
  // Installed under its ref is not this version installed: a store may list a newer one than the one installed (from
  // another store, whose hold keeps it from this one, or a link). That one is offered here, the install screen saying
  // whose hold it ends; an older version or another bundle under the installed number is not (Install refuses both).
  const newer = app !== undefined && listing.sequence > app.sequence;
  const installedHere = app !== undefined && !newer;
  // Install goes when the store takes that version down or the app is installed in another tab: its focus would drop
  // to the page. The ref's cleanup runs while the button is still there; the row, which now says why, takes the focus,
  // never taken from where the person went meanwhile.
  const row = useRef<HTMLLIElement>(null);
  const installHadFocus = useRef(false);
  const installRef = useCallback((button: HTMLButtonElement) => () => { installHadFocus.current = document.activeElement === button; }, []);
  useLayoutEffect(() => {
    if (!installHadFocus.current) return;
    installHadFocus.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) row.current?.focus({ preventScroll: true });
  });
  return (
    <li ref={row} tabIndex={focusable || installedHere || removed ? -1 : undefined} data-testid="app-listing" data-ref={listing.ref}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
      {/* Install (or Installed) goes under the name when both don't fit, rather than leaving it a letter. */}
      <span className="flex items-center gap-3 min-w-0 flex-[1_1_12rem]">
        <AppIcon size={32} installed={app} />
        <span className="min-w-0 flex-1">
          <span dir="auto" className="text-match-parent block text-sm text-text-primary truncate">{listing.title}</span>
          {/* Why the store took it down is read whole: cut to one line, a phone showed only "Removed by <store>: It
              sent the b…", with nothing to open for the rest, and in Arabic the store's name was the part cut. The
              store's name and reason are isolated, each in its own direction, in a line in the page's (`removedLine`). */}
          {removed
            ? <span data-testid="app-listing-removed" className="block text-xs text-text-muted [overflow-wrap:anywhere]">{removedLine(storeName, removed.reason, t)}</span>
            : <span dir="auto" className="text-match-parent block text-xs text-text-muted truncate">{listing.tagline}</span>}
        </span>
      </span>
      {installedHere ? <span className="ms-auto text-xs text-text-muted">{t("apps.store.installed")}</span>
        : app ? !removed && <>
          {/* A version is one word of up to 64 characters: unbroken, it ran past the row's end on a phone. */}
          <span data-testid="app-listing-have" className="ms-auto min-w-0 text-xs text-text-muted [overflow-wrap:anywhere]">{t("apps.store.installedVersion", { version: isolate(app.version) })}</span>
          <Button ref={installRef} data-testid="app-listing-update" aria-label={t("apps.install.updateNamed", { title: isolate(listing.title) })} onClick={() => onInstall(listing)}>{t("apps.install.update")}</Button>
        </>
        : !removed && <Button ref={installRef} data-testid="app-listing-install" className="ms-auto" aria-label={t("apps.install.installNamed", { title: isolate(listing.title) })} onClick={() => onInstall(listing)}>{t("apps.install.install")}</Button>}
    </li>
  );
});

/**
 * A store's block. Memoized, with callbacks that name the store they are for: a store read again as it was is the
 * object held (`kept`), so the page's card, another store's change or the update check draws none of its rows again.
 */
const StoreBlock = memo(function StoreBlock({ store, alone, installed, onInstall, onChanged, onRemoved, onError, onProblem, onRead }: {
  store: AppStoreSummary;
  /** The only store of the page. */
  alone: boolean;
  installed: readonly InstalledAppView[];
  onInstall: (store: string, listing: AppListing) => void;
  /** The store changed: `before`, what `appsTold` said as the change began. */
  onChanged: (before?: number) => void;
  /** Removed: its block, and the Remove that had the focus, are about to go. `name`: removed here, said by it. */
  onRemoved: (store: string, name?: string) => void;
  onError: (e: unknown) => void;
  /** A Refresh read the store and that read failed: why, in the app's words. */
  onProblem: (text: string) => void;
  /** A Refresh read the store: what it lists now. */
  onRead: (text: string) => void;
}) {
  const { t } = useI18n();
  // Its apps show from the start when it is the only store or lists a few: nothing told a person on a phone that the
  // name opens them. Once the person closed or opened it, that stays; so does how it was first shown with its apps: a read
  // that found a seventh (the update check as the page opens, a Refresh) closed it by itself, the focus on an Install with it.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const listed = useMemo(() => listedOf(store), [store]);
  if (chosen === null && listed.length > 0) setChosen(alone || listed.length <= LISTING_FEW);
  const open = chosen ?? false;
  const [busy, setBusy] = useState(false);
  // Which button started the work in progress: that one shows it is going (Refresh, Remove).
  const [pending, setPending] = useState<"refresh" | "remove" | null>(null);
  // Remove asks first, as Uninstall does: the question takes the place of the buttons, the focus goes to its Cancel
  // (Enter again does not remove), and Cancel gives it back to Remove, never to the page.
  const [asking, setAsking] = useState(false);
  const questionId = useId();
  const keep = useRef<HTMLButtonElement>(null), remove = useRef<HTMLButtonElement>(null), asked = useRef(false);
  useEffect(() => {
    if (!asking && !asked.current) return;
    asked.current = true;
    (asking ? keep : remove).current?.focus({ preventScroll: true });
  }, [asking]);
  const focusBack = useFocusBack(busy);
  const work = async (call: () => Promise<unknown>, done?: () => void, which: "refresh" | "remove" | null = null) => {
    focusBack();
    setBusy(true); setPending(which);
    // A store removed meanwhile (another tab): said so, and the stores read again, so its block goes rather than staying
    // to say it at each Refresh. The button that had the focus goes with it, as after a Remove here: removed, too.
    const before = appsTold();
    try { await call(); done?.(); onChanged(before); } catch (e) {
      onError(e);
      if (appErrorCode(e) === "no-store") { onRemoved(store.key); onChanged(); }
    } finally { setBusy(false); setPending(null); }
  };
  // A store may list up to 4096 apps: one page of them at a time, and a search over them all.
  const [limit, setLimit] = useState(LISTING_PAGE);
  const [filter, setFilter] = useState("");
  // The search box shows only past one page: a store read again with fewer listings takes the search away with it.
  const searchable = listed.length > LISTING_PAGE;
  if (!searchable && filter) setFilter("");
  // Show more goes under the listings it adds, and away after the last ones: the focus goes to the first listing it
  // added (its Install, or the row when it has none), so Tab goes on from there and not from the top of the page.
  const [added, setAdded] = useState<number | null>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (added === null) return;
    const row = list.current?.querySelectorAll<HTMLElement>("[data-testid=app-listing]")[added];
    (row?.querySelector<HTMLElement>("button") ?? row)?.focus({ preventScroll: true });
  }, [added]);
  const have = useMemo(() => new Map(installed.map((a) => [a.ref, a])), [installed]);
  const install = useCallback((listing: AppListing) => onInstall(store.key, listing), [onInstall, store.key]);
  const removals = useMemo(() => new Map(store.removed.map((r) => [`${r.ref} ${r.digest}`, r])), [store.removed]);
  // What is searched is what the row shows: its title, and its tagline or, taken down, the line that says so in its
  // place (the row's own `removedLine`, read without the marks that isolate the store's name and reason).
  const matching = useMemo(() => {
    const words = filter.trim().toLocaleLowerCase();
    const line = (l: AppListing) => {
      const removed = removals.get(`${l.ref} ${l.digest}`);
      return removed ? removedLine(store.name ?? "", removed.reason, t).replace(/[\u2066-\u2069]/g, "") : l.tagline;
    };
    return words ? listed.filter((l) => `${l.title}\n${line(l)}`.toLocaleLowerCase().includes(words)) : listed;
  }, [listed, filter, removals, store.name, t]);
  // The installed apps it took down, listed or not: removed, its takedown ends with it (only the person's stores are
  // checked, WISP 1200 § Takedowns), so the question names them. Only those it alone stops: one its publisher revoked,
  // or another store took down too, stays stopped after it goes. Those it vouches for and did not take down: removed,
  // it no longer brings their updates or takedowns. It vouches for the version installed (it lists that digest), or for
  // the app whose updates are pinned to it, as the engine's `listedBy` says: a listing of another version only is neither.
  const takenDown = useMemo(() => installed.filter((a) => removals.has(`${a.ref} ${a.digest}`)
    && a.run.status === "removed" && a.run.by.every((r) => r.store === store.key)), [installed, removals, store.key]);
  const vouched = useMemo(() => installed.flatMap((a) => (
    !takenDown.includes(a) && a.listedBy.some((s) => s.key === store.key) ? a.title : []
  )), [installed, store.key, takenDown]);
  const read = store.fetchedAt !== undefined || store.apps.length > 0;
  // What its block shows as its name: its link until it is read.
  const storeName = store.name ?? store.url;
  const kind = store.kind === "indexed" ? t("apps.store.indexed") : store.kind === "curated" ? t("apps.store.curated") : null;
  const problem = appStoreProblemText(store, t);
  // A read never fails the call: one that failed again says so, else the same line under the store showed nothing new.
  // One that worked says what it read: its count changing and its red line going were seen, never heard. A list past
  // its date reads fine, and is not up to date: said as the line under the store says it. The card's text takes the
  // page's direction, so the store's name is isolated in its own (as `removedLine` does).
  const refresh = async () => {
    const [now] = await engine.call("appStoreRefresh", { key: store.key });
    // Its red line, whatever it says: a read that works keeps a store marked for two lists until a newer list comes.
    const failed = now ? appStoreProblemText(now, t) : null;
    if (failed) onProblem(failed);
    else if (now?.expired) onProblem(t("apps.store.stale", { date: date(now.expires ?? 0, t.language) }));
    else if (now) onRead(t("apps.store.readDone", { name: `\u2068${now.name ?? now.url}\u2069`, apps: t("apps.store.count", { count: listedOf(now).length }) }));
  };
  const toggle = () => {
    setChosen(!open);
    setLimit(LISTING_PAGE);
    setAdded(null);
    setFilter("");
  };
  return (
    <div data-testid="app-store" data-key={store.key}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <button type="button" aria-expanded={open} onClick={toggle} disabled={!read}
          className="flex-[1_1_12rem] min-w-0 touch:min-h-11 text-start cursor-pointer disabled:cursor-default rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          <span className="flex items-center gap-1.5">
            {/* Its link wraps whole: cut, a phone showed only its host, and the owner, repository and file that tell two
                stores apart were the part cut. */}
            <span dir="auto" className={`min-w-0 text-sm text-text-primary ${store.name ? "truncate" : "[overflow-wrap:anywhere]"}`}>{storeName}</span>
            {read && (
              <svg aria-hidden="true" data-testid="app-store-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                className={`shrink-0 text-text-muted transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`}><path d="m6 9 6 6 6-6" /></svg>
            )}
          </span>
          <span className="flex flex-wrap items-center gap-x-2 text-xs text-text-muted">
            {kind && <span>{kind}</span>}
            {read && <span>{t("apps.store.count", { count: listed.length })}</span>}
            <Fingerprint value={store.fingerprint} />
          </span>
          {!read && <span className="block text-xs text-text-muted">{t("apps.store.notRead")}</span>}
          {store.expired && store.fetchedAt !== undefined && <span data-testid="app-store-stale" className="block text-xs text-test-money-ink">{t("apps.store.stale", { date: date(store.expires ?? 0, t.language) })}</span>}
          {problem && <span data-testid="app-store-problem" className="block text-xs text-danger-ink">{problem}</span>}
        </button>
        {!asking && (
          <div className="flex flex-wrap items-center gap-2 ms-auto">
            {/* A store read again or removed can stop an installed app (a removal) or change who lists it: both lists again.
                Each named with its store: every page has two stores once one is added, and two bare Removes. */}
            <Button data-testid="app-store-refresh" disabled={busy} loading={pending === "refresh"} aria-label={t(read ? "apps.store.refreshNamed" : "apps.store.readNamed", { name: isolate(storeName) })}
              onClick={() => void work(refresh, undefined, "refresh")}>{read ? t("apps.store.refresh") : t("apps.store.read")}</Button>
            <Button ref={remove} variant="danger" data-testid="app-store-remove" disabled={busy} aria-label={t("apps.store.removeNamed", { name: isolate(storeName) })} onClick={() => setAsking(true)}>{t("apps.store.remove")}</Button>
          </div>
        )}
        {asking && (
          // The lines it shows are its description: entered at Cancel, a screen reader read only the title, never which
          // takedown ends or which apps lose their updates.
          <div role="group" aria-labelledby={questionId} data-testid="app-store-remove-question" className="basis-full space-y-2"
            aria-describedby={[takenDown.length > 0 && `${questionId}-taken-down`, (vouched.length > 0 || !takenDown.length) && `${questionId}-listed`].filter(Boolean).join(" ")}
            onKeyDown={(e) => { if (e.key === "Escape" && !busy) { e.stopPropagation(); setAsking(false); } }}>
            <p id={questionId} dir="auto" className="text-sm text-text-primary [overflow-wrap:anywhere]">{withName(t("apps.store.removeTitle", { name: NAME }), storeName)}</p>
            {takenDown.length > 0 && (
              <p id={`${questionId}-taken-down`} data-testid="app-store-remove-taken-down" className="text-xs text-danger-ink">
                {withTitles(t(takenDown.length === 1 ? "apps.store.removeTakenDownOne" : "apps.store.removeTakenDown", { titles: NAME }), takenDown.map((a) => a.title), t)}
              </p>
            )}
            {(vouched.length > 0 || !takenDown.length) && (
              <p id={`${questionId}-listed`} data-testid="app-store-remove-listed" className="text-xs text-text-secondary">
                {vouched.length ? withTitles(t(vouched.length === 1 ? "apps.store.removeAppsOne" : "apps.store.removeApps", { titles: NAME }), vouched, t) : t("apps.store.removeNone")}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button ref={keep} disabled={busy} onClick={() => setAsking(false)}>{t("common.cancel")}</Button>
              <Button variant="danger" data-testid="app-store-remove-confirm" disabled={busy} loading={pending === "remove"}
                onClick={() => void work(() => engine.call("appStoreRemove", { key: store.key }), () => onRemoved(store.key, storeName), "remove")}>{t("apps.store.remove")}</Button>
            </div>
          </div>
        )}
      </div>
      {open && searchable && (
        <div className="border-t border-border px-4 py-2">
          <input type="search" data-testid="app-store-filter" value={filter} dir={draftDirection(filter)} onChange={(e) => { setFilter(e.target.value); setLimit(LISTING_PAGE); setAdded(null); }}
            placeholder={t("apps.store.filter")} aria-label={t("apps.store.filter")}
            className="w-full touch:min-h-11 rounded-lg border border-field-border bg-search-bg px-2.5 py-1.5 text-sm text-text-primary placeholder-text-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent" />
          <SearchStatus testId="app-store-found" text={!filter.trim() ? "" : matching.length ? t("apps.store.count", { count: matching.length }) : t("apps.store.noMatch")} />
        </div>
      )}
      {open && (
        <ul ref={list} className="border-t border-border divide-y divide-border bg-surface-alt/40" data-testid="app-store-listing">
          {listed.length === 0 && <li className="px-4 py-3 text-xs text-text-muted">{t("apps.store.empty")}</li>}
          {listed.length > 0 && matching.length === 0 && <li className="px-4 py-3 text-xs text-text-muted">{t("apps.store.noMatch")}</li>}
          {matching.slice(0, limit).map((listing, i) => (
            <ListingRow key={listing.ref} listing={listing} app={have.get(listing.ref)} removed={removals.get(`${listing.ref} ${listing.digest}`)}
              storeName={store.name ?? ""} focusable={i === added} onInstall={install} />
          ))}
          {matching.length > limit && (
            <li>
              <button type="button" data-testid="app-store-more" onClick={() => { setAdded(limit); setLimit(limit + LISTING_PAGE); }}
                className="w-full touch:min-h-11 cursor-pointer px-4 py-2.5 text-xs font-medium text-accent hover:bg-surface-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
                {t("apps.store.showMore", { count: matching.length - limit })}
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
});

/** A list that could not be read (storage: a private window, a full disk): said so, with Try again, never "none yet". */
function ReadFailed({ error, testId, onRetry }: { error: unknown; testId: string; onRetry: () => Promise<unknown> }) {
  const { t } = useI18n();
  const view = appErrorView(error, t);
  const { busy, tries, again } = useTryAgain(onRetry);
  return (
    <Block testId={testId}>
      <Notice key={tries} tone="error" testId={`${testId}-line`} details={view.info}>{view.text}</Notice>
      <Button loading={busy} onClick={again}>{t("apps.page.tryAgain")}</Button>
    </Block>
  );
}

/** A store is the same store from one read to the next by its key. */
const storeKey = (store: AppStoreSummary) => store.key;
/**
 * What of a store is compared from one read to the next: all but the time of its last read, which the engine stamps
 * on every store it reads, one that reads as before too (each update check, each Refresh). Only whether it was ever
 * read is drawn (`read`, its stale line).
 */
const withoutReadTime = (store: AppStoreSummary) => ({ ...store, fetchedAt: store.fetchedAt !== undefined });
/** A store read without its lists, as the page holds them still (`listsHeld`): with the very lists held. */
function withListsOf(store: AppStoreSummary, held: AppStoreSummary): AppStoreSummary {
  const { listsHeld: _held, revoked: _revoked, ...read } = store;
  return { ...read, apps: held.apps, removed: held.removed, ...(held.revoked && { revoked: held.revoked }) };
}
/** No app installed yet (or not read yet): the same list each time, so no store's block is drawn again for it. */
const NO_APPS: readonly InstalledAppView[] = [];

export function Apps() {
  const state = useAppsState();
  const available = state === "on";
  const { t, language } = useI18n();
  const studioCopy = studioLauncherCopy(language);
  const [studioOpen, setStudioOpen] = useState(false);
  const installed = useInstalledApps(available);
  const builtIns = useBuiltInApps(available);
  const installedFailure = useInstalledAppsFailure(available);
  const [stores, setStores] = useState<readonly AppStoreSummary[] | null>(null);
  // Why the last read of the stores failed: the stores are still there, unread, not gone.
  const [storesFailure, setStoresFailure] = useState<unknown>(null);
  const [adding, setAdding] = useState(false);
  const [details, setDetails] = useState<string | null>(null);
  const [installing, setInstalling] = useState<{ store: string; listing: AppListing } | null>(null);
  // A built-in app opened for the first time: its install screen, then it opens.
  const [first, setFirst] = useState<BuiltInAppOffer | null>(null);
  // The control that opened an install screen can go while it is open: where the focus goes back to then.
  const installingBack = useMemo(() => installing ? installScreenBack(installing.listing.ref, installing.store) : undefined, [installing]);
  const firstBack = useMemo(() => first ? installScreenBack(first.ref) : undefined, [first]);
  const [removing, setRemoving] = useState(false);
  const [picking, setPicking] = useState<{ app: InstalledAppView; options?: OpenAppOptions } | null>(null);
  const notice = useToast();
  const { show } = notice;
  const fail = useCallback((e: unknown) => show(appErrorText(e, t)), [show, t]);
  const said = useCallback((text: string) => show(text, { tone: "success" }), [show]);
  // Installed from a listing or a pasted link: what had the focus is gone, so it goes to the app's row (its Open), not the page.
  // A built-in app opened for the first time asks which chat next: the focus stays in that question until it is closed.
  // The row's Open did not say it was installed: the page says so as the focus lands (`said`), not for a built-in that opens.
  const [justInstalled, setJustInstalled] = useState<{ ref: string; said?: string } | null>(null);
  useEffect(() => {
    if (!justInstalled || installing || first || picking) return;
    const row = document.querySelector(`[data-testid=installed-app][data-ref="${CSS.escape(justInstalled.ref)}"]`);
    const target = row?.querySelector<HTMLElement>("[data-testid=installed-app-open]") ?? row?.querySelector<HTMLElement>("button");
    if (!target) return;
    target.focus({ preventScroll: true });
    setJustInstalled(null);
    if (justInstalled.said) said(justInstalled.said);
  }, [justInstalled, installing, first, picking, installed, said]);
  // A store's or a link's newer version of an installed app (its Update): said as the app's own Update says it.
  const installedHere = useCallback((app: InstalledAppView, update: boolean) => setJustInstalled({ ref: app.ref, said: update
    ? t("apps.app.updated", { title: isolate(app.title), version: `⁦${app.version}⁩` })
    : t("apps.install.installed", { title: isolate(app.title) }) }), [t]);
  // An app uninstalled or a store removed: the control that had the focus went with its row, so the focus goes to Add
  // rather than being lost on the page. Only once the row is gone and its screen closed, and only if nothing has it.
  // A row gone from under the focus otherwise (another tab uninstalled, allowed or removed its app) is gone already (an
  // app allowed is in the other list now): the focus goes to the same control of the next row, else the one before.
  // Removed here, the page says which one went (`said`): Add, where the focus lands, is not about it. Gone elsewhere
  // (another tab), nothing is said here.
  const [gone, setGone] = useState<({ app: string; to?: HandOver } | { store: string }) & { said?: string } | null>(null);
  useEffect(() => {
    if (!gone || details) return;
    const to = "app" in gone ? gone.to : undefined;
    if (!to && ("app" in gone ? installed?.some((a) => a.ref === gone.app) || builtIns.some((a) => a.ref === gone.app) : stores?.some((s) => s.key === gone.store))) return;
    setGone(null);
    if (gone.said) said(gone.said);
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    ((to && handOverTarget(to)) || document.querySelector<HTMLElement>("[data-testid=apps-add]"))?.focus({ preventScroll: true });
  }, [gone, details, installed, builtIns, stores, said]);
  // The rows around a row that went are the ones last drawn: a row's cleanup runs before this draw's rows are all in
  // place (an app allowed elsewhere comes in its installed row before its built-in one goes).
  const drawnRows = useRef<readonly string[]>([]);
  useLayoutEffect(() => { drawnRows.current = [...(installed ?? []).map((a) => rowOf("installed-app", a.ref)), ...builtIns.map((a) => rowOf("built-in-app", a.ref))]; }, [installed, builtIns]);
  const rowGone = useCallback<RowGone>((row, ref, control) => {
    const rows = drawnRows.current, at = rows.indexOf(row);
    const to: HandOver = at < 0 ? { control, after: [], before: [] } : { control, after: rows.slice(at + 1), before: rows.slice(0, at).reverse() };
    setGone({ app: ref, to });
  }, []);
  // An app uninstalled elsewhere (another tab) while its screen is open here: the screen goes, so it is no longer chosen
  // (it would open by itself once the app is installed again), and the focus goes to Add as for an uninstall here.
  useEffect(() => {
    if (!details || !installed || installed.some((a) => a.ref === details)) return;
    setDetails(null);
    // Its own Uninstall reads the list again before it closes the screen: what it set to say stays.
    setGone((was) => was && "app" in was && was.app === details ? was : { app: details });
  }, [details, installed]);
  // So does its question of which chat: a chat picked would go there to open an app no longer installed. Not on a read
  // that failed: it keeps the list from before, without the app just installed (a built-in's Allow and open).
  useEffect(() => {
    if (!picking || !installed || installedFailure != null || installed.some((a) => a.ref === picking.app.ref)) return;
    setPicking(null);
    setGone({ app: picking.app.ref });
  }, [picking, installed, installedFailure]);
  // Try again worked: its block went with the button that had the focus, so the focus goes to the section's first
  // control (what was read), else to Add. A read that fails again keeps its block, and Try again keeps the focus.
  const [retried, setRetried] = useState<"installed" | "stores" | null>(null);
  useEffect(() => {
    if (!retried || (retried === "installed" ? installedFailure != null || installed === null : storesFailure != null || stores === null)) return;
    setRetried(null);
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const first = document.querySelector(`[data-testid=apps-${retried}]`)?.querySelector<HTMLElement>("button:not(:disabled)");
    (first ?? document.querySelector<HTMLElement>("[data-testid=apps-add]"))?.focus({ preventScroll: true });
  }, [retried, installedFailure, installed, storesFailure, stores]);
  // An update check or a store stopped an installed app: its row turning to Stopped, its Open going, were seen and never
  // heard. Said politely, once, with why, in a status there since the page opened. Not for the apps already stopped
  // when the page first read them, and not for the one whose screen is open (that screen says it).
  const wasStopped = useRef<ReadonlyMap<string, boolean> | null>(null);
  const [stopSaid, setStopSaid] = useState("");
  useEffect(() => {
    if (!installed) return;
    const before = wasStopped.current;
    const now = new Map(installed.map((a) => [a.ref, appStopped(a)]));
    wasStopped.current = now;
    if (!before) return;
    const stopped = installed.filter((a) => appStopped(a) && before.get(a.ref) === false && a.ref !== details);
    if (stopped.length) setStopSaid(stopped.map((a) => stoppedSaid(a.title, a.run, t)).join(" "));
    // One that may run again, or is gone (uninstalled), empties the line, so the same app stopping again for the same
    // reason is a change, and said.
    else if ([...before].some(([ref, was]) => was && now.get(ref) !== true)) setStopSaid("");
  }, [installed, details, t]);

  // A store that reads as before stays the object held, and the list held when all do: the update check and each
  // Refresh read every store again, and a store's block draws its listings again only when its own list changed.
  // Of two reads on their way at once, the one asked last is what shows.
  // Each read names the lists of every store held (`lists`), and a store whose lists are still those comes without them:
  // in Ghostly Browser every answer crosses a port as JSON, 4 stores of 4,096 listings 7.6 MB each read. The lists named
  // are taken as the read is asked: a store drawn anew meanwhile does not change what was named.
  const storesHeld = useRef(stores);
  useEffect(() => { storesHeld.current = stores; }, [stores]);
  const storeReads = useRef(0);
  const reloadStores = useCallback(() => {
    const mine = ++storeReads.current;
    const held = new Map((storesHeld.current ?? []).flatMap((s) => (s.lists !== undefined && !s.listsHeld ? [[s.lists, s] as const] : [])));
    return engine.call("appStoreList", held.size ? { held: [...held.keys()] } : undefined).then(
      (read) => {
        if (mine !== storeReads.current) return;
        const list = read.map((s) => { const was = s.listsHeld && s.lists !== undefined ? held.get(s.lists) : undefined; return was ? withListsOf(s, was) : s; });
        // A store removed elsewhere (another tab) whose block has the focus: it goes as after a Remove here, to Add.
        // Removed here, its Remove set what to say already: that stays.
        const focused = document.activeElement?.closest<HTMLElement>("[data-testid=app-store]")?.dataset.key;
        if (focused && !list.some((s) => s.key === focused)) setGone((was) => was && "store" in was && was.store === focused ? was : { store: focused });
        setStores((held) => kept(held, list, storeKey, withoutReadTime)); setStoresFailure(null);
      },
      (e: unknown) => { if (mine !== storeReads.current) return; setStores((s) => s ?? []); setStoresFailure(e); });
  }, []);
  // A store read again or removed can stop an installed app (a removal) or change who lists it, as one added: both lists
  // again. Not when the engine told every page of it meanwhile (`before`, `appsTold`): both are read for that already.
  const storeChanged = useCallback((before?: number) => {
    if (before === undefined || appsTold() === before) void Promise.all([reloadStores(), refreshInstalledApps()]);
  }, [reloadStores]);
  const storeRemoved = useCallback((key: string, name?: string) =>
    setGone({ store: key, ...(name !== undefined && { said: t("apps.store.removed", { name: isolate(name) }) }) }), [t]);
  // A store added here: said by its name once the dialog has given the focus back to Add (its close puts it there): said
  // as it closed, the focus landing on Add read over it. One marked held by a preview is not added.
  const [storeSays, setStoreSays] = useState<string | null>(null);
  useEffect(() => {
    if (adding || !storeSays) return;
    setStoreSays(null);
    said(storeSays);
  }, [adding, storeSays, said]);
  const storeAdded = useCallback((added?: { name: string; held?: unknown }, before?: number) => {
    storeChanged(before);
    if (added) setStoreSays(t(added.held ? "apps.store.updated" : "apps.store.added", { name: isolate(added.name) }));
  }, [storeChanged, t]);
  const installFrom = useCallback((key: string, listing: AppListing) => setInstalling({ store: key, listing }), []);
  // Every update check (the engine's scheduled one, another tab's) reads every store again, and another tab's store
  // Add, Refresh or Remove changes them: the engine tells every page (`apps-checked`), and the stores are read again,
  // as the installed apps are (`installed.ts`). Not after a tell that changed no store (an app installed, updated,
  // uninstalled, its files fetched or dropped): every store's listings would be read and cloned again for nothing.
  // Tells that come while a read they asked is on its way are read once after it, together, not once each.
  const toldRead = useRef<{ again: boolean } | null>(null);
  const storesTold = useCallback(() => {
    if (toldRead.current) { toldRead.current.again = true; return; }
    const reading = { again: false };
    toldRead.current = reading;
    void (async () => {
      try { do { reading.again = false; await reloadStores(); } while (reading.again); } finally { toldRead.current = null; }
    })();
  }, [reloadStores]);
  useEffect(() => (available ? engine.onAppsChecked((stores) => { if (stores) storesTold(); }) : undefined), [available, storesTold]);
  useEffect(() => {
    if (!available) return;
    void reloadStores();
    // The update check, as the page opens (WISP 1200 § Updates): nothing goes out while no app is installed. The engine
    // tells every page that it ran (`apps-checked`), and both lists are read again for that, not here a second time.
    // An engine that told nothing: the stores are read again after a check that checked an app (with none installed
    // it read no store).
    const before = appsTold();
    void engine.call("appCheckUpdates").then((results) => { if (results.length && appsTold() === before) void reloadStores(); }, () => {});
  }, [available, reloadStores]);

  // The rows' callbacks stay the same across the page's draws (a toast, a screen opening), so a row is drawn again only
  // for its own app.
  // An app that runs in a chat asks which one; a full-screen app opens here, alone.
  const open = useCallback((app: InstalledAppView, options?: OpenAppOptions) => {
    if (app.view === "full") void openApp(app.ref, null, options).catch(fail);
    else setPicking({ app, ...(options && { options }) });
  }, [fail]);
  const openStudio = useCallback(() => setStudioOpen(true), []);
  // Removed, never opened: nothing to export, and the store still has it. It is not offered again.
  const removeBuiltIn = useCallback(async (app: BuiltInAppOffer) => {
    setRemoving(true);
    try { await refreshInstalledAppsAfter(async () => { await engine.call("appUninstall", { ref: app.ref }); setGone({ app: app.ref, said: t("apps.builtIn.removed", { title: isolate(app.title) }) }); }); } catch (e) { fail(e); } finally { setRemoving(false); }
  }, [fail, t]);

  // Two apps with one title (a copy of a known app from another publisher) would draw two identical rows: each says whose
  // it is (its publisher's fingerprint, as the install screen shows it), as the chat's Apps list does.
  const sharedTitles = useMemo(() => {
    const titles = new Map<string, number>();
    for (const app of [...(installed ?? []), ...builtIns]) titles.set(sameNameForm(app.title), (titles.get(sameNameForm(app.title)) ?? 0) + 1);
    return new Set([...titles].filter(([, count]) => count > 1).map(([title]) => title));
  }, [installed, builtIns]);
  const shared = (app: InstalledAppView) => sharedTitles.has(sameNameForm(app.title));

  if (state === "checking") return null;
  if (!available) return <Navigate to="/" replace />;
  const shown = details ? installed?.find((a) => a.ref === details) : undefined;
  return (
    <Page title={t("apps.title")} width="md" testId="apps-page" overlay={<Toast toast={notice.toast} onDismiss={notice.dismiss} place="page" />}
      trailing={<PageAction label={t("apps.page.add")} title={t("apps.page.addHint")} testId="apps-add" onClick={() => setAdding(true)} />}>
      <p className="text-sm text-text-secondary">{t("apps.page.intro")}</p>
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="apps-stop-said">{stopSaid}</p>
      <Section title={t("apps.page.installed")} testId="apps-installed">
        {installedFailure != null && <ReadFailed error={installedFailure} testId="apps-installed-error" onRetry={() => { setRetried("installed"); return refreshInstalledApps(); }} />}
        {installed === null ? <Block><Notice>{t("apps.page.loading")}</Notice></Block>
          : installed.length === 0 && builtIns.length === 0 ? installedFailure == null && <Block testId="apps-none"><Notice>{t("apps.page.none")}</Notice></Block>
            : <>
              {installed.map((app) => <InstalledRow key={app.ref} app={app} shared={shared(app)} onDetails={setDetails} onOpen={open} onGone={rowGone} />)}
              {builtIns.map((app) => <BuiltInRow key={app.ref} app={app} busy={removing} onOpen={setFirst} onRemove={removeBuiltIn} onGone={rowGone} />)}
            </>}
      </Section>
      <Section title={studioCopy.section} testId="apps-studios">
        <StudioRow onOpen={openStudio} />
      </Section>
      <Section title={t("apps.page.stores")} testId="apps-stores">
        {storesFailure != null && <ReadFailed error={storesFailure} testId="apps-stores-error" onRetry={() => { setRetried("stores"); return reloadStores(); }} />}
        {stores === null ? <Block><Notice>{t("apps.page.loading")}</Notice></Block>
          : stores.length === 0 ? storesFailure == null && <Block testId="apps-no-stores"><Notice>{t("apps.page.noStores")}</Notice></Block>
            : stores.map((store) => <StoreBlock key={store.key} store={store} alone={stores.length === 1} installed={installed ?? NO_APPS} onError={fail} onProblem={show} onRead={said} onRemoved={storeRemoved}
              onChanged={storeChanged} onInstall={installFrom} />)}
      </Section>
      {/* A store added can remove, revoke or list an installed app, as one read again: both lists again (WISP 1200 § Takedowns). */}
      {adding && <AddAppDialog onClose={() => setAdding(false)} onStoreAdded={storeAdded} onInstalled={installedHere} />}
      {shown && <InstalledAppDialog app={shown} onClose={() => setDetails(null)} onOpen={open}
        onUninstalled={() => setGone({ app: shown.ref, said: t("apps.app.uninstalled", { title: isolate(shown.title) }) })} />}
      {picking && <AppChatPicker app={picking.app} options={picking.options} shared={shared(picking.app)} onClose={() => setPicking(null)} />}
      {first && (
        <AppInstallDialog source={{ builtIn: first.ref }} title={first.title} openAfter onClose={() => setFirst(null)} fallback={firstBack}
          onInstalled={(app) => { setJustInstalled({ ref: app.ref }); open(app); }} />
      )}
      {installing && (
        <AppInstallDialog source={{ store: installing.store, ref: installing.listing.ref }} title={installing.listing.title} onClose={() => setInstalling(null)}
          fallback={installingBack} onInstalled={installedHere} />
      )}
      {studioOpen && (
        <Suspense fallback={<StudioLoading onClose={() => setStudioOpen(false)} />}>
          <LazyPlsEscrowStudioHost onClose={() => setStudioOpen(false)} />
        </Suspense>
      )}
    </Page>
  );
}
