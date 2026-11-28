import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type RefObject } from "react";
import { useI18n } from "../../contexts/I18nContext";
import { useIsMobile } from "../../hooks/useIsMobile";
import { isolate } from "../../lib/ownStatus";
import {
  registerAppSlot,
  setChatApp,
  setChatAppNarrow,
  updateChatApp,
  useChatApp,
  useChatAppNarrow,
  type AppContact,
  type ChatApp,
} from "../../lib/apps/running";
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

const LazyChatAppPanelChrome = lazy(() => import("./ChatAppPanel").then((m) => ({ default: m.ChatAppPanelChrome })));
const LazyChatAppResume = lazy(() => import("./ChatAppPanel").then((m) => ({ default: m.ChatAppResume })));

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

export function ChatAppResumeSlot({ linkId }: { linkId: string }) {
  const app = useChatApp(linkId);
  if (!app || app.shown) return null;
  return (
    <Suspense fallback={null}>
      <LazyChatAppResume linkId={linkId} />
    </Suspense>
  );
}
