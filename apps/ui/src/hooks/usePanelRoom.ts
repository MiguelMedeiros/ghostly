import { useLayoutEffect, type RefObject } from "react";
import { safeAreaInsets } from "./useFloatingBox";

/**
 * Sets `--panel-room` on a header popover dialog to the visible height left below its top edge, keeping clear of an
 * uncovered bottom safe-area inset when the keyboard is down and shrinking above `visualViewport.height` when the
 * mobile keyboard opens.
 */
export function usePanelRoom(ref: RefObject<HTMLElement | null>, open: boolean) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const details = el.parentElement instanceof HTMLDetailsElement ? el.parentElement : null;
    if (!open && !details) return;
    let frame = 0;
    const fit = () => {
      if (details ? !details.open : !open) return;
      const top = el.getBoundingClientRect().top;
      const vh = window.visualViewport?.height ?? window.innerHeight;
      const covered = Math.max(0, window.innerHeight - vh);
      const bottomInset = Math.max(0, safeAreaInsets().bottom - covered);
      const room = Math.max(0, Math.floor(vh - bottomInset - top - 8));
      el.style.setProperty("--panel-room", `${room}px`);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    };
    fit();
    frame = requestAnimationFrame(fit);
    details?.addEventListener("toggle", schedule);
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      details?.removeEventListener("toggle", schedule);
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
    };
  }, [ref, open]);
}
