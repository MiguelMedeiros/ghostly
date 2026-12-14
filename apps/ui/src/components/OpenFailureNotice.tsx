import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../contexts/I18nContext";
import { onOpenFailure, openProblem } from "../lib/openFailure";
import type { Problem } from "../lib/problemText";
import { touchOnly } from "../lib/touchOnly";
import { Notice } from "./ui/Notice";

/** How long the card stays when nobody touches it. */
const SHOWN_MS = 8_000;

/**
 * A link that could not be opened, where its own place says nothing (lib/openFailure.ts): a floating card where the
 * toasts go, with what happened, what to do, and the reason behind the ⓘ. It goes by itself unless touched.
 */
export function OpenFailureNotice() {
  const { t } = useI18n();
  const [problem, setProblem] = useState<Problem | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hold = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };
  useEffect(() => onOpenFailure((error) => {
    hold();
    setProblem(openProblem(error, t));
    timer.current = setTimeout(() => { timer.current = null; setProblem(null); }, SHOWN_MS);
  }), [t]);
  useEffect(() => hold, []);
  // Closed with the focus on its ×, the card hands it back to what had it when the card came (the link that would not
  // open), as the floating card does, not to the page. On a touch screen a field would bring the keyboard up: there the
  // focus falls.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (problem && at instanceof HTMLElement && at !== document.body && !at.closest(".toast-card")) opener.current = at;
  }, [problem]);
  // The ref's cleanup runs while the card and its focused × are still there.
  const giveBack = useCallback((card: HTMLDivElement) => () => {
    if (!card.contains(document.activeElement)) return;
    const back = opener.current;
    if (back?.isConnected && !back.matches(":disabled") && !(touchOnly() && back.matches("input, textarea, select, [contenteditable=true]"))) back.focus({ preventScroll: true });
  }, []);
  return createPortal(
    <div className="toast-place" data-testid="open-failure-region">
      {problem && (
        <div ref={giveBack} onPointerDown={hold} onFocus={hold}
          className="toast-card pointer-events-auto flex items-start gap-2.5 w-full max-w-sm rounded-xl border border-border bg-sidebar-bg px-4 py-3 shadow-2xl animate-fade-in">
          <Notice problem={problem} testId="open-failure" className="min-w-0 flex-1 text-sm" />
          <button type="button" onClick={() => { hold(); setProblem(null); }} aria-label={t("common.close")} data-testid="open-failure-close"
            className="tap-target -me-1.5 -mt-1 max-md:ms-2 grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-lg text-lg leading-none text-text-muted hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
            ×
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}
