import { Suspense, useCallback, useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useI18n } from "../../contexts/I18nContext";
import { useTabTrap } from "../../hooks/useDismiss";
import { lazyPart } from "../LazyPart";
import { useIsMobile } from "../../hooks/useIsMobile";
import { takedownText } from "../../lib/apps/open";
import { isolate } from "../../lib/ownStatus";
import {
  chatApp,
  noteChoice,
  registerAppSlot,
  setChatApp,
  setChatAppNarrow,
  updateChatApp,
  useChatApp,
  useChatAppNarrow,
  type AppContact,
  type ChatApp,
} from "../../lib/apps/running";
import { AppGlyph } from "./AppIcon";
import { NAME, aroundName } from "./aroundName";
import "./chat-app-panel.css";

/**
 * The chat's page narrower than this has no room for the app beside a chat that still works: the panel's least width
 * (360 px, chat-app-panel.css) and a phone's width for the chat (320 px, as the chat list leaves the page).
 */
const BESIDE_MIN = 680;

export interface ChatAppPanelProps {
  linkId: string;
  sessionId: string;
  contact: AppContact;
  peerKey: string;
  /** The picture of the identity the contact is shown as, when one was chosen. */
  photo?: string;
  myKey?: string;
  status?: string;
  /** A call is on in the chat: its connection control offers no DHT only meanwhile. */
  callOn?: boolean;
  /** Declines the contact's call that only rings in the chat: DHT only does it first (`ChatConnection`). */
  declineRingIn?: () => void;
}

export interface ChatAppPanelChromeProps extends ChatAppPanelProps {
  app: ChatApp;
  root: RefObject<HTMLElement | null>;
  phone: boolean;
  withBack: boolean;
  wide: boolean;
  modal: boolean;
}

// Close, while its file did not load, does what the panel's own Close does.
const LazyChatAppPanelChrome = lazyPart(() => import("./ChatAppPanel").then((m) => m.ChatAppPanelChrome), {
  pending: <div role="status" />,
  closeOf: ({ app, linkId }) => () => { if (app.stopped) setChatApp(linkId, null); else app.running.stop(); },
  notLoadedIn: ({ app, root, modal }, notice) => <PanelNotLoaded shown={!!app.shown} root={root} modal={modal}>{notice}</PanelNotLoaded>,
});

/**
 * The panel's "did not load" notice holds the chat as its Chrome would: over the chat on a phone, the chat under it is
 * out of reach (Tab, a screen reader), and the focus goes into the panel while it shows and back into the chat after.
 */
function PanelNotLoaded({ shown, root, modal, children }: { shown: boolean; root: RefObject<HTMLElement | null>; modal: boolean; children: ReactNode }) {
  // Before the focus effect, so the focus can go back into the chat as the panel goes.
  useEffect(() => {
    if (!modal) return;
    const column = root.current?.parentElement?.querySelector<HTMLElement>(":scope > .chat-column");
    if (!column) return;
    column.inert = true;
    return () => { column.inert = false; };
  }, [modal, root]);
  useTabTrap(root, modal);
  useEffect(() => {
    if (!shown) return;
    const panel = root.current;
    panel?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      // Never pulled from where the person went meanwhile.
      if (active && active !== document.body && !panel?.contains(active)) return;
      panel?.parentElement?.querySelector<HTMLElement>(":scope > .chat-column textarea")?.focus({ preventScroll: true });
    };
  }, [shown, root]);
  return children;
}

export function ChatAppShell({
  Chrome,
  ...props
}: ChatAppPanelProps & { Chrome: ComponentType<ChatAppPanelChromeProps> }) {
  const { linkId, sessionId, contact } = props;
  const { name, named } = contact;
  const { t } = useI18n();
  const phone = useIsMobile();
  const app = useChatApp(linkId);
  const narrow = useChatAppNarrow(linkId);
  const [measuredOnPhone, setMeasuredOnPhone] = useState(phone);
  const root = useRef<HTMLElement>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (box.current) registerAppSlot(linkId, { box: box.current, sessionId, contact: { name, named } });
  }, [linkId, sessionId, name, named]);
  // The chat closed: the app in it stops.
  useEffect(() => () => registerAppSlot(linkId, null), [linkId]);

  useEffect(() => {
    const pane = root.current?.parentElement;
    setMeasuredOnPhone(phone);
    if (phone || !pane) { setChatAppNarrow(linkId, false); return; }
    const measure = () => { if (pane.clientWidth > 0) setChatAppNarrow(linkId, pane.clientWidth < BESIDE_MIN); };
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    measure();
    return () => { observer.disconnect(); setChatAppNarrow(linkId, false); };
  }, [linkId, phone]);

  const shown = !!app?.shown;
  const full = app?.view === "full";
  const over = narrow || measuredOnPhone;
  const withBack = phone || full || over;
  const wide = !phone && (full || over || !!app?.wide);
  const modal = shown && phone;

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || !app) return;
    e.preventDefault();
    if (withBack && !app.stopped) updateChatApp(linkId, { shown: false });
    // Back beside the chat only where it can be: a full-screen app, or one with no room beside it, closes.
    else if (wide && !withBack) updateChatApp(linkId, { wide: false });
    else if (app.stopped) setChatApp(linkId, null);
    else app.running.stop();
  };

  return (
    <section
      ref={root}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-testid="mini-app"
      data-place={phone ? "phone" : full ? "full" : wide ? "wide" : "beside"}
      data-view={app?.view}
      hidden={!shown}
      role={modal ? "dialog" : undefined}
      aria-modal={modal || undefined}
      aria-label={app ? t(app.serving ? "apps.view.withSharing" : "apps.view.with", { title: isolate(app.title), name: isolate(name) }) : undefined}
      className="chat-app-panel outline-none"
      data-wide={wide || undefined}
    >
      {app ? (
        <Suspense fallback={<div key="status" role="status" />}>
          <Chrome {...props} app={app} root={root} phone={phone} withBack={withBack} wide={wide} modal={modal} />
        </Suspense>
      ) : (
        <div key="status" role="status" />
      )}
      <div key="frame" ref={box} data-testid="mini-app-frame" className="chat-app-frame" />
    </section>
  );
}

