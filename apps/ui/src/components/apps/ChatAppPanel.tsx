import { useContext, useEffect, useId, useRef, useState, type RefObject } from "react";
import { useI18n } from "../../contexts/I18nContext";
import { usePlatformValue } from "../../hooks/useServicesPlatform";
import { usePhoneHeader } from "../../hooks/usePhoneHeader";
import { useBackCloses, useTabTrap } from "../../hooks/useDismiss";
import { takedownText, useAppOpener } from "../../lib/apps/open";
import { appErrorText } from "../../lib/apps/errors";
import { appsBlock, appsStopped } from "../../lib/apps/availability";
import { servicesPlatform } from "../../lib/platform";
import { ChatOnScreen } from "../../lib/chatOnScreen";
import { ownDirection } from "../../lib/ownDirection";
import { isolate } from "../../lib/ownStatus";
import { chatApp, setChatApp, updateChatApp } from "../../lib/apps/running";
import { PeerAvatar } from "../Avatar";
import { ChatConnection } from "../ChatConnection";
import { AppGlyph } from "./AppIcon";
import { NAME, aroundName } from "./aroundName";
import { ChatAppResume, ChatAppShell, type ChatAppPanelChromeProps, type ChatAppPanelProps } from "./ChatAppSlot";
export { ChatAppResume };
import "./chat-app-panel.css";

const iconProps = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

