import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { deliveryShape, useDeliveryWords, type DeliveryShape, type DhtOnlyBy } from "../../lib/delivery";
import { useI18n } from "../../contexts/I18nContext";
import { holdFull } from "../../lib/errorText";
import { problemLine } from "../../lib/problemText";
import { NotSent } from "@ghostly/browser/engine/notSent";
import type { ChatMessage } from "../../lib/types";

/**
 * The mark itself. `cutout` is the colour of what it sits on, for the "!" cut out of the red circle; `ink` its
 * colour classes when the caller has its own (the dark chip over a picture).
 */
export function DeliveryIcon({ shape, cutout = "var(--color-sent-bg)", className = "" }: { shape: DeliveryShape; cutout?: string; className?: string }) {
  if (shape === "failed") {
    return (
      <svg width="13" height="13" viewBox="0 0 11 11" fill="none" aria-hidden="true" className={`shrink-0 ${className}`}>
        <circle cx="5.5" cy="5.5" r="5" fill="currentColor" />
        <path d="M5.5 2.6v3.3M5.5 7.6v.4" stroke={cutout} strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (shape === "pending") {
    return (
      <svg width="12" height="12" viewBox="0 0 11 11" fill="none" aria-hidden="true" className={`shrink-0 ${className}`}>
        <circle cx="5.5" cy="5.5" r="4.6" stroke="currentColor" strokeWidth="1.2" />
        <path d="M5.5 3v2.7l1.7 1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg width="16" height="11" viewBox="0 0 16 11" fill="none" aria-hidden="true" className={`shrink-0 ${className}`}>
      <path d="M11.07 0.66L4.98 6.75L2.91 4.68L1.5 6.09L4.98 9.57L12.48 2.07L11.07 0.66Z" fill="currentColor" />
      {shape === "delivered" && <path d="M14.07 0.66L7.98 6.75L7.05 5.82L5.64 7.23L7.98 9.57L15.48 2.07L14.07 0.66Z" fill="currentColor" />}
    </svg>
  );
}

/** A finger held on the mark this long shows its line, as long as a long press on the message opens its details. */
const PRESS_MS = 500;
/** How long a line shown by a tap or a press stays up. */
const TIP_MS = 2500;

/**
 * The mark beside the time of a message of mine: nothing else is said in the bubble. Hovered, focused, tapped or
 * held, it says in one line what it means; the details panel (⋮ → Details) has the rest. A message that was not
 * sent is a button: pressing the red mark sends it again.
 */
export function DeliveryStatus({ delivery, acked = false, onPicture = false, onRetry, live, group, error }: {
  delivery?: ChatMessage["delivery"];
  /**
   * Why it was not sent (the message's `deliveryError`): said on the mark when the person must wait for something, and
   * what a waiting text waits for when it is not the contact being online (`useDeliveryWords`).
   */
  error?: string;
  /** A waiting file in a DHT-only chat: it waits for a live connection, and who chose DHT only. */
  live?: DhtOnlyBy;
  acked?: boolean;
  /** A group's message: its line says a group has no receipts, where a chat's says none came yet. */
  group?: boolean;
  /** On the dark chip over a picture, dark in every theme. */
  onPicture?: boolean;
  /** Sends a message that was not sent again; a refusal it rejects with shows the mark's line again. */
  onRetry?: () => void | Promise<void>;
}) {
  const words = useDeliveryWords();
  const { t } = useI18n();
  const state = delivery ?? (acked ? "delivered" : "sent");
  const shape = deliveryShape(delivery, acked);
  const [tip, setTip] = useState(false);
  const tipId = useId();
  const press = useRef<{ x: number; y: number; timer?: ReturnType<typeof setTimeout>; fired: boolean } | null>(null);
  const hide = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => { clearTimeout(hide.current); clearTimeout(press.current?.timer); }, []);

  const show = (linger: boolean) => {
    clearTimeout(hide.current);
    setTip(true);
    if (linger) hide.current = setTimeout(() => setTip(false), TIP_MS);
  };
  const ink = onPicture
    ? shape === "delivered" ? "text-[#53bdeb]" : shape === "failed" ? "text-[#ff9a8f]" : "text-[hsla(0,0%,100%,0.9)]"
    : shape === "delivered" ? "text-link" : shape === "failed" ? "text-danger-ink" : "text-text-primary/65";
  const failed = shape === "failed" && !!onRetry;
  // The contact's storage has no room (WISP 404): sending again now is refused again, so the mark says why and when.
  const full = delivery === "failed" && !!error && holdFull(error) ? problemLine(error, t) : undefined;
  // Not sent, with nothing to send again (a file that never left this device): no "Tap to send again". A group's text
  // that reached nobody says why.
  const line = full ?? (state === "failed" && !onRetry && error !== NotSent.REMOVED ? words.label(state) : words.hint(state, live, group, error));
  const label = words.label(state, live, error);
  const lineId = useId();

  const handlers = {
    // The message's own long press (its details) and swipe (a reply) start from here otherwise.
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      e.stopPropagation();
      if (e.pointerType === "mouse") return;
      clearTimeout(press.current?.timer);
      const held = { x: e.clientX, y: e.clientY, fired: false } as NonNullable<typeof press.current>;
      held.timer = setTimeout(() => { held.fired = true; show(true); }, PRESS_MS);
      press.current = held;
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const held = press.current;
      if (held && !held.fired && Math.hypot(e.clientX - held.x, e.clientY - held.y) > 10) { clearTimeout(held.timer); press.current = null; }
    },
    onPointerUp: () => { if (press.current && !press.current.fired) clearTimeout(press.current.timer); },
    onPointerCancel: () => { clearTimeout(press.current?.timer); press.current = null; },
    onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => { if (e.pointerType === "mouse") show(false); },
    onPointerLeave: (e: ReactPointerEvent<HTMLElement>) => { if (e.pointerType === "mouse") setTip(false); },
    onContextMenu: (e: React.MouseEvent) => { if (press.current) e.preventDefault(); },
  };
  const common = {
    ...handlers,
    "data-testid": "message-delivery",
    // The engine's own state, exactly; a message from before delivery states says only whether it was acknowledged.
    "data-delivery": delivery ?? (acked ? "acked" : "unacked"),
    "aria-describedby": tip ? tipId : undefined,
    // A failed message's mark sends it again: a tap lands 29px around its 13px glyph, 45px on a phone or a touch screen
    // (as the ⓘ, RoundRetry).
    className: `relative inline-flex items-center ${ink} ${failed ? "cursor-pointer rounded-full focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-current before:absolute before:-inset-2 touch:before:-inset-4 before:content-['']" : ""}`,
  };

  return (
    <span className="relative inline-flex">
      {failed ? (
        <button type="button" {...common} aria-label={full ?? words.retry}
          onFocus={() => show(false)} onBlur={() => setTip(false)}
          onClick={() => {
            // A press held long enough to read the line is not a request to send.
            const held = press.current?.fired;
            press.current = null;
            if (held) return;
            setTip(false);
            void Promise.resolve(onRetry!()).catch(() => show(true));
          }}>
          <DeliveryIcon shape={shape} cutout={onPicture ? "#0b141a" : undefined} />
        </button>
      ) : (
        // Focusable, and its line its description at all times: a keyboard or a screen reader learns why it waits
        // (a DHT-only chat, what to change) as a hover does.
        <span role="img" {...common} aria-label={label} aria-describedby={line === label ? undefined : lineId}
          tabIndex={0} onFocus={() => show(false)} onBlur={() => setTip(false)}
          className={`${common.className} rounded-full focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-current`}
          onClick={(e) => { e.stopPropagation(); if (press.current?.fired) { press.current = null; return; } press.current = null; show(true); }}>
          <DeliveryIcon shape={shape} cutout={onPicture ? "#0b141a" : undefined} />
        </span>
      )}
      {!failed && <span id={lineId} hidden>{line}</span>}
      {tip && (
        <span role="tooltip" id={tipId} data-testid="message-delivery-tip"
          className="absolute bottom-full end-0 mb-1.5 z-20 w-max max-w-[15rem] whitespace-normal rounded-md border border-border bg-surface-alt px-2 py-1 text-start text-[11.5px] leading-snug text-text-primary shadow-lg pointer-events-none animate-fade-in">
          {line}
        </span>
      )}
    </span>
  );
}