/**
 * Lightweight chat slot kept in the first-load bundle: holds the hidden frame container in place so an
 * opened iframe never moves or reloads, and loads `ChatAppPanel` only once an app runs in this chat.
 */
export function ChatAppSlot(props: ChatAppPanelProps) {
  return <ChatAppShell {...props} Chrome={LazyChatAppPanelChrome} />;
}

/**
 * On a phone, an app the person went Back from: still running, one tap away, under the chat's header. Kept synchronous
 * in `ChatAppSlot` so the first Back click in a page load mounts `[data-testid=mini-app-resume]` in the same commit
 * that `ChatAppPanelChrome`'s effect cleanup hands focus back to it.
 */
export function ChatAppResume({ linkId }: { linkId: string }) {
  const { t } = useI18n();
  const app = useChatApp(linkId);
  // The app went while hidden (uninstalled elsewhere, its contact blocked on another device): the way back goes, and
  // its focus went to the page with it. The message field has it, where the person is; tapped, the app shows and
  // takes it (ChatAppPanel), and a focus elsewhere stays there. The ref's cleanup runs while the button is still there.
  const way = useCallback((button: HTMLButtonElement) => () => {
    if (document.activeElement !== button || chatApp(linkId)) return;
    button.closest(".chat-column")?.querySelector<HTMLElement>("textarea")?.focus({ preventScroll: true });
  }, [linkId]);
  if (!app || app.shown) return null;
  // The person's newest choice in this chat: another app's Open still on its way here (its files downloading) starts
  // nothing once it finishes, instead of stopping this one and taking its place.
  const resume = () => { noteChoice(linkId); updateChatApp(linkId, { shown: true }); };
  return (
    <>
    <button ref={way} type="button" data-testid="mini-app-resume" data-serving={app.serving || undefined} onClick={resume}
      className="chat-banner flex w-full min-h-11 items-center gap-2 px-4 py-2 bg-panel-header border-b border-border text-[13px] font-medium text-accent hover:bg-surface-hover cursor-pointer shrink-0 text-start">
      <AppGlyph size={16} />
      <span className="min-w-0 flex-1">
        {/* Only the title is cut, in its own direction: a Latin title in Arabic kept its end and lost its first letters,
            and "<title> に戻る" lost the words after a long one. */}
        <span className="flex min-w-0 overflow-hidden whitespace-nowrap">{aroundName(t("apps.view.resume", { title: NAME }), app.title, "mini-app-resume-title")}</span>
        {/* A line of its own: beside the title, a narrow phone cut the app's name in some languages. */}
        {app.serving && <span data-testid="mini-app-resume-sharing" className="block truncate text-[12px] font-normal text-text-secondary">
          <span className="sr-only">, </span>{t("apps.view.resumeSharing")}
        </span>}
        {/* Stopped while the person was in the chat: the panel says why once they go back to it. */}
        {app.stopped && <span data-testid="mini-app-resume-stopped" className="block truncate text-[12px] font-normal text-danger-ink">
          <span className="sr-only">, </span>{t("apps.app.stopped")}
        </span>}
      </span>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="rtl:-scale-x-100"><path d="m9 18 6-6-6-6" /></svg>
    </button>
    {/* Why it stopped, said politely while the person stays in the chat: the panel's own line is hidden with it, and the
        way back's "Stopped" was only drawn. A line that is there, empty, since the way back showed, as a live region must
        be before what it says; the focus stays where the person is. */}
    <span role="status" data-testid="mini-app-resume-said" className="sr-only">{app.stopped ? takedownText(app.title, app.stopped, t) : null}</span>
    </>
  );
}

export const ChatAppResumeSlot = ChatAppResume;
