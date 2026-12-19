import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { appFingerprint } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import { DEFAULT_STORE_KEY } from "@ghostly/browser/engine/appDefaults";
import type { AppListedBy, AppPreview, AppRunStatus, AppSource, InstalledAppView } from "@ghostly/browser/engine/apps";
import { useBackdropDismiss, useDialogFocus } from "../../hooks/useDismiss";
import { useFocusBack } from "../../hooks/useFocusBack";
import { useI18n, type Translate, type TranslationKey } from "../../contexts/I18nContext";
import { Button } from "../wallet/ui";
import { InfoButton } from "../layout";
import { AppIcon, Fingerprint } from "./AppIcon";
import { AppDescription } from "./AppDescription";
import { NAME, SECOND_NAME, withName, withNames } from "./aroundName";
import { removedLine } from "./removedLine";
import { stopReason, stoppedSaid } from "./stoppedSaid";
import { appErrorCode, appErrorRetryable, appErrorText, appErrorView, appUpdateErrorView, type AppErrorView } from "../../lib/apps/errors";
import { appStopped, refreshInstalledAppsAfter } from "../../lib/apps/installed";
import { useTryAgain } from "../../lib/apps/tryAgain";
import { saveAppData } from "../../lib/apps/exportData";
import { webKitAppLeak } from "../../lib/apps/flag";
import { forgetLinkedFiles, forgetLinkedFilesOnGrant, type OpenAppOptions } from "../../lib/apps/open";
import { ownDirection } from "../../lib/ownDirection";

/*
 * The install screen (WISP 1200 § Permissions, § Apps sent in a chat, § Takedowns): what the checked bundle says,
 * before anything is stored. The publisher (its fingerprint, and "Unknown publisher" unless a curated store of the
 * person's lists it), the stores, who sent it, what it may do, and the line every install screen says about the
 * network. Nothing installs or runs before Install; a removed or revoked version cannot be installed; an update that
 * adds a permission shows only what is new. The same screen shows an installed app: its update, its state, Uninstall.
 */

/**
 * What each permission is called at install, and the longer story behind its ⓘ where there is one. By name, so a
 * permission this build does not know yet still shows (as its name) rather than being hidden.
 */
const PERMISSIONS: Record<string, { label: TranslationKey; info?: TranslationKey }> = {
  chat: { label: "apps.install.perm.chat" },
  files: { label: "apps.install.perm.files", info: "apps.install.perm.filesInfo" },
  internet: { label: "apps.install.perm.internet", info: "apps.install.perm.internetInfo" },
  name: { label: "apps.install.perm.name" },
};

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** A line, and the fingerprint of the store it names when that store is not the official one. */
interface StoreLine { key: string; line: ReactNode; fingerprint?: string }

/**
 * Where the app stands with the person's stores: "In <store>", "Found by <index>", "Not in any of your stores". A
 * store's name is its own words, and another store may take the official store's name or one the person has already:
 * only its key tells them apart, so every store but the official one (known by its key) is named with its fingerprint.
 */
function storeLines(listedBy: readonly AppListedBy[], t: Translate, builtIn?: BuiltIn): StoreLine[] {
  const named = (key: TranslationKey) => (s: AppListedBy): StoreLine =>
    ({ key: s.key, line: withName(t(key, { name: NAME }), s.name), ...(s.key !== DEFAULT_STORE_KEY && { fingerprint: appFingerprint(s.key) }) });
  const curated = listedBy.filter((s) => s.kind === "curated");
  if (curated.length) return curated.map(named("apps.install.inStore"));
  const found = listedBy.map(named("apps.install.foundBy"));
  const last = builtIn ? builtIn === "installed" && t("apps.builtIn.hint") : t("apps.install.notListed");
  return last ? [...found, { key: last, line: last }] : found;
}

/**
 * The version this client's own list pins (WISP 1200 § Built-in apps): the client vouches for it, so it carries no
 * stranger's warning. `carried`: the install screen, which says "Comes with Ghostly" on its privacy line already.
 */
type BuiltIn = "carried" | "installed";

/**
 * Why it cannot run, if it cannot: revoked by its publisher, removed by a store, its files gone. The publisher's reason
 * (one line of at most 200 characters, signed, read by appStatements) is its own text: isolated, so its direction or
 * marks cannot reorder the words around it. A revoked version says, on its own line, what is left to do on this screen
 * (`next`): no next step, and the person was left with Cancel or Keep it stopped and no idea whether it ever comes back.
 */
function runLine(run: AppRunStatus, t: Translate, next: TranslationKey): ReactNode {
  if (run.status === "revoked") return `${stopReason(run, t)}\n${t(next)}`;
  // A store's own words, one line each, as on the listing.
  if (run.status === "removed") return run.by.length > 0 && run.by.map((b) => <span key={b.store} className="block">{removedLine(b.name, b.reason, t, b.store)}</span>);
  if (run.status === "needs-files") return t("apps.app.needsFiles");
  return null;
}

/** Why a version the person already has cannot be installed again. */
const HAVE: Partial<Record<AppPreview["install"], TranslationKey>> = {
  rollback: "apps.install.rollback", equivocation: "apps.install.equivocation", same: "apps.install.same",
};

