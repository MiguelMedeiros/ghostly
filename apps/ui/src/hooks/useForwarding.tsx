import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../contexts/I18nContext";
import { ForwardDialog } from "../components/chat/ForwardDialog";
import { modalOpen } from "./useAppCommands";
import { composingKey } from "./useComposition";
import { focusInPlace } from "../lib/focus";
import { FORWARD_MAX_MESSAGES, canForward } from "../lib/forward";
import { touchOnly } from "../lib/touchOnly";
import type { ChatMessage } from "../lib/types";

/** What a chat's rows get from forwarding: Forward and Select in their ⋮, or a checkbox while messages are chosen. */
export interface ForwardRowProps {
  onForward?: () => void;
  onSelect?: () => void;
  selection?: { selected: boolean; onToggle?: () => void };
}

/**
 * Forwarding in a chat or a group (WISP 400 § Forwards): one message from its ⋮, or several chosen first (Select, then
 * Forward), as WhatsApp does. While messages are chosen, `bar` takes the composer's place; Escape or ✕ ends it.
 * `from`: the engine's id of the chat (a link id, or `group:<id>`); without one, nothing is offered.
 */
export function useForwarding(from: string | undefined, messages: readonly ChatMessage[]): {
  rowProps(message: ChatMessage): ForwardRowProps;
  selecting: boolean;
  bar: ReactNode;
  dialog: ReactNode;
} {
  const { t } = useI18n();
  const [selected, setSelected] = useState<string[] | null>(null);
  const [forwarding, setForwarding] = useState<ChatMessage[] | null>(null);
  // Another chat, or this one left: nothing stays chosen.
  useEffect(() => { setSelected(null); setForwarding(null); }, [from]);
  // A chosen message that leaves the chat (deleted here, or for everyone) is no longer chosen; the last one gone ends it.
  // "Forward to…" open on it forwards the rest (the engine refuses a forward with a message it no longer has, for every
  // chat), or closes when none is left. One edited meanwhile is held as it reads now: the engine forwards its new text,
  // and the seed/key question must judge that text, not the one it had when Forward was pressed.
  // The chat is indexed only while something is chosen or forwarded: each message, mark or reaction that came indexed
  // the whole history for nothing, 2 ms at 30,000 messages.
  useEffect(() => {
    let index: Map<string, ChatMessage> | undefined;
    const here = () => (index ??= new Map(messages.map(m => [m.id, m])));
    setSelected(now => {
      if (!now) return now;
      const rest = now.filter(id => here().has(id));
      return rest.length === now.length ? now : rest.length ? rest : null;
    });
    setForwarding(now => {
      if (!now) return now;
      const rest = now.flatMap(m => here().get(m.id) ?? []);
      return rest.length === now.length && rest.every((m, i) => m === now[i]) ? now : rest.length ? rest : null;
    });
  }, [messages]);
  useEffect(() => {
    if (!selected || forwarding) return;
    // An Escape a menu or a field answered is not the choice's; the one that ends it is spent. One in a modal dialog over
    // the chat is the dialog's: a <dialog> closes on the key's default action, which cancelling it here would stop. One
    // that only dropped an input method's candidate in a field (the chat's search) is the input method's.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !composingKey(e, null) && !e.defaultPrevented && !modalOpen()) { e.preventDefault(); setSelected(null); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, forwarding]);

  // The choice over (✕, Escape, the last one taken off, a forward that went): the bar and the rows' checkboxes go, and
  // a focus that was on one of them is left on the page, so the next Tab starts from its top. It goes to the message
  // field that comes back where the bar was; on a touch screen (the keyboard would come up) or where the field takes
  // no text, to the messages. A focus the person moved elsewhere stays there.
  const barRef = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLElement | null>(null);
  const chose = useRef(false);
  const selecting = !!selected;
  useLayoutEffect(() => { if (barRef.current) column.current = barRef.current.parentElement; });
  useEffect(() => {
    if (selecting) { chose.current = true; return; }
    if (!chose.current) return;
    chose.current = false;
    const active = document.activeElement, root = column.current;
    if (!root?.isConnected || (active && active !== document.body)) return;
    const field = touchOnly() ? null : root.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)");
    if (field) { focusInPlace(field); return; }
    const list = root.querySelector<HTMLElement>("[data-message-list]");
    if (!list) return;
    if (!list.hasAttribute("tabindex")) {
      list.tabIndex = -1;
      list.addEventListener("blur", () => list.removeAttribute("tabindex"), { once: true });
    }
    list.focus({ preventScroll: true });
  }, [selecting]);

  const toggle = (id: string) => setSelected(now => {
    if (!now) return [id];
    if (now.includes(id)) { const rest = now.filter(x => x !== id); return rest.length ? rest : null; }
    return now.length >= FORWARD_MAX_MESSAGES ? now : [...now, id];
  });
  const chosen = () => messages.filter(m => selected?.includes(m.id)).sort((a, b) => a.timestamp - b.timestamp);

  const rowProps = (message: ChatMessage): ForwardRowProps => {
    if (!from) return {};
    const can = canForward(message);
    if (selected) return { selection: { selected: selected.includes(message.id), ...(can && { onToggle: () => toggle(message.id) }) } };
    return can ? { onForward: () => setForwarding([message]), onSelect: () => setSelected([message.id]) } : {};
  };

  const count = selected?.length ?? 0;
  // Forward takes a line of its own (at the end) when the count's line has no room for it, as at a phone's largest text
  // size: kept on it, it ran off the screen's edge, where nothing scrolls to it.
  const bar = selected && (
    <div ref={barRef} data-testid="select-bar" role="toolbar" aria-label={t("chat.forward.selected", { count: String(count) })}
      className="flex flex-wrap items-center gap-3 px-4 py-2 min-h-[62px] bg-panel-header border-t border-border">
      <button type="button" data-testid="select-cancel" onClick={() => setSelected(null)} title={t("common.cancel")} aria-label={t("common.cancel")}
        className="tap-target p-2 rounded-full text-text-secondary hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent cursor-pointer">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
      </button>
      <span data-testid="select-count" className="flex-1 text-sm text-text-primary" aria-live="polite">{t("chat.forward.selected", { count: String(count) })}</span>
      <button type="button" data-testid="select-forward" onClick={() => setForwarding(chosen())} disabled={!count}
        className="ms-auto inline-flex items-center gap-2 min-h-10 max-md:min-h-11 rounded-lg bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent cursor-pointer">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="rtl:-scale-x-100"><path d="m15 14 5-5-5-5" /><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5 5.5 5.5 0 0 0 9.5 20H13" /></svg>
        {t("chat.forward.forward")}
      </button>
    </div>
  );
  const dialog = from && forwarding && (
    <ForwardDialog from={from} messages={forwarding} onClose={() => setForwarding(null)} onSent={() => setSelected(null)} />
  );
  return { rowProps, selecting, bar, dialog };
}
