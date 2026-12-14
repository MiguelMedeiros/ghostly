import { useRef, type HTMLAttributes, type ReactNode, type RefObject } from "react";
import { useTabTrap } from "../hooks/useDismiss";
import { useIsMobile } from "../hooks/useIsMobile";
import { useSheetRoom } from "../hooks/useSheetRoom";
import "./composer-sheet.css";

/**
 * The box a chat's composer opens over the message input to choose among cards: the payment picker
 * (PaymentComposer.tsx: the wallet's cards) and the identity picker (identities/ComposerIdentities.tsx: ID cards).
 * On a phone it is a bottom sheet over a backdrop, the screen's whole width (index.css's `.sheet`); on a desktop it
 * never runs past the chat's column, however narrow the chat list leaves it. Both pickers
 * share this shell, its head, the hint under the deck and the primary action, so they look and fit alike.
 */
export function ComposerSheet({ ref, className = "", children, ...props }: HTMLAttributes<HTMLDivElement> & { ref?: RefObject<HTMLDivElement | null> }) {
  const own = useRef<HTMLDivElement>(null);
  const box = ref ?? own;
  // A phone's sheet covers the chat with its backdrop, as a dialog does: Tab and Shift+Tab go round its own controls.
  // They went on to the chat under it (its Back, its messages, the composer's buttons), the sheet still open.
  useTabTrap(box, useIsMobile());
  useSheetRoom(box);
  return (<>
    <div className="sheet-backdrop" />
    <div ref={box} {...props}
      className={`composer-sheet sheet sheet-padded absolute bottom-full start-0 mb-2 z-50 animate-fade-in w-[400px] max-w-[min(100%,calc(100vw-1.5rem))] max-md:max-w-none bg-panel-header border border-border rounded-2xl shadow-2xl p-3 ${className}`}>
      {children}
    </div>
  </>);
}

/** The sheet's title and whom the chat is with; `before` is a button that goes back a step. */
export function ComposerSheetHead({ title, who, titleId, before }: { title: ReactNode; who: ReactNode; titleId?: string; before?: ReactNode }) {
  return (
    <div className="composer-sheet-head">
      {before}
      <span id={titleId} className="composer-sheet-title">{title}</span>
      <span className="composer-sheet-who">{who}</span>
    </div>
  );
}

/** The arrow of an action that goes on to the chosen card: mirrored where the app reads right to left, to point on. */
export const ForwardArrow = () => <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" className="rtl:-scale-x-100"><path d="M3 8h10M9 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>;