// A store's takedown reason (200 characters, which may hold no space: a link) and a store's or contact's name break
// anywhere: unbroken, a reason pushed the screen 933 px sideways on a phone, its start off the left side in Arabic.
function Line({ children, tone = "muted", testId, id }: { children: ReactNode; tone?: "muted" | "danger" | "warning"; testId?: string; id?: string }) {
  const color = { muted: "text-text-secondary", danger: "text-danger-ink", warning: "text-test-money-ink" }[tone];
  return <p id={id} data-testid={testId} className={`text-xs whitespace-pre-line [overflow-wrap:anywhere] ${color}`}>{children}</p>;
}

/** The publisher and the stores, as a person checks them. */
function Publisher({ fingerprint, unknown: unlisted, listedBy, sentBy, builtIn }: { fingerprint: string; unknown: boolean; listedBy: readonly AppListedBy[]; sentBy?: string; builtIn?: BuiltIn }) {
  const { t } = useI18n();
  const unknown = unlisted && !builtIn;
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="bg-surface rounded-xl px-4 py-3 space-y-1" data-testid="app-publisher">
      <div className="flex items-center gap-2">
        <span className={`text-sm ${unknown ? "text-test-money-ink" : "text-text-primary"}`} data-testid="app-publisher-name">
          {unknown ? t("apps.install.unknownPublisher") : t("apps.install.publisher")}
        </span>
        {unknown && <InfoButton open={open} onToggle={() => setOpen(!open)} controls={id} />}
        <span className="ms-auto"><Fingerprint value={fingerprint} /></span>
      </div>
      {unknown && open && <p id={id} className="text-xs text-text-secondary">{t("apps.install.unknownPublisherInfo")}</p>}
      {storeLines(listedBy, t, builtIn).map(({ key, line, fingerprint }) => (
        <Line key={key} testId="app-store-line">{line}{fingerprint && <> <Fingerprint value={fingerprint} /></>}</Line>
      ))}
      {sentBy && <Line testId="app-sent-by">{withName(t("apps.install.sentBy", { name: NAME }), sentBy)}</Line>}
    </div>
  );
}

/**
 * One short line, and the longer story behind an ⓘ beside it. The story may be a refusal as it came, naming a file of the
 * bundle ("assets/ChessBoard_….html", up to 128 characters with no space or dash): it breaks anywhere rather than push
 * the screen sideways on a phone.
 */
function InfoLine({ children, info, testId, className = "text-xs text-text-secondary", dir }: { children: ReactNode; info?: ReactNode; testId?: string; className?: string; dir?: "auto" }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div data-testid={testId}>
      <div className={`flex items-start gap-1.5 ${className}`}>
        {/* Breaks inside a long word, as its ⓘ text: "Downloads from raw.githubusercontent.com, …" at a doubled text size
            on a 320 px phone held the host whole, past the screen's end, and the screen scrolled sideways. */}
        <span dir={dir} className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
        {info && <InfoButton open={open} onToggle={() => setOpen(!open)} controls={id} testId={testId && `${testId}-info`} className="-my-0.5" />}
      </div>
      {info && open && <p id={id} data-testid={testId && `${testId}-text`} className="text-xs text-text-secondary leading-relaxed mt-1.5 ps-3 border-s-2 border-border [overflow-wrap:anywhere]">{info}</p>}
    </div>
  );
}

/**
 * An error's line, with its ⓘ when it has a longer story (a browser that keeps no app files). One shown as it came (the
 * engine's English) keeps its own direction: in Arabic Uninstall's "…indexedDB.open." had its stop at the line's start.
 */
function ErrorLine({ error, testId }: { error: AppErrorView; testId?: string }) {
  return <div role="alert"><InfoLine testId={testId} info={error.info} dir={ownDirection(error.text)} className="text-xs text-danger-ink whitespace-pre-line">{error.text}</InfoLine></div>;
}

/**
 * Install here ends the store's hold on the app's updates (a newer version by link or card, WISP 1200 § Updates and
 * rollback): said before Install, as removing the store says it. The store is named as on its store line, with its
 * fingerprint unless it is the official one; by its fingerprint alone while no index of it was read. From another store's
 * listing (`to`), Install pins the app to that store: its updates then wait for it, not for the publisher's links.
 */
function LeavesStore({ title, store }: { title: string; store: NonNullable<AppPreview["leavesStore"]> }) {
  const { t } = useI18n();
  const fingerprint = appFingerprint(store.key);
  const named = store.name ?? fingerprint;
  return (
    <Line tone="warning" testId="app-install-leaves-store">
      {withNames(t(store.to === undefined ? "apps.install.leavesStore" : "apps.install.leavesStoreTo", { title: NAME, name: SECOND_NAME }), [title, named])}
      {store.name !== undefined && store.key !== DEFAULT_STORE_KEY && <> <Fingerprint value={fingerprint} /></>}
    </Line>
  );
}

