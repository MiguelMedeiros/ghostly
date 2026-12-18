import { useEffect } from "react";
import { sinceRepeat } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";

/** How often the page checks that its own clock did not jump (a sleep stops every timer). */
export const WAKE_TICK_MS = 5_000;
/** A tick this much later than set means the computer slept, even with no event from the window. */
export const SLEPT_LATE_MS = 30_000;

/**
 * Coming back to the window or tab after a while: a laptop that slept, an app left in the background.
 * Chats look for their contacts now, and a connection that dropped meanwhile is dialled again at once.
 * A sleep the window says nothing about (it kept the focus and stayed visible) shows as a tick that fires far
 * later than set: that is a return too.
 */
export function useWakeOnReturn(): void {
  useEffect(() => {
    let last = 0;
    // A last wake dated after now (the clock set back since) counts as long ago: the clock would hold the next one
    // for the whole step.
    const sinceLast = () => sinceRepeat(last, Date.now());
    let wasHidden = document.visibilityState === "hidden";
    const wakeReturned = () => {
      wasHidden = false;
      last = Date.now();
      void engine.call("wake", { returned: true }).catch(() => {});
    };
    const wake = () => {
      if (document.visibilityState !== "visible") return;
      if (wasHidden) { wakeReturned(); return; }
      if (sinceLast() < 5_000) return;
      last = Date.now();
      void engine.call("wake").catch(() => {});
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") { wasHidden = true; return; }
      wake();
    };
    const pageHide = () => { wasHidden = true; };
    const pageShow = (e: PageTransitionEvent) => {
      if (document.visibilityState !== "visible") return;
      if (wasHidden || (e.persisted && sinceLast() >= 1_000)) { wakeReturned(); return; }
      wake();
    };
    // Back online (another network, a VPN up or down): discovery forgets the relays that failed on the old one.
    const online = () => { if (document.visibilityState === "visible") wasHidden = false; last = Date.now(); void engine.call("wake", { network: true }).catch(() => {}); };
    let ticked = Date.now();
    const tick = setInterval(() => {
      const now = Date.now();
      if (now - ticked > WAKE_TICK_MS + SLEPT_LATE_MS && document.visibilityState === "visible" && sinceLast() >= 5_000) wakeReturned();
      ticked = now;
    }, WAKE_TICK_MS);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", pageShow);
    window.addEventListener("focus", wake);
    window.addEventListener("online", online);
    return () => {
      clearInterval(tick);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", pageShow);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", online);
    };
  }, []);
}
