import { useLayoutEffect, type RefObject } from "react";
import { safeAreaInsets } from "./useFloatingBox";

/**
 * Keeps `--sheet-room` on a composer popover (`>= 768px`) equal to the room between its bottom edge (above the
 * message field) and the top safe area, updating when either the window or the mobile `visualViewport` resizes or
 * scrolls, and keeping a focused field inside the sheet scrolled into view when the keyboard shrinks it.
 */
export function useSheetRoom(ref: RefObject<HTMLElement | null>, active = true) {
  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    let frame = 0;
    const fit = () => {
      const top = safeAreaInsets().top + 8;
      const room = Math.max(0, Math.floor(el.getBoundingClientRect().bottom - top));
      el.style.setProperty("--sheet-room", `${room}px`);
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && el.contains(focused) && focused.matches("input, textarea, select")) {
        const sheetBox = el.getBoundingClientRect();
        const fieldBox = focused.getBoundingClientRect();
        if (fieldBox.top < sheetBox.top || fieldBox.bottom > sheetBox.bottom) {
          focused.scrollIntoView?.({ block: "nearest" });
        }
      }
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    };
    fit();
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
    };
  }, [ref, active]);
}