/** What the app may do: always its own data on this device (not on an update), then each permission it asks for. */
function Permissions({ asks, update }: { asks: readonly string[]; update: boolean }) {
  const { t } = useI18n();
  const lines: { key: string; label: string; info?: string }[] = [
    ...(update ? [] : [{ key: "storage", label: t("apps.install.perm.storage") }]),
    ...asks.map((p) => {
      const known = PERMISSIONS[p];
      return { key: p, label: known ? t(known.label) : p, ...(known?.info && { info: t(known.info) }) };
    }),
  ];
  return (
    <div className="space-y-1.5" data-testid="app-permissions">
      <p className="text-xs font-semibold text-accent uppercase tracking-wide">{update ? t("apps.install.newPermissions") : t("apps.install.permissions")}</p>
      <ul className="space-y-1">
        {lines.map((line) => (
          <li key={line.key} data-permission={line.key} className="flex items-start gap-2 text-sm text-text-primary">
            <span aria-hidden="true" className="mt-[7px] w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
            <InfoLine info={line.info} testId={`app-permission-${line.key}`} className="text-sm text-text-primary">{line.label}</InfoLine>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Who learns the person's address (WISP 1200 § Permissions): one line, the rest behind its ⓘ. On the install screen,
 * the host the bundle comes from; for an app without `internet`, that its publisher may still learn the address. On
 * the web in WebKit (Safari, every browser on iPhone and iPad), one more line on every screen, installed apps' too: any
 * app can reach other servers there.
 */
function Privacy({ from, internet, carried }: { from?: string; internet: boolean; carried?: boolean }) {
  const { t } = useI18n();
  const offline = internet ? "" : ` ${t("apps.install.ipInfoOffline")}`;
  // Read from this copy of Ghostly (WISP 1200 § Built-in apps): no host saw anything, whatever URL it is published at.
  if (carried) {
    return (
      <div className="space-y-2" data-testid="app-privacy">
        <InfoLine testId="app-carried-line" info={t("apps.builtIn.carriedInfo")}>{t("apps.builtIn.carried")}</InfoLine>
        {webKitAppLeak() && <InfoLine testId="app-webkit-line" info={t("apps.install.webkitInfo")}>{t("apps.install.webkit")}</InfoLine>}
      </div>
    );
  }
  // Lines far enough apart that each ⓘ's tap area (wider than the icon) stays off the other's: 20 px apart, pressing
  // the IP line's ⓘ opened Safari's line.
  return (
    <div className="space-y-2" data-testid="app-privacy">
      {from
        ? <InfoLine testId="app-ip-line" info={`${t("apps.install.ipInfo", { host: hostOf(from) })}${offline}`}>{t("apps.install.ipLine", { host: hostOf(from) })}</InfoLine>
        : !internet && <InfoLine testId="app-ip-line" info={t("apps.install.ipInfoOffline")}>{t("apps.install.ipLineInstalled")}</InfoLine>}
      {/* On an installed app's screen too: there, without it, "no internet access" said less than the app can reach. */}
      {webKitAppLeak() && <InfoLine testId="app-webkit-line" info={t("apps.install.webkitInfo")}>{t("apps.install.webkit")}</InfoLine>}
    </div>
  );
}

function Shell({ titleId, describedBy, onClose, children, testId, box, fallback }: { titleId: string; describedBy?: string; onClose: () => void; children: ReactNode; testId: string; box?: RefObject<HTMLDivElement | null>; fallback?: RefObject<HTMLElement | null> }) {
  const backdrop = useBackdropDismiss(onClose);
  const own = useRef<HTMLDivElement>(null);
  const ref = box ?? own;
  useDialogFocus(ref, onClose, undefined, fallback);
  // Over the whole window: opened from a card in the chat's timeline, whose scrolling box would hold a fixed layer.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4 animate-fade-in" {...backdrop}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={describedBy} data-testid={testId}
        className="focus:outline-none w-full sm:max-w-md bg-panel-header border border-border rounded-t-2xl sm:rounded-2xl shadow-2xl pt-5 pl-[max(1.25rem,env(safe-area-inset-left))] pr-[max(1.25rem,env(safe-area-inset-right))] sm:px-5 space-y-4 max-h-[90dvh] overflow-y-auto pb-[calc(1.25rem+env(safe-area-inset-bottom))]">
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** What "Version {{version}}" gets in place of the version (a private-use character), to put the version there in its own direction. */
const VERSION_SLOT = "";

/** A line with a version in it ("Version {{version}} is ready."): the version in its own direction, as in the header. */
function withVersion(text: string, version: string) {
  const [before = "", after = ""] = text.split(VERSION_SLOT);
  return <>{before}<bdi dir="ltr">{version}</bdi>{after}</>;
}

function Head({ titleId, title, version, tagline, icon, installed }: { titleId: string; title: string; version?: string; tagline?: string; icon?: Uint8Array | null; installed?: InstalledAppView }) {
  const { t } = useI18n();
  const [before = "", after = ""] = version ? t("apps.app.version", { version: VERSION_SLOT }).split(VERSION_SLOT) : [];
  return (
    <div className="flex items-center gap-3">
      <AppIcon size={48} icon={icon} installed={installed} />
      <div className="min-w-0">
        <h2 id={titleId} dir="auto" className="text-match-parent text-lg font-medium text-text-primary break-words">{title}</h2>
        {/* A link, a long word or a version (64 characters, no space) breaks anywhere: unbroken, it pushed the screen
            sideways on a phone, and cut it off in Arabic. The version keeps its own direction: in Arabic, broken
            after "1.0.0-", its "-" was drawn at the left ("-1.0.0"). */}
        {version && <p className="text-xs text-text-muted [overflow-wrap:anywhere]">{before}<bdi dir="ltr">{version}</bdi>{after}</p>}
        {tagline && <p dir="auto" className="text-match-parent text-sm text-text-secondary [overflow-wrap:anywhere]">{tagline}</p>}
      </div>
    </div>
  );
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * An app read again is what the screen showed: the same version, from a publisher shown the same, asking the same, and
 * ending the same store's hold (or none): a hold that ends only on the read again was never said before Install.
 */
function sameScreen(a: AppPreview, b: AppPreview): boolean {
  return a.digest === b.digest && a.install === b.install && a.run.status === b.run.status && a.unknownPublisher === b.unknownPublisher
    && sameSet(a.asks, b.asks) && sameSet(a.manifest.permissions, b.manifest.permissions)
    && a.leavesStore?.key === b.leavesStore?.key && a.leavesStore?.to === b.leavesStore?.to;
}

/** A version this screen cannot install (revoked, removed, older, an equivocation, already installed): its line says why. */
function cannotInstall(p: AppPreview): boolean {
  return p.run.status === "revoked" || p.run.status === "removed" || p.install === "rollback" || p.install === "equivocation" || p.install === "same";
}

/**
 * The install screen for an app to fetch (a pasted URL, a store's listing, a chat card): fetched and checked when it
 * opens, which is when the person pressed Install or chose it, and stored only on Install.
 */
export function AppInstallDialog({ source, fetched, title, sentBy, onClose, onInstalled, openAfter, fallback }: {
  source: AppSource;
  /** Already fetched and checked for this screen (a pasted URL read to see whether it is an app). */
  fetched?: AppPreview;
  /** What to call it while it is fetched (a card's or a listing's title). */
  title?: string;
  /** The contact who sent the card: "Sent by Ana". */
  sentBy?: string;
  onClose: () => void;
  /** `update`: it replaced a version installed before (the screen's Update), rather than installing the app. */
  onInstalled?: (app: InstalledAppView, update: boolean) => void;
  /** The button says "Install and open" (from a chat card, where installing opens it there). */
  openAfter?: boolean;
  /** Where the focus goes as the screen closes when the control that opened it is gone (a listing's Install, a row's Open). */
  fallback?: RefObject<HTMLElement | null>;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const [preview, setPreview] = useState<AppPreview | null>(fetched ?? null);
  const [error, setError] = useState<AppErrorView | null>(null);
  const [busy, setBusy] = useState(false);
  const focusBack = useFocusBack(busy);
  const key = JSON.stringify(source);
  const have = !!fetched;
  // Fetched once per source: a new language while it loads must not fetch it again.
  const tr = useRef(t);
  tr.current = t;
  // The first read failed for a reason trying again may change (the host's own trouble, offline): Try again reads it.
  // Only the newest read is shown: one for a source left meanwhile, or the screen gone, is dropped.
  const [retryable, setRetryable] = useState(false);
  const reading = useRef(0);
  const firstRead = useCallback((from: AppSource) => {
    const mine = ++reading.current;
    return engine.call("appPreview", from).then((p) => {
      if (reading.current !== mine) return;
      setPreview(p); setError(null); setRetryable(false);
    }, (e: unknown) => {
      if (reading.current !== mine) return;
      setError(appErrorView(e, tr.current)); setRetryable(appErrorRetryable(e));
    });
  }, []);
  useEffect(() => {
    if (have) return;
    const reads = reading;
    setPreview(null); setError(null); setRetryable(false);
    void firstRead(JSON.parse(key) as AppSource);
    return () => { reads.current++; };
  }, [key, have, firstRead]);

  // The app asks for more than this screen lists, and reading it again failed (offline, the host down): what the screen
  // shows is not what Install would be asked to grant, so Install waits until Try again reads it.
  const [stale, setStale] = useState(false);
  // Why it waits for Try again (what the read again was for): the screen says that, not that it is ready.
  const [staleFor, setStaleFor] = useState<"asks" | "store" | "expired">("asks");
  const [rechecking, setRechecking] = useState(false);
  // The read again refused for good: its words, which the screen's status says in place of "look at it again".
  const [refused, setRefused] = useState<string | null>(null);
  const retryButton = useRef<HTMLButtonElement>(null), confirmButton = useRef<HTMLButtonElement>(null);
  // Busy while it reads, its line read out again when it fails again (lib/apps/tryAgain.ts). Once it reads (or fails in
  // a way trying again cannot change), the button goes with its line, and the focus it had goes to Install, or to the
  // screen when nothing here installs: not to the page.
  const readAgain = useTryAgain(() => firstRead(source));
  // The screen Try again was pressed on, to hold the focus when nothing on it installs.
  const screenOf = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (readAgain.tries === 0) return;
    const active = document.activeElement;
    if (!active || active === document.body) (confirmButton.current ?? screenOf.current)?.focus({ preventScroll: true });
  }, [readAgain.tries]);
  // Why the screen is read again: what it asks changed, the store's hold it ends changed (`store`), or the engine no
  // longer holds what it fetched (`expired`).
  const rereadFor = useRef<"asks" | "store" | "expired">("asks");
  const recheck = async (): Promise<AppPreview | null> => {
    try {
      const again = await engine.call("appPreview", source);
      const was = preview;
      setPreview(again); setStale(false);
      // Read again as one that cannot be installed (revoked meanwhile, installed in another tab): its own line says so, and
      // "look at it again before you install it" next to it pointed at an Install that is gone.
      if (cannotInstall(again)) setError(null);
      else if (rereadFor.current === "asks") setError({ text: t(again.install === "update" ? "apps.errors.permissionsChanged" : "apps.install.asksChanged") });
      else if (rereadFor.current === "store") setError({ text: t("apps.errors.storeChanged") });
      // Read again as it was: nothing new to look at, Install takes it. Another version, or other words: look at it first.
      else if (was && sameScreen(was, again)) { setError(null); return again; }
      else setError({ text: t("apps.errors.expired") });
      return null;
    } catch (read) {
      // The read's own failure, said as it is: "look at them again" over the old list had nothing new to look at.
      const view = appErrorView(read, t);
      setError(view);
      // Refused in a way trying again cannot change (the store no longer lists it, another app at the link, an older
      // version): Try again was refused the same way at every press. Its line stays, nothing here installs, and the
      // focus Install or Try again had goes to the screen.
      if (!appErrorRetryable(read)) {
        screenOf.current = (retryButton.current ?? confirmButton.current)?.closest<HTMLElement>("[role=dialog]") ?? null;
        setRefused(view.text);
        return null;
      }
      setStale(true); setStaleFor(rereadFor.current);
      return null;
    }
  };
  const grant = async (shown: AppPreview) => {
    const app = await engine.call("appInstall", { stage: shown.stage, digest: shown.digest, grant: [...shown.manifest.permissions], asks: [...shown.asks] });
    // Only what this press granted: one another tab installed first (and picked a folder for since) keeps its links.
    await forgetLinkedFilesOnGrant(app.ref, app.granted ?? shown.asks);
    return app;
  };
  const install = async () => {
    if (!preview || stale) return;
    focusBack();
    setBusy(true); setError(null);
    try {
      // The engine tells every page of an install (another tab's shows it installed), this one too: that read is the one
      // awaited, not a second whole list.
      const app = await refreshInstalledAppsAfter(async (): Promise<InstalledAppView | null> => {
        try { return await grant(preview); } catch (e) {
          // What this screen fetched is held 10 minutes, and 4 screens' worth (a phone left here, other screens since): read
          // again, the same version asking the same installs as pressed. Else it showed "check it again" with no way to.
          if (appErrorCode(e) !== "expired") throw e;
          rereadFor.current = "expired";
          const again = await recheck();
          return again && grant(again);
        }
      });
      if (!app) return;
      // A read again installs only as the screen showed it (`sameScreen`): an update still.
      onInstalled?.(app, preview.install === "update");
      onClose();
    } catch (e) {
      // It asks for more than this screen listed (the app uninstalled since it opened, a version that dropped a permission
      // installed by the check): the screen shows what it asks now, and Install grants only that.
      // Or it would end a store's hold on the app's updates this screen did not name (pinned since, in another tab): the
      // screen says it now, and the next press takes it as said.
      const code = appErrorCode(e);
      if (code === "permissions-changed" || code === "store-changed") { rereadFor.current = code === "store-changed" ? "store" : "asks"; await recheck(); }
      // Taken down since the screen read it (a store removed it, its publisher revoked it): read again, its line names
      // the store and why, and Install goes. Read again as another version (revoked, and a newer one pushed at the link):
      // the screen shows that one, says the version read was taken down and to look at this one first (the header names
      // it, isolated), and the next press installs it. Read again as before, or not read, the refusal stays said.
      else if (code === "removed" || code === "revoked") {
        const again = await engine.call("appPreview", source).catch(() => null);
        if (again && cannotInstall(again)) { setPreview(again); setError(null); }
        else if (again && !sameScreen(preview, again)) { setPreview(again); setError({ text: t("apps.errors.takenDownNext") }); }
        else setError(appErrorView(e, t));
      }
      else setError(appErrorView(e, t));
    } finally { setBusy(false); }
  };
  const retry = async () => {
    setRechecking(true); setError(null);
    try { await recheck(); } finally { setRechecking(false); }
  };
  // Install turned off with the focus on it hands the focus to Try again; Try again gone (read) hands it back to Install.
  const wasStale = useRef(false);
  useEffect(() => {
    const was = wasStale.current;
    wasStale.current = stale;
    if (was === stale) return;
    const active = document.activeElement;
    if (!active || active === document.body || active === confirmButton.current) (stale ? retryButton : confirmButton).current?.focus({ preventScroll: true });
  }, [stale]);
  // Refused for good, Install and Try again go, and the focus they had with them: the screen takes it.
  useEffect(() => {
    const active = document.activeElement;
    if (refused && (!active || active === document.body)) screenOf.current?.focus({ preventScroll: true });
  }, [refused]);
  // While Install runs, the screen stays: closed, the install went on all the same, and opened the app after a Cancel.
  const close = () => { if (!busy) onClose(); };

  const shownTitle = preview?.manifest.title ?? title ?? t("apps.title");
  const blocked = preview && cannotInstall(preview);
  // Read again as one that cannot be installed, Install goes, and the focus it had with it: the screen takes it.
  const box = useRef<HTMLDivElement>(null), wasBlocked = useRef(!!blocked);
  useEffect(() => {
    const was = wasBlocked.current;
    wasBlocked.current = !!blocked;
    const active = document.activeElement;
    if (!was && blocked && (!active || active === document.body)) box.current?.focus({ preventScroll: true });
  }, [blocked]);
  // A version the person has (a newer one, this one, another copy of it) says so after a revocation too: "Look for a
  // newer version from its publisher" was said to someone who has it.
  const kept = preview && HAVE[preview.install];
  const why = preview && (runLine(preview.run, t, kept || "apps.install.revokedNext") ?? (kept ? t(kept) : null));
  // What the check found, said to a screen reader: the focus is on the screen, named by its title only, and the result
  // came in plain lines, so nothing said whether it can be installed. Said from the start (it also describes the
  // screen), so the change is read out; a failed read says itself (its alert). Install off until Try again reads it
  // (`stale`) is not ready: it says to look at it again, as a read that worked would (`recheck`), once, and stays said
  // while Try again reads or fails again.
  const saidId = useId();
  const said = !preview ? !error && t("apps.install.fetching") : blocked ? why : refused ? refused
    : stale ? t(staleFor === "expired" ? "apps.errors.expired" : staleFor === "store" ? "apps.errors.storeChanged" : preview.install === "update" ? "apps.errors.permissionsChanged" : "apps.install.asksChanged")
      : t(preview.install === "update" ? "apps.install.readyUpdate" : "apps.install.ready");
  return (
    <Shell titleId={titleId} describedBy={saidId} onClose={close} testId="app-install" box={box} fallback={fallback}>
      <p id={saidId} role="status" className="sr-only" data-testid="app-install-said">{said}</p>
      <Head titleId={titleId} title={shownTitle} version={preview?.manifest.version} tagline={preview?.manifest.tagline} icon={preview?.icon} />
      {!preview && !error && <p className="text-sm text-text-muted" data-testid="app-install-checking">{t("apps.install.fetching")}</p>}
      {preview && (
        <>
          <Publisher fingerprint={preview.fingerprint} unknown={preview.unknownPublisher} listedBy={preview.listedBy} sentBy={sentBy} builtIn={preview.carried && "carried"} />
          {!blocked && (preview.install === "new" || preview.asks.length > 0) && <Permissions asks={preview.asks} update={preview.install === "update"} />}
          {why && <Line tone="danger" testId="app-install-blocked">{why}</Line>}
          {!blocked && preview.leavesStore && <LeavesStore title={shownTitle} store={preview.leavesStore} />}
          <Privacy from={preview.from} internet={(preview.manifest.permissions as readonly string[]).includes("internet")} carried={preview.carried} />
          {preview.manifest.description && <AppDescription text={preview.manifest.description} from="publisher" testId="app-description" />}
        </>
      )}
      {error && <ErrorLine key={readAgain.tries} error={error} testId="app-install-error" />}
      {/* Too wide for one line (a phone at a large text size), the buttons wrap: unwrapped, "Install and open" pushed
          Cancel off the screen's start, where nothing scrolls to it. */}
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
        {!preview && error && retryable && (
          <Button data-testid="app-install-read-again" loading={readAgain.busy} onClick={(e) => { screenOf.current = e.currentTarget.closest<HTMLElement>("[role=dialog]"); readAgain.again(); }}>{t("apps.page.tryAgain")}</Button>
        )}
        {preview && !blocked && !refused && stale && (
          <Button ref={retryButton} data-testid="app-install-retry" loading={rechecking} onClick={() => void retry()}>{t("apps.page.tryAgain")}</Button>
        )}
        {preview && !blocked && !refused && (
          <Button ref={confirmButton} variant="primary" data-testid="app-install-confirm" loading={busy} disabled={stale} onClick={() => void install()}>
            {preview.install === "update" ? t("apps.install.update")
              // A built-in app is already here: the button allows what it asks, it downloads nothing.
              : preview.carried ? t(openAfter ? "apps.builtIn.allowOpen" : "apps.builtIn.allow")
                : openAfter ? t("apps.install.installOpen") : t("apps.install.install")}
          </Button>
        )}
      </div>
    </Shell>
  );
}

/**
 * An installed app's screen, from the Apps page: what it is, what it was granted, its state (a waiting update that asks
 * for more, a version a store removed or its publisher revoked, files to fetch again), Open and Uninstall. A version a
 * store removed stays stopped unless the person presses "Run anyway" here (WISP 1200 § Takedowns); a revoked one has no
 * such button.
 */
export function InstalledAppDialog({ app, onClose, onOpen, onUninstalled }: {
  app: InstalledAppView;
  onClose: () => void;
  onOpen: (app: InstalledAppView, options?: OpenAppOptions) => void;
  /** Uninstalled: the row this screen opened from goes, and the focus it would go back to with it. */
  onUninstalled?: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const [error, setError] = useState<AppErrorView | null>(null);
  const [busy, setBusy] = useState(false);
  // Which button started the work in progress: that one shows it is going.
  const [pending, setPending] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  // An app that kept no data has nothing to save: said, or it read as a download that was blocked, under "Export the
  // data first to keep it.", and the person uninstalled not knowing.
  const [keptNone, setKeptNone] = useState(false);
  // The question takes the place of the button that asked it, and the focus went with that button: it goes to the
  // question's Cancel (Enter again does not uninstall), and Cancel gives it back to Uninstall, never to the page.
  const keep = useRef<HTMLButtonElement>(null), uninstall = useRef<HTMLButtonElement>(null), asked = useRef(false);
  useEffect(() => {
    if (!removing && !asked.current) return;
    asked.current = true;
    (removing ? keep : uninstall).current?.focus({ preventScroll: true });
  }, [removing]);
  // The waiting update's section goes once the update lands, and the focus its Update had with it: the screen takes it,
  // so the next Tab starts in the screen, not on the page.
  // The focus landing there reads only its title, and the new version came only in the header: Update says it, in the
  // screen (it is modal: a line on the page under it may not be read), from there since it opened.
  // Said once the section is gone and the screen has the focus: said before, the focus moving read the title over it.
  const [updated, setUpdated] = useState(""), says = useRef("");
  const box = useRef<HTMLDivElement>(null), waits = !!app.pending, waited = useRef(waits);
  useEffect(() => {
    const was = waited.current;
    waited.current = waits;
    const active = document.activeElement;
    if (was && !waits && (!active || active === document.body)) box.current?.focus({ preventScroll: true });
    if (was && !waits && says.current) { setUpdated(says.current); says.current = ""; }
  }, [waits]);
  // Fetch files goes once the files are back, and the focus it had with it: Open takes its place and the focus, or the
  // screen when the app still cannot run. The files come back while Fetch files is still busy, and Open stays disabled
  // (it takes no focus) until it ends: the focus is owed until then.
  const open = useRef<HTMLButtonElement>(null), lacks = app.run.status === "needs-files", lacked = useRef(lacks), owed = useRef(false);
  useEffect(() => {
    const was = lacked.current;
    lacked.current = lacks;
    if (was && !lacks) owed.current = true;
  }, [lacks]);
  useEffect(() => {
    if (!owed.current || busy) return;
    owed.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) (open.current ?? box.current)?.focus({ preventScroll: true });
  }, [lacks, busy]);
  // A check while the screen is open stops the app (revoked, removed by a store) or lets it run again: Open, or Run anyway
  // and Keep stopped, go with the focus one of them had. The screen takes it, as when the update's section goes. Files
  // fetched again hand it on above, once Fetch files ends.
  // Stopped meanwhile, it is also said, politely, with why: the focus landing on the screen read only its title (the
  // screen is described by its run line too). Only on that change, once: a screen opened on an app already stopped
  // says why as its description, as the focus lands there.
  const status = app.run.status, ran = useRef(status);
  const [toldStop, setToldStop] = useState(false);
  // An error is of the app as it was: once its run status changes (its files came back from another tab or a chat
  // card's Open, a check stopped it), the screen says what the app is now. A Fetch files that found no copy stayed
  // beside the Open that took its place.
  // The same once a check finds an update waiting where none did: an Update refused because its files were gone or its
  // store no longer listed it drops the waiting update, and its line stayed beside the Update offered again. Not when one
  // waiting update takes another's place: Update refused for that says why, beside the one waiting now.
  const [errorOf, setErrorOf] = useState({ status, waits });
  if (errorOf.status !== status || errorOf.waits !== waits) {
    setErrorOf({ status, waits });
    if (errorOf.status !== status || waits) setError(null);
  }
  useEffect(() => {
    const was = ran.current;
    ran.current = status;
    if (was === status) return;
    setToldStop(status === "revoked" || status === "removed");
    if (was === "needs-files") return;
    const active = document.activeElement;
    if (!active || active === document.body) box.current?.focus({ preventScroll: true });
  }, [status]);
  const focusBack = useFocusBack(busy);
  const act = async (work: () => Promise<unknown>, close = false, which: string | null = null, view = appErrorView) => {
    focusBack();
    setBusy(true); setPending(which); setError(null);
    try { await refreshInstalledAppsAfter(work, true); if (close) onClose(); } catch (e) { setError(view(e, t)); } finally { setBusy(false); setPending(null); }
  };
  // No link it came from answered with its files (offline, the host down, each holding another version): the engine
  // says so only by its run status, which was still `needs-files`. Said on the screen, or it looked as before.
  const fetchFiles = async () => {
    const run = await engine.call("appFetchFiles", { ref: app.ref });
    if (run.status === "needs-files") throw new Error(navigator.onLine === false ? "offline: You are offline" : "files-not-found: No link holds this version's files");
  };
  // While Uninstall (or an Update) runs, the screen stays, as the install screen's: a Cancel then showed the app as
  // still here, and it was deleted a moment later. Escape on the question is its Cancel, as on the other Remove questions.
  const close = () => { if (!busy) onClose(); };
  // Each screen says only its own error: a Fetch files that failed was read out again on the question, as Uninstall's.
  const keepIt = () => { if (!busy) { setError(null); setKeptNone(false); setRemoving(false); } };
  const exportData = async () => { setKeptNone(false); setKeptNone(!await saveAppData(app.ref, await engine.call("appDataExportText", { ref: app.ref }))); };
  const why = runLine(app.run, t, "apps.app.revokedNext");
  const runId = useId();
  const canRun = app.run.status === "ok";
  // On the Uninstall question too: the app stopping while it was open was said nowhere (the Apps page leaves it to this
  // screen). Not for the render in which it may run again, before the effect above clears it: that said "stopped".
  const stopLine = <p role="status" aria-live="polite" className="sr-only" data-testid="app-stop-said">{toldStop && appStopped(app) ? stoppedSaid(app.title, app.run, t) : ""}</p>;
  if (removing) {
    return (
      // Its line is its description: entered at Cancel, a screen reader read only the title, never that the data goes.
      <Shell titleId={titleId} describedBy={`${titleId}-body`} onClose={keepIt} testId="app-uninstall">
        {stopLine}
        <h2 id={titleId} className="text-lg font-medium text-text-primary [overflow-wrap:anywhere]">{withName(t("apps.app.uninstallTitle", { title: NAME }), app.title)}</h2>
        <p id={`${titleId}-body`} className="text-sm text-text-secondary">{t("apps.app.uninstallText")}</p>
        {/* There from the start, so the line is read out when it comes; out of the layout while it says nothing. */}
        <p role="status" data-testid="app-export-none" className={keptNone ? "text-xs text-text-secondary [overflow-wrap:anywhere]" : "sr-only"}>
          {keptNone && withName(t("apps.app.exportNone", { title: NAME }), app.title)}
        </p>
        {error && <ErrorLine error={error} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button ref={keep} disabled={busy} onClick={keepIt}>{t("common.cancel")}</Button>
          <Button data-testid="app-export" disabled={busy} loading={pending === "export"} onClick={() => void act(exportData, false, "export")}>{t("apps.app.export")}</Button>
          <Button variant="danger" data-testid="app-uninstall-confirm" disabled={busy} loading={pending === "uninstall"} onClick={() => void act(async () => { await engine.call("appUninstall", { ref: app.ref }); await forgetLinkedFiles(app.ref); onUninstalled?.(); }, true, "uninstall")}>{t("apps.app.uninstall")}</Button>
        </div>
      </Shell>
    );
  }
  return (
    <Shell titleId={titleId} describedBy={why ? runId : undefined} onClose={close} testId="app-details" box={box}>
      {stopLine}
      <p role="status" aria-live="polite" className="sr-only" data-testid="app-update-said">{updated}</p>
      <Head titleId={titleId} title={app.title} version={app.version} tagline={app.tagline} installed={app} />
      <Publisher fingerprint={app.fingerprint} unknown={app.unknownPublisher} listedBy={app.listedBy} builtIn={app.builtIn && "installed"} />
      {why && <Line id={runId} tone={app.run.status === "needs-files" ? "warning" : "danger"} testId="app-run-line">{why}</Line>}
      {/* The version's internal `sequence` is never shown: the person knows it by the version in the header. */}
      {app.equivocation && <Line tone="warning" testId="app-equivocation">{t("apps.install.equivocation")}</Line>}
      {/* What it may do now stays while an update waits: that update's "also asks to" adds to this list. */}
      <Permissions asks={app.permissions} update={false} />
      {app.pending && (
        <div className="bg-surface rounded-xl px-4 py-3 space-y-3" data-testid="app-update">
          {/* The version breaks anywhere, as in the header: unbroken, a long one ran off a phone's screen. */}
          <p className="text-sm text-text-primary [overflow-wrap:anywhere]">{withVersion(t("apps.app.updateWaits", { version: VERSION_SLOT }), app.pending.version)}</p>
          {/* An update that no longer adds a permission to the version installed meanwhile has nothing to list. */}
          {app.pending.added.length > 0 && <Permissions asks={app.pending.added} update />}
          {/* Update grants only the update listed here: another one found since is refused, and the list read again shows it. */}
          <div className="flex justify-end">
            <Button variant="primary" data-testid="app-update-accept" disabled={busy} loading={pending === "update"} onClick={() => void act(async () => {
              const added = [...app.pending!.added], version = app.pending!.version;
              const now = await engine.call("appUpdateAccept", { ref: app.ref, sequence: app.pending!.sequence, added });
              await forgetLinkedFilesOnGrant(app.ref, now.granted ?? added);
              const line = t("apps.app.updated", { title: `\u2068${app.title}\u2069`, version: `\u2066${version}\u2069` });
              // The list read again while it ran (another tab, a check): the section went already, and the focus with it.
              if (waited.current) says.current = line; else setUpdated(line);
            }, false, "update", appUpdateErrorView)}>{t("apps.install.update")}</Button>
          </div>
        </div>
      )}
      <Privacy internet={(app.permissions as readonly string[]).includes("internet")} />
      {app.description && <AppDescription text={app.description} from="publisher" testId="app-description" />}
      {error && <ErrorLine error={error} testId="app-details-error" />}
      <div className="flex flex-wrap justify-end gap-2">
        {/* While an Update (or Fetch files) runs, nothing here leaves the screen, as Escape doesn't: opening the app mid-update
            ran it while its files were replaced, and the update's error then had no screen to show on. */}
        <Button ref={uninstall} variant="danger" data-testid="app-uninstall-open" disabled={busy} onClick={() => { setError(null); setUpdated(""); setRemoving(true); }}>{t("apps.app.uninstall")}</Button>
        {app.run.status === "needs-files" && <Button data-testid="app-fetch-files" disabled={busy} loading={pending === "files"} onClick={() => void act(fetchFiles, false, "files")}>{t("apps.app.fetchFiles")}</Button>}
        {app.run.status === "removed" && <Button data-testid="app-run-anyway" disabled={busy} onClick={() => { onOpen(app, { runAnyway: true }); onClose(); }}>{t("apps.app.runAnyway")}</Button>}
        {!canRun && app.run.status !== "needs-files" && <Button data-testid="app-keep-stopped" disabled={busy} onClick={onClose}>{t("apps.app.keepStopped")}</Button>}
        {canRun && <Button ref={open} variant="primary" data-testid="app-open" disabled={busy} onClick={() => { onOpen(app); onClose(); }}>{t("apps.page.open")}</Button>}
      </div>
    </Shell>
  );
}
