import { Suspense, lazy, useEffect, useId, useRef, useState } from "react";
import type { BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { useBackdropDismiss, useDialogFocus } from "../../hooks/useDismiss";
import { useI18n } from "../../contexts/I18nContext";
import { fillNames } from "../../lib/fillNodes";
import { useAppNavigation } from "../../hooks/useAppNavigation";
import { Button, Notice } from "../wallet/ui";
import { AppIcon, Fingerprint } from "./AppIcon";
import { AppInstallDialog } from "./AppInstallDialog";
import { StudioLoading } from "./StudioLoading";
import { appStopped, installedAppsTold, readInstalledAppsSince, refreshInstalledApps, sendOpenedCard, useBuiltInApps, useInstalledApps, useInstalledAppsFailure } from "../../lib/apps/installed";
import { openApp } from "../../lib/apps/open";
import { chatAppOver } from "../../lib/apps/running";
import { useTryAgain } from "../../lib/apps/tryAgain";
import { appErrorText, appErrorView } from "../../lib/apps/errors";
import { ownDirection } from "../../lib/ownDirection";
import { isolate } from "../../lib/ownStatus";
import { sameNameForm } from "../../lib/groups";
import { studioLauncherCopy } from "../../miniapps/studioRegistry";

const LazyPlsEscrowStudioHost = lazy(() =>
  import("../../miniapps/PlsEscrowStudioHost").then((m) => ({ default: m.PlsEscrowStudioHost })),
);

/** Open is offered for an app that may run, and for one whose files are missing here (a restored profile): opening it fetches them. */
const opens = (app: InstalledAppView) => !appStopped(app);

/** A title as two rows would read alike, compared as two names are: "Chess", " chess ", "Ｃｈｅｓｓ" and "Сhess" (a Cyrillic С) are one to the eye. */
const sameTitle = sameNameForm;

/*
 * The composer's + → Apps in a 1:1 chat (WISP 1200 § In a chat): the installed apps, one to open with this contact.
 * Opening one sends the "opened" app card (WISP 405 § An app), made from the app as installed, so the contact sees
 * "Ana opened Chess" and can install the same app; then the app opens in this chat. Nothing is advertised before.
 * An app that comes with Ghostly and was never opened here is listed too: choosing it shows what it asks first.
 */
export function ChatAppsDialog(props: ChatAppsProps) {
  const [studioOpen, setStudioOpen] = useState(false);
  // The studio takes the list's place, and the list goes, its Back and Escape with it: left open under the studio,
  // unseen, it kept an entry of its own, and the Back that closed the studio left the chat on it.
  if (studioOpen) {
    return (
      <Suspense fallback={<StudioLoading onClose={props.onClose} />}>
        <LazyPlsEscrowStudioHost chat={{ linkId: props.linkId, contactName: props.name, blocked: props.blocked ?? false }} onClose={props.onClose} />
      </Suspense>
    );
  }
  return <ChatAppsList {...props} onStudio={() => setStudioOpen(true)} />;
}

interface ChatAppsProps {
  linkId: string;
  name: string;
  waiting?: string | null;
  /**
   * The contact is blocked here (their app frames are dropped), or the chat stopped on a key change: `waiting` says so,
   * and no app opens with them.
   */
  blocked?: boolean;
  /** Why an app opened here from the Apps page did not open: each failure its own object, so the same reason twice is two. */
  error?: { why: string } | null;
  onClose: () => void;
  /** Why the app `title` failed, once it shows over this dialog: the chat says it over the app. */
  onCovered?: (why: string, title: string) => void;
}

function ChatAppsList({ linkId, name, waiting, blocked = false, error: failed = null, onClose, onCovered, onStudio }: ChatAppsProps & { onStudio: () => void }) {
  const { t, language } = useI18n();
  const studioCopy = studioLauncherCopy(language);
  const nav = useAppNavigation();
  const installed = useInstalledApps(true);
  const builtIns = useBuiltInApps(true);
  const failure = useInstalledAppsFailure(true);
  const failureView = failure != null ? appErrorView(failure, t) : null;
  // Try again worked: the button went with its line, so the focus goes to the list's first control, not the page.
  const [retried, setRetried] = useState(false);
  const retry = useTryAgain(() => { setRetried(true); return refreshInstalledApps(); });
  useEffect(() => {
    if (!retried || failure != null) return;
    setRetried(false);
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    (ref.current?.querySelector<HTMLElement>("button:not(:disabled)") ?? ref.current)?.focus({ preventScroll: true });
  }, [retried, failure, installed]);
  // A built-in app chosen for the first time: its install screen, then it opens with this contact.
  const [first, setFirst] = useState<BuiltInAppOffer | null>(null);
  const backdrop = useBackdropDismiss(onClose);
  const ref = useRef<HTMLDivElement>(null);
  const waitingId = useId();
  // Once an app opened, its panel has the focus: closing this does not take it back.
  const opened = useRef(false);
  useDialogFocus(ref, onClose, () => !opened.current);
  // A built-in app's install screen gives the focus back to the Open that showed it, gone once it is installed (it is
  // listed with the installed apps then): the list has it, not the page, while the app opens or when it fails to.
  useEffect(() => {
    const active = document.activeElement;
    if (!first && (!active || active === document.body)) ref.current?.focus({ preventScroll: true });
  }, [first]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(failed?.why ?? null);
  // An open from the Apps page that fails while this is already open (+ → Apps opened as it started) says why here too,
  // as one that opens this does; the same reason again is another open that failed, said (and read out) again. Only a
  // new failure does: an error this raised since is not taken back by an older one at the next render.
  const [heard, setHeard] = useState(failed);
  const [said, setSaid] = useState(0);
  if (failed !== heard) {
    setHeard(failed);
    if (failed) { setError(failed.why); setSaid((n) => n + 1); }
  }
  // Two apps with one title (a copy of a known app from another publisher) would draw two identical rows: each says whose it
  // is (its publisher's fingerprint, as the install screen shows it), and a stranger's says so first, as the Apps page does.
  // The Studio's row, listed below, counts too: an app titled as it reads shows whose it is.
  const titles = new Map<string, number>();
  for (const title of [...[...(installed ?? []), ...builtIns].map((app) => app.title), studioCopy.title]) titles.set(sameTitle(title), (titles.get(sameTitle(title)) ?? 0) + 1);
  const shared = (app: InstalledAppView) => (titles.get(sameTitle(app.title)) ?? 0) > 1;
  const stranger = (app: InstalledAppView) => app.unknownPublisher && !app.builtIn;

  // Read when an open runs, not when the screen that asked it rendered: a built-in app's install screen confirmed after
  // the block ("Allow and open") opens nothing with them.
  const blockedNow = useRef(blocked);
  blockedNow.current = blocked;
  const open = async (app: InstalledAppView) => {
    if (blockedNow.current) return;
    setBusy(app.ref); setError(null);
    const since = installedAppsTold();
    try {
      // Opened first: an app that cannot start here sends no card. Then the contact is told, with what to install.
      const shown = await openApp(app.ref, linkId);
      opened.current = true;
      // Already running in this chat, and shown again: the contact was told when it opened (or is told now, if that failed).
      const failed = await sendOpenedCard(linkId, app, shown);
      if (failed) throw new Error(failed);
      // The panel closed while the card was on its way (an Escape there) and gave the focus back to Open, gone with this
      // dialog: the chat's message field has it.
      if (ref.current?.contains(document.activeElement)) document.querySelector<HTMLElement>(".chat-column textarea")?.focus({ preventScroll: true });
      onClose();
    } catch (e) {
      // Refused as the contact was blocked meanwhile (the chat did not close): `waiting` says why.
      if (blockedNow.current) return;
      const why = appErrorText(e, t);
      // The app opened over this dialog (a phone, a full-screen app) and then the card failed: why is said over the app,
      // and this goes, never to come up with it once the person goes Back.
      if (onCovered && chatAppOver(linkId)) { onCovered(why, app.title); onClose(); } else setError(why);
    } finally {
      setBusy(null);
      // Opening is what fetched its files: every screen's list says so (or that they are still missing). The engine told
      // every page as they came back, and that read is the one: not a second whole list.
      if (app.run.status === "needs-files") void readInstalledAppsSince(since);
    }
  };

  return (
    <>
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4 animate-fade-in" {...backdrop}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="chat-apps-title" aria-describedby={waiting ? waitingId : undefined} data-testid="chat-apps"
        className="focus:outline-none w-full sm:max-w-md bg-panel-header border border-border rounded-t-2xl sm:rounded-2xl shadow-2xl pt-5 pl-[max(1.25rem,env(safe-area-inset-left))] pr-[max(1.25rem,env(safe-area-inset-right))] sm:px-5 space-y-4 max-h-[85dvh] overflow-y-auto pb-[calc(1.25rem+env(safe-area-inset-bottom))]">
        {/* The contact's name (one long word, a nickname of 20 W's) breaks anywhere: unbroken, the sheet scrolled
            sideways on a phone, and in Arabic the name's end was drawn off the screen. */}
        <div className="[overflow-wrap:anywhere]">
          <h2 id="chat-apps-title" className="text-lg font-medium text-text-primary">{fillNames(t("apps.composer.title"), { name })}</h2>
          {/* Read with the title as the dialog takes the focus: with a blocked contact every Open is off, and why was only drawn. */}
          {waiting && <p id={waitingId} className="text-xs text-text-secondary mt-1" data-testid="chat-apps-waiting">{waiting}</p>}
        </div>
        <div className="bg-surface rounded-xl divide-y divide-border">
          {/* A list that could not be read (storage: a private window, a full disk) is no proof of none: said, with Try
              again, as the Apps page says it. */}
          {failureView && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-testid="chat-apps-error">
              <Notice key={retry.tries} tone="error" testId="chat-apps-error-line" details={failureView.info} className="text-xs min-w-0 flex-[1_1_12rem]">{failureView.text}</Notice>
              <Button className="ms-auto" loading={retry.busy} onClick={retry.again}>{t("apps.page.tryAgain")}</Button>
            </div>
          )}
          {installed === null ? <p className="px-4 py-3 text-xs text-text-muted">{t("apps.page.loading")}</p>
            : installed.length === 0 && builtIns.length === 0 ? failure == null && <p className="px-4 py-3 text-xs text-text-muted" data-testid="chat-apps-none">{t("apps.composer.none")}</p>
              // Open goes under the name when both don't fit (a large text size on a phone): two apps' Opens stay told apart.
              : installed.map((app) => (
                <div key={app.ref} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-testid="chat-app" data-ref={app.ref}>
                  <div className="flex items-center gap-3 min-w-0 flex-[1_1_12rem]">
                    <AppIcon size={36} installed={app} />
                    <div className="min-w-0 flex-1">
                      <p dir="auto" className="text-match-parent text-sm text-text-primary truncate">{app.title}</p>
                      {(stranger(app) || shared(app)) && (
                        <p className="flex min-w-0 items-baseline gap-x-1.5 text-xs text-text-muted" data-testid="chat-app-publisher">
                          {stranger(app) && <span className="shrink-0">{t("apps.install.unknownPublisher")}</span>}
                          {shared(app) && <span className="min-w-0 truncate"><Fingerprint value={app.fingerprint} /></span>}
                        </p>
                      )}
                      <p dir="auto" className="text-match-parent text-xs text-text-muted truncate">{app.run.status === "ok" ? app.tagline : t(app.run.status === "needs-files" ? "apps.app.needsFiles" : "apps.app.stopped")}</p>
                    </div>
                  </div>
                  <Button variant="primary" data-testid="chat-app-open" className="ms-auto" aria-label={t("apps.builtIn.openNamed", { title: shared(app) ? `${isolate(app.title)} ${app.fingerprint}` : isolate(app.title) })} disabled={blocked || !opens(app) || busy !== null} loading={busy === app.ref} onClick={() => void open(app)}>{t("apps.page.open")}</Button>
                </div>
              ))}
          {installed !== null && builtIns.map((app) => (
            <div key={app.ref} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-testid="chat-built-in-app" data-ref={app.ref}>
              <div className="flex items-center gap-3 min-w-0 flex-[1_1_12rem]">
                <AppIcon size={36} />
                <div className="min-w-0 flex-1">
                  <p dir="auto" className="text-match-parent text-sm text-text-primary truncate">{app.title}</p>
                  <p dir="auto" className="text-match-parent text-xs text-text-muted truncate">{app.tagline}</p>
                </div>
              </div>
              <Button variant="primary" data-testid="chat-built-in-app-open" className="ms-auto" aria-label={t("apps.builtIn.openNamed", { title: isolate(app.title) })} disabled={blocked || busy !== null} loading={busy === app.ref} onClick={() => setFirst(app)}>{t("apps.page.open")}</Button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-testid="chat-studio-pls-escrow">
            <div className="flex items-center gap-3 min-w-0 flex-[1_1_12rem]">
              <AppIcon size={36} />
              <div className="min-w-0 flex-1">
                <p dir="auto" className="text-match-parent text-sm text-text-primary truncate">{studioCopy.title}</p>
                <p dir="auto" className="text-match-parent text-xs text-text-muted truncate">{studioCopy.tagline}</p>
              </div>
            </div>
            <Button variant="primary" data-testid="chat-studio-pls-escrow-open" className="ms-auto" aria-label={t("apps.builtIn.openNamed", { title: isolate(studioCopy.title) })} disabled={blocked || busy !== null} onClick={onStudio}>{t("apps.page.open")}</Button>
          </div>
          <button type="button" data-testid="chat-apps-browse" onClick={() => { onClose(); nav.open("/apps"); }}
            className="w-full px-4 py-3 text-sm text-text-secondary hover:text-accent hover:bg-surface-alt text-start cursor-pointer rounded-b-xl">
            {t("apps.composer.browse")}
          </button>
        </div>
        {error && <p key={said} role="alert" dir={ownDirection(error)} className="text-xs text-danger-ink" data-testid="chat-apps-error">{error}</p>}
        <div className="flex justify-end">
          <Button onClick={onClose}>{t("common.close")}</Button>
        </div>
      </div>
    </div>
    {first && <AppInstallDialog source={{ builtIn: first.ref }} title={first.title} openAfter onClose={() => setFirst(null)} onInstalled={(app) => void open(app)} />}
    </>
  );
}