export function ChatAppPanelChrome({
  linkId,
  contact,
  peerKey,
  photo,
  myKey,
  status,
  callOn,
  declineRingIn,
  app,
  root,
  phone,
  withBack,
  wide,
  modal,
}: ChatAppPanelChromeProps) {
  const { t } = useI18n();
  // On any phone (< 768px, upright or on its side) or a narrow touch column, the header's icon controls stay 44 x 44 px.
  const narrowHeader = usePhoneHeader(root.current);
  const phoneHeader = phone || narrowHeader;
  const appOpener = useAppOpener();
  const back = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const stoppedId = useId();
  const { name, named } = contact;
  // Open again under a stopped app: busy while it opens, and why it failed, for that stopped app only.
  const [again, setAgain] = useState<{ of: unknown; busy?: boolean; error?: string } | null>(null);
  // Its contact blocked: their app frames are dropped, and the block that came after the stop had nothing running here
  // to stop, so Open again is not offered with them (read again at the press, as the card's Open). Nor in a chat
  // stopped on a key change: nothing goes until the person acts.
  const block = usePlatformValue(() => appsBlock(servicesPlatform?.getPeer(peerKey)));
  const blocked = appsStopped(block);

  const shown = !!app.shown;
  const title = app.title;

  // Over the chat on a phone: the chat under it is out of reach (Tab, a screen reader) until Back. Before the focus
  // effect, so the focus can go back into the chat as the panel goes.
  useEffect(() => {
    if (!modal) return;
    const column = root.current?.parentElement?.querySelector<HTMLElement>(":scope > .chat-column");
    if (!column) return;
    column.inert = true;
    return () => { column.inert = false; };
  }, [modal, root]);

  // Shown: the focus goes in, and comes back where it was when it goes. Read once per showing, not per resize.
  const backNow = useRef(withBack); backNow.current = withBack;
  useEffect(() => {
    if (!shown) return;
    const panel = root.current;
    const was = document.activeElement as HTMLElement | null;
    // Back in from "Back to Chess" (gone by now, the focus with it): what opened it first is still the way back.
    if (was && was !== document.body && !panel?.contains(was) && was.dataset.testid !== "mini-app-resume") opener.current = was;
    (backNow.current ? back.current : panel)?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      // Never pulled from where the person went meanwhile (the chat beside it, another page).
      if (active && active !== document.body && !panel?.contains(active)) return;
      const column = panel?.parentElement?.querySelector<HTMLElement>(":scope > .chat-column");
      const running = !!chatApp(linkId);
      const target = (running ? column?.querySelector<HTMLElement>("[data-testid=mini-app-resume]") : null)
        ?? (opener.current?.isConnected ? opener.current : null)
        ?? column?.querySelector<HTMLElement>("textarea");
      target?.focus({ preventScroll: true });
    };
  }, [shown, linkId, root]);

  // The page got room beside the chat, or lost it, while the app shows (a tablet turned, a window resized): Back went
  // with the focus on it, or the chat goes under the app with the focus in it. The focus goes to Back over the chat, to
  // the panel beside it; one elsewhere in the page stays.
  const covering = useRef(withBack);
  useEffect(() => {
    if (covering.current === withBack) return;
    covering.current = withBack;
    if (!shown) return;
    const panel = root.current;
    const active = document.activeElement;
    const column = panel?.parentElement?.querySelector<HTMLElement>(":scope > .chat-column");
    if (active && active !== document.body && !(withBack && column?.contains(active))) return;
    (withBack ? back.current : panel)?.focus({ preventScroll: true });
  }, [withBack, shown, root]);

  // Stopped while shown (the watchdog, a takedown, its frame navigated): the focus was in its frame, gone with it, so it
  // goes to Open again when offered, else in the panel as on open, and Escape still closes; never pulled from where the
  // person went meanwhile.
  const stopped = shown ? app.stopped : undefined;
  useEffect(() => {
    if (!stopped) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const panel = root.current;
    (panel?.querySelector<HTMLElement>("[data-testid=mini-app-open-again]") ?? (backNow.current ? back.current : panel))?.focus({ preventScroll: true });
  }, [stopped, root]);
  // Its contact blocked with Open again focused: the button goes, and the focus with it goes to Back or the panel, as
  // above; on a phone the panel is a dialog, and Escape closes it only from inside.
  useEffect(() => {
    if (!blocked || !stopped) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    (backNow.current ? back.current : root.current)?.focus({ preventScroll: true });
  }, [blocked, stopped, root]);

  // A stopped app (a takedown) has nothing left to stop: Close takes its message away.
  const close = () => { if (app.stopped) setChatApp(linkId, null); else app.running.stop(); };
  const openAgain = () => {
    if (!appOpener || (again?.of === app.running && again.busy) || appsStopped(appsBlock(servicesPlatform?.getPeer(peerKey)))) return;
    const of = app.running;
    setAgain({ of, busy: true });
    // A new run, of the version installed now: Run anyway was the person's for the one that stopped. A version a store
    // removed is refused with its store's line, and the person decides again from its details.
    appOpener(app.ref, linkId, { again: of }).then((result) => {
      setAgain(null);
      // A newer open in this chat overtook it (+ → Apps): that app runs in the panel, the focus maybe in its frame.
      if (result === "superseded") return;
      // Its button went with the stopped message: the focus goes back into the panel, as on first open, unless the
      // person went elsewhere meanwhile.
      const panel = root.current;
      const active = document.activeElement;
      if (active && active !== document.body && !panel?.contains(active)) return;
      (withBack ? back.current : panel)?.focus({ preventScroll: true });
    }, (error: unknown) => {
      console.warn(`[apps] ${title} did not open again`, error);
      // Refused as the contact was blocked meanwhile (or the chat stopped): the panel says nothing more, and nothing after Unblock.
      if (appsStopped(appsBlock(servicesPlatform?.getPeer(peerKey)))) setAgain(null);
      else setAgain({ of, error: appErrorText(error, t) });
    });
  };
  const againHere = again && again.of === app.running ? again : null;
  // Back to the chat: the app keeps running, "Back to Chess" brings it back; a stopped one has nothing to come back to.
  const goBack = () => (app.stopped ? setChatApp(linkId, null) : updateChatApp(linkId, { shown: false }));
  // Only while its chat is the one on screen: a chat kept loaded off screen (App's `loaded`) leaves Back to the page.
  const onScreen = useContext(ChatOnScreen);
  useBackCloses(goBack, shown && withBack && onScreen);

  return (
    <>
      {modal && <TabTrap root={root} />}
      {/* The header only while the app shows: the chat's own header is the only one otherwise. The contact's
          picture is sized in px, as Back, Close and the title are and as the chat header's is: in rem it grew with the
          browser's text size, 72 px at 200%, and took the title's room. */}
      {shown && <div className="chat-app-head h-14 header-safe flex items-center gap-2 max-md:gap-1 px-3 max-md:ps-1 max-md:pe-1 bg-panel-header border-b border-border shrink-0">
        {withBack && (
          <button ref={back} type="button" data-testid="mini-app-back" onClick={goBack}
            aria-label={t("apps.view.back")} title={t("apps.view.back")} aria-describedby={app.stopped ? stoppedId : undefined}
            className={`${phoneHeader ? "w-[44px] max-[340px]:w-[36px] tap-target" : "w-9"} h-[44px] flex items-center justify-center text-text-secondary rounded-full active:bg-surface-hover cursor-pointer shrink-0`}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="rtl:-scale-x-100"><path d="M15 19l-7-7 7-7" /></svg>
          </button>
        )}
        <span data-testid="mini-app-avatar" className="relative w-[36px] h-[36px] rounded-full bg-surface-hover flex items-center justify-center shrink-0 [--ring:var(--theme-panel-header)]">
          <PeerAvatar peerPubKey={peerKey} label={name} named={named} photo={photo} />
          {/* The app on the contact's corner: this is the app, with them. */}
          <span aria-hidden="true" className="absolute -bottom-1 -end-1 grid place-items-center w-[18px] h-[18px] rounded-md bg-accent text-on-accent ring-2 ring-panel-header">
            <AppGlyph size={11} />
          </span>
        </span>
        <div className="min-w-0 flex-1 ms-1">
          <h2 data-testid="mini-app-title" dir="auto" className="text-match-parent m-0 text-[15px] font-semibold leading-tight text-text-primary truncate">{title}</h2>
          {/* While the app serves a file to the contact, the line says so (WISP 1200 § A read lane to the contact). */}
          <p data-testid="mini-app-with" data-serving={app.serving || undefined} className={`m-0 flex min-w-0 overflow-hidden text-[12px] leading-tight whitespace-nowrap ${named ? "text-text-secondary" : "text-text-muted italic"}`}>
            {aroundName(t(app.serving ? "apps.view.sharingWith" : "apps.view.withName", { name: NAME }), name)}
          </p>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          {/* The chat's connection control, the same as in its header: on a phone held upright, 44 px to tap as there. */}
          <ChatConnection peerKey={peerKey} contact={named ? name : undefined} myKey={myKey} status={status} testIdPrefix="app-" callOn={callOn} declineRingIn={declineRingIn} phone={phoneHeader} />
          {/* Named for what it does next ("Full width", "Show the chat"), so it is no toggle: "Show the chat, pressed" was
              read with the chat hidden. */}
          {!withBack && (
            <button type="button" data-testid="mini-app-wide" onClick={() => updateChatApp(linkId, { wide: !wide })}
              aria-label={t(wide ? "apps.view.beside" : "apps.view.full")} title={t(wide ? "apps.view.beside" : "apps.view.full")}
              className={`${phoneHeader ? "w-[44px] h-[44px] flex items-center justify-center" : "p-2"} text-text-secondary hover:text-accent rounded-full hover:bg-surface-hover transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}>
              {wide
                ? <svg {...iconProps}><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" /></svg>
                : <svg {...iconProps}><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></svg>}
            </button>
          )}
          <button type="button" data-testid="mini-app-close" onClick={close} aria-label={t("common.close")} title={t("common.close")}
            className={`${phoneHeader ? "w-[44px] h-[44px] flex items-center justify-center" : "p-2"} text-text-secondary hover:text-accent rounded-full hover:bg-surface-hover transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}>
            <svg {...iconProps} width={phoneHeader ? 20 : 18} height={phoneHeader ? 20 : 18}><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>
      </div>}
      {/* Stopped by the client (a takedown): why, in the app's place, until Close. Said politely in a line that is always
          there, as a live region must be before what it says: the focus stays in the chat beside it, or goes to a bare
          "Open again", and a line that came with its words was not read out. Shown again already stopped, it comes with
          its words: Back, where the focus goes then, is described by it. */}
      <div role="status">
        {shown && app.stopped && <p id={stoppedId} data-testid="mini-app-stopped" className="m-0 p-6 text-center text-sm text-text-secondary">
          {/* Its contact blocked, or the chat stopped: Open again is not offered, so the line does not ask for it, and says why. */}
          {block === "blocked" && app.stopped.why === "unresponsive"
            ? t("apps.view.stoppedUnresponsiveBlocked", { title: isolate(title), name: isolate(name) })
            : block === "key-changed" && app.stopped.why === "unresponsive" ? t("chat.keyChanged")
              : takedownText(title, app.stopped, t)}
        </p>}
      </div>
      {/* Stopped by the watchdog: it may run fine once started again, and the person decides. */}
      {shown && app.stopped?.why === "unresponsive" && appOpener && !blocked && (
        <button type="button" data-testid="mini-app-open-again" onClick={openAgain}
          aria-busy={againHere?.busy || undefined} aria-disabled={againHere?.busy || undefined}
          className="mx-auto min-h-11 rounded border border-accent px-4 py-1 text-sm font-medium text-accent hover:bg-surface-hover cursor-pointer aria-disabled:cursor-wait aria-disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          {t("apps.view.openAgain")}
        </button>
      )}
      {shown && app.stopped && againHere?.error && <p role="alert" dir={ownDirection(againHere.error)} data-testid="mini-app-open-again-error" className="m-0 px-6 py-2 text-center text-sm text-danger-ink">
        {againHere.error}
      </p>}
    </>
  );
}

/**
 * A mini-app in a 1:1 chat (WISP 1200 § Per client, web): beside the chat on a wide screen, over it on a phone, with
 * the chat's own look in its header: the app's name, "with" the contact and their picture, and the chat's connection
 * control.
 */
export function ChatAppPanel(props: ChatAppPanelProps) {
  return <ChatAppShell {...props} Chrome={ChatAppPanelChrome} />;
}

/** Tab stays in the panel while it covers the chat. */
function TabTrap({ root }: { root: RefObject<HTMLElement | null> }) {
  useTabTrap(root);
  return null;
}
