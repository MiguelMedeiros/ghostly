import { act, screen } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OpenFailureNotice } from "../../components/OpenFailureNotice";
import { StoppedInBackgroundBanner } from "../../components/StoppedInBackgroundBanner";
import { reportOpenFailure } from "../../lib/openFailure";
import { renderApp } from "../render";

// covers: app.accessibility

/*
 * A notice closed with its × from the keyboard takes itself out with the focus in it. Chrome, Firefox and WebKit then
 * leave the focus on the page's body, and the next Tab starts from the top: the focus goes on to what Tab reaches next
 * after Android's stopped-in-background banner (as the update banner's Later), and back to what had it when the
 * link-failure card came (as the floating card's ×).
 */

const stopped = vi.hoisted(() => {
  let on = true;
  const listeners = new Set<() => void>();
  return {
    set(next: boolean) { on = next; for (const listener of listeners) listener(); },
    get: () => on,
    on(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
});
vi.mock("../../lib/stayConnected", async (actual) => ({
  ...await actual<typeof import("../../lib/stayConnected")>(),
  useStoppedInBackground: () => useSyncExternalStore(stopped.on, stopped.get),
  dismissStoppedInBackground: () => stopped.set(false),
}));
vi.mock("../../desktop/androidCameraRefusal", () => ({ openAppSettings: async () => {} }));
const touch = vi.hoisted(() => ({ only: false }));
vi.mock("../../lib/touchOnly", async (actual) => ({ ...await actual<typeof import("../../lib/touchOnly")>(), touchOnly: () => touch.only }));
beforeEach(() => { touch.only = false; });

describe("a notice's × from the keyboard", () => {
  it("Android's stopped-in-background banner hands the focus on to what comes next, not to the page", async () => {
    stopped.set(true);
    const { user } = renderApp(<><StoppedInBackgroundBanner /><input type="search" aria-label="Search" /></>);
    screen.getByTestId("stopped-in-background-dismiss").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("stopped-in-background-banner")).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search" })).toHaveFocus();
  });

  it("Android's stopped-in-background banner: Open settings hands the focus on as well", async () => {
    stopped.set(true);
    const { user } = renderApp(<><StoppedInBackgroundBanner /><input type="search" aria-label="Search" /></>);
    screen.getByTestId("stopped-in-background-settings").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("stopped-in-background-banner")).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search" })).toHaveFocus();
  });

  it("the link-failure card gives the focus back to the link that would not open", async () => {
    const { user } = renderApp(<><a href="intent://x">The link</a><OpenFailureNotice /></>);
    const link = screen.getByRole("link", { name: "The link" });
    link.focus();
    act(() => reportOpenFailure(new Error("Not a web link")));
    screen.getByTestId("open-failure-close").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("open-failure")).toBeNull();
    expect(link).toHaveFocus();
  });

  it("Android's stopped-in-background banner with nothing after it: the focus goes to the last control before it", async () => {
    stopped.set(true);
    const { user } = renderApp(<><button type="button">Before</button><StoppedInBackgroundBanner /></>);
    screen.getByTestId("stopped-in-background-dismiss").focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Before" })).toHaveFocus();
  });

  it("Android's stopped-in-background banner tapped on a touch screen passes over a field: the keyboard would come up", async () => {
    touch.only = true;
    stopped.set(true);
    const { user } = renderApp(<><StoppedInBackgroundBanner /><input type="search" aria-label="Search" /><button type="button">Tasks</button></>);
    await user.click(screen.getByTestId("stopped-in-background-dismiss"));
    expect(screen.queryByTestId("stopped-in-background-banner")).toBeNull();
    expect(screen.getByRole("button", { name: "Tasks" })).toHaveFocus();
  });

  it("the link-failure card going by itself leaves the focus where the person took it", () => {
    vi.useFakeTimers();
    try {
      renderApp(<><a href="intent://x">The link</a><button type="button">Elsewhere</button><OpenFailureNotice /></>);
      screen.getByRole("link", { name: "The link" }).focus();
      act(() => reportOpenFailure(new Error("Not a web link")));
      const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
      elsewhere.focus();
      act(() => { vi.advanceTimersByTime(8_000); });
      expect(screen.queryByTestId("open-failure")).toBeNull();
      expect(elsewhere).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the link-failure card on a touch screen leaves a field it came over alone: the keyboard would come up", async () => {
    touch.only = true;
    const { user } = renderApp(<><input aria-label="Message" /><OpenFailureNotice /></>);
    screen.getByRole("textbox", { name: "Message" }).focus();
    act(() => reportOpenFailure(new Error("Not a web link")));
    screen.getByTestId("open-failure-close").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("open-failure")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
});
