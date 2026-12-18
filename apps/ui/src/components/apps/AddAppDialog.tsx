import { useEffect, useId, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { AppPreview, AppStorePreview, InstalledAppView } from "@ghostly/browser/engine/apps";
import { useBackdropDismiss, useDialogFocus } from "../../hooks/useDismiss";
import { useFocusBack } from "../../hooks/useFocusBack";
import { useI18n } from "../../contexts/I18nContext";
import { Button, Notice, input } from "../wallet/ui";
import { AppInstallDialog } from "./AppInstallDialog";
import { Fingerprint } from "./AppIcon";
import { AppDescription } from "./AppDescription";
import { appErrorView, appNothingThere, appStoreErrorView, type AppErrorView } from "../../lib/apps/errors";
import { appsTold } from "../../lib/apps/installed";
import { date } from "../../lib/identities";
import { isolate } from "../../lib/ownStatus";

/*
 * Add, on the Apps page (WISP 1200 § Paste a URL): a link to an app or a store. A GitHub repository or a file on it, a
 * raw file or a jsDelivr file at a commit; any other host is refused before a request. A link to `ghostly-store.json` (or a `.json`)
 * is read as a store; anything else as an app first, then as a store when it holds no app. Nothing is installed or
 * added before the person confirms on the next screen.
 */

/**
 * The start of a link written without its scheme, as a repository is usually said (`github.com/owner/repo`), or with
 * `http://`: a host the engine reads, and nothing else. It is read as its `https://` link, so nothing is asked over http.
 */
const LOOSE_SCHEME = /^(?:http:\/\/)?(?=(?:(?:www\.)?github\.com|raw\.githubusercontent\.com|cdn\.jsdelivr\.net)(?:[/?#]|$))/i;

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/**
 * `onStoreAdded`: the stores changed, read them again. With the store when Add store added it (the page says so as the
 * focus goes back to Add); without, a preview only marked one held.
 */
export function AddAppDialog({ onClose, onStoreAdded, onInstalled }: { onClose: () => void; onStoreAdded: (added?: AppStorePreview, before?: number) => void; onInstalled?: (app: InstalledAppView, update: boolean) => void }) {
  const [app, setApp] = useState<{ url: string; preview: AppPreview } | null>(null);
  // An app found: its install screen takes Add's place, and Add goes, its Back and Escape with it. Left open under the
  // install screen, unseen, a second Back went to Add and closed the install screen while it installed.
  if (app) return <AppInstallDialog source={{ url: app.url }} fetched={app.preview} onClose={onClose} onInstalled={onInstalled} />;
  return <AddLink onClose={onClose} onStoreAdded={onStoreAdded} onApp={setApp} />;
}

function AddLink({ onClose, onStoreAdded, onApp: setApp }: { onClose: () => void; onStoreAdded: (added?: AppStorePreview, before?: number) => void; onApp: (app: { url: string; preview: AppPreview }) => void }) {
  const { t } = useI18n();
  const titleId = useId();
  const fieldId = useId();
  const hintId = useId();
  const errorId = useId();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const focusBack = useFocusBack(busy);
  const [error, setError] = useState<AppErrorView | null>(null);
  const [store, setStore] = useState<AppStorePreview | null>(null);
  // While Add store runs, Add stays, as the install screen's: closed, the store was added all the same. A Check may be
  // left: it adds nothing.
  const adding = busy && !!store;
  const close = () => { if (!adding) onClose(); };
  const backdrop = useBackdropDismiss(close);
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, close);
  // Which check is the field's: a link edited while Check runs drops the answer for the link it no longer holds.
  const asked = useRef(0);
  // The store's question takes the place of Check: the focus Check had would fall to the page, so it goes to the
  // question's Cancel (the safe choice). Enter in the field keeps the focus there.
  const storeCancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (store && !busy && (!active || active === document.body)) storeCancel.current?.focus({ preventScroll: true });
  }, [store, busy]);

  const check = async () => {
    const typed = url.trim();
    if (!typed || adding) return;
    // The engine takes nothing but `https:` (`appPasteUrl`): any other text goes to it as typed, and it refuses it in the dialog's words.
    const link = typed.replace(LOOSE_SCHEME, "https://");
    const mine = ++asked.current;
    const current = () => mine === asked.current;
    focusBack();
    setBusy(true); setError(null); setStore(null);
    // The app read that found nothing there, when the link is then read as a store.
    let noApp: unknown = null;
    try {
      if (!/\.json(?:[?#].*)?$/i.test(link)) {
        try {
          const preview = await engine.call("appPreview", { url: link });
          if (current()) setApp({ url: link, preview });
          return;
        } catch (e) {
          if (!current()) return;
          // No app there (a 404, or not a bundle): it may be a store. Any other refusal is the app's (a link off the
          // list, too large, not signed, too slow, the host's own trouble), said in its words.
          if (/\.ghostlyapp(?:[?#].*)?$/i.test(link) || !appNothingThere(e)) { setError(appErrorView(e, t)); return; }
          noApp = e;
        }
      }
      // Read as a store from here: one refused is a link that holds no valid store, not an app refused.
      const found = await engine.call("appStorePreview", { url: link });
      if (current()) setStore(found);
      // The preview marked the held store (two lists under one number): the Apps page reads its stores again to show it.
      if (found.held?.equivocation) onStoreAdded();
    } catch (e) {
      // No store there either: what the app read found is said, not the store file's 404.
      if (current()) setError(noApp && appNothingThere(e) ? appErrorView(noApp, t) : appStoreErrorView(e, t));
    } finally { if (current()) setBusy(false); }
  };

  const edit = (value: string) => {
    asked.current++;
    setUrl(value); setStore(null); setError(null); setBusy(false);
  };

  const addStore = async () => {
    if (!store) return;
    focusBack();
    setBusy(true); setError(null);
    const before = appsTold();
    try { await engine.call("appStoreAdd", { url: store.url, key: store.key }); onStoreAdded(store, before); onClose(); }
    catch (e) { setError(appStoreErrorView(e, t)); } finally { setBusy(false); }
  };

  // A store the person has already (by its key): Add takes only a newer index of it, so only that is offered. Another
  // index under the held sequence is not the one held: the store signed two lists (the engine marked it on the store).
  // A store the person removed takes back no list older than the last one taken from it: Add would refuse this one.
  const held = store?.held;
  const heldLine = !store ? null
    : store.refused ? t("apps.add.storeRemovedOlder")
    : !held ? null
    : held.sequence === undefined || store.sequence > held.sequence ? t("apps.add.storeNewer")
    : store.sequence < held.sequence ? t("apps.add.storeOlder")
    : held.equivocation ? t("apps.add.storeEquivocation") : t("apps.add.storeHeld");
  const offered = !!store && !store.refused && (!held || held.sequence === undefined || store.sequence > held.sequence);
  // The store found, said to a screen reader: Enter in the field keeps the focus there, and Check's focus goes to a bare
  // Cancel, so nothing else told that a store came, which one, or that it is held already. The store's name is isolated, in
  // its own direction, as every other line on the Apps page names it: in Arabic its punctuation stayed on the wrong side.
  const found = store ? [isolate(store.name), t("apps.store.count", { count: store.apps }), heldLine].filter(Boolean).join(". ") : "";

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4 animate-fade-in" {...backdrop}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="apps-add-dialog"
        className="sheet sheet-padded focus:outline-none w-full sm:max-w-md bg-panel-header border border-border rounded-t-2xl sm:rounded-2xl shadow-2xl p-5 space-y-4 max-h-[90dvh] overflow-y-auto">
        <h2 id={titleId} className="text-lg font-medium text-text-primary">{t("apps.add.title")}</h2>
        {/* noValidate: a link the field's type refuses is answered below in the app's words, not by the browser's own bubble. */}
        <form className="space-y-2" noValidate onSubmit={(e) => { e.preventDefault(); void check(); }}>
          <label htmlFor={fieldId} className="text-sm text-text-primary">{t("apps.add.label")}</label>
          {/* Fixed while Add store runs: an edit (or Enter, which checks again) dropped the store's question and its busy
              state, and Cancel then closed Add while the store was added all the same. The field is described by the hint
              (which links are taken) and, while there is one, by the error, and is invalid then, as Join's link field:
              the alert is read once, and back on the field neither was read. An edit clears the error (`edit`). */}
          <input id={fieldId} data-testid="apps-add-url" autoFocus className={input} type="url" inputMode="url" autoComplete="off" spellCheck={false} dir="ltr"
            aria-describedby={[hintId, error && errorId].filter(Boolean).join(" ")} aria-invalid={error ? true : undefined}
            readOnly={adding} placeholder="https://github.com/owner/repo" value={url} onChange={(e) => edit(e.target.value)} />
          <div id={hintId}><Notice>{t("apps.add.hint")}</Notice></div>
          {error && <div id={errorId}><Notice tone="error" testId="apps-add-error" details={error.info}>{error.text}</Notice></div>}
          {!store && (
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <Button onClick={onClose}>{t("common.cancel")}</Button>
              <Button type="submit" variant="primary" data-testid="apps-add-check" disabled={!url.trim()} loading={busy}>{busy ? t("apps.add.checking") : t("apps.add.check")}</Button>
            </div>
          )}
        </form>
        <p role="status" className="sr-only" data-testid="apps-add-store-said">{found}</p>
        {store && (
          <div className="space-y-3" data-testid="apps-add-store">
            <div className="bg-surface rounded-xl px-4 py-3 space-y-1">
              {/* In its own direction, but at the card's start, above the line under it: a Latin name sat at the far left in Arabic. */}
              <p dir="auto" className="text-match-parent text-sm text-text-primary [overflow-wrap:anywhere]">{store.name}</p>
              <p className="flex flex-wrap items-center gap-x-2 text-xs text-text-muted">
                <span>{store.kind === "indexed" ? t("apps.store.indexed") : t("apps.store.curated")}</span>
                <span>{t("apps.store.count", { count: store.apps })}</span>
                <Fingerprint value={store.fingerprint} />
              </p>
              {store.expired && <p className="text-xs text-test-money-ink">{t("apps.store.stale", { date: date(store.expires, t.language) })}</p>}
            </div>
            {heldLine && <Notice testId="apps-add-store-held" tone={held?.equivocation ? "warning" : undefined}>{heldLine}</Notice>}
            {/* A newer copy of a store held is read too, at each refresh while the store's own link is behind it (the
                engine keeps it as `copyUrl`; one at a commit stays behind): its host is named as a new store's. */}
            {offered && <Notice>{t("apps.add.storeReads", { host: hostOf(store.url) })}</Notice>}
            {/* The store's own words come after Ghostly's lines about it (expired, held, where it is read from). */}
            {store.description && <AppDescription text={store.description} from="store" testId="apps-add-store-description" />}
            {/* Wraps rather than push Cancel off the screen (a phone at a large text size), as the install screen's. */}
            <div className="flex flex-wrap justify-end gap-2">
              <Button ref={storeCancel} disabled={adding} onClick={onClose}>{offered ? t("common.cancel") : t("common.close")}</Button>
              {offered && <Button variant="primary" data-testid="apps-add-store-confirm" loading={busy} onClick={() => void addStore()}>{held ? t("apps.add.updateStore") : t("apps.add.addStore")}</Button>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
