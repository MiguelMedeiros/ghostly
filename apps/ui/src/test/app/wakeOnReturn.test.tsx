import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, screen } from "@testing-library/react";
import type { LinkView } from "@ghostly/browser/shared/types";
import { engine } from "@ghostly/browser/platform/engine";
import { ChatConnection } from "../../components/ChatConnection";
import { SLEPT_LATE_MS, WAKE_TICK_MS, useWakeOnReturn } from "../../hooks/useWakeOnReturn";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.paired.reconnect

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const wakes = (call: { mock: { calls: unknown[][] } }) => call.mock.calls.filter(([method]) => method === "wake");

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

describe("Back from a sleep the window says nothing about", () => {
  it("wakes the engine when its timer fires far later than set, with no focus or visibility event", () => {
    const call = vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
    renderHook(() => useWakeOnReturn());
    // Awake: the ticks come on time, and nothing is asked of the engine.
    act(() => { vi.advanceTimersByTime(WAKE_TICK_MS * 6); });
    expect(wakes(call)).toHaveLength(0);
    // A sleep: the clock moves on while no timer runs, then the next tick fires minutes late.
    vi.setSystemTime(Date.now() + 180_000);
    act(() => { vi.advanceTimersByTime(WAKE_TICK_MS); });
    expect(wakes(call)).toHaveLength(1);
  });

  it("does not wake on a tick only a little late (a busy page), nor twice for a focus that came with the wake", () => {
    const call = vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
    renderHook(() => useWakeOnReturn());
    vi.setSystemTime(Date.now() + SLEPT_LATE_MS / 2);
    act(() => { vi.advanceTimersByTime(WAKE_TICK_MS); });
    expect(wakes(call)).toHaveLength(0);
    // An unlock gives a focus at the wake, a second before the late tick: one wake, not two.
    vi.setSystemTime(Date.now() + 180_000);
    act(() => { vi.advanceTimersByTime(WAKE_TICK_MS - 1_000); });
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(wakes(call)).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(wakes(call)).toHaveLength(1);
  });

  it("wakes on a late tick after the clock was set back since the last wake", () => {
    const call = vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
    setVisibility("visible");
    renderHook(() => useWakeOnReturn());
    vi.setSystemTime(Date.now() + 10_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(wakes(call)).toHaveLength(1);
    // The device's clock goes back an hour (a time sync, a person fixing it), then the laptop sleeps three minutes.
    vi.setSystemTime(Date.now() - 60 * 60_000);
    act(() => { vi.advanceTimersByTime(WAKE_TICK_MS); });
    vi.setSystemTime(Date.now() + 180_000);
    act(() => { vi.advanceTimersByTime(WAKE_TICK_MS); });
    expect(wakes(call)).toEqual([["wake"], ["wake", { returned: true }]]);
  });
});

describe("Switching to another app and back", () => {
  it("wakes with network reset right away even after a 2-second switch, while plain focus stays debounced", () => {
    const call = vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
    setVisibility("visible");
    renderHook(() => useWakeOnReturn());

    // Initial focus wakes plainly, and a second focus 2 s later without hiding is debounced.
    vi.setSystemTime(Date.now() + 10_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(wakes(call)).toEqual([["wake"]]);
    vi.setSystemTime(Date.now() + 2_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(wakes(call)).toHaveLength(1);

    // Switching to another app for 2 s and coming back bypasses the focus debounce and marks a foreground return once.
    setVisibility("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    vi.setSystemTime(Date.now() + 2_000);
    setVisibility("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new PageTransitionEvent("pageshow"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(wakes(call)).toEqual([["wake"], ["wake", { returned: true }]]);

    // Back from the browser's page cache (pagehide -> pageshow) marks a foreground return once, while online marks a network change.
    act(() => { window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })); });
    vi.setSystemTime(Date.now() + 1_500);
    act(() => { window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(wakes(call)).toEqual([["wake"], ["wake", { returned: true }], ["wake", { returned: true }], ["wake", { network: true }]]);
  });

  it("wakes on a focus after the clock was set back, and still skips a second focus a second later", () => {
    const call = vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
    setVisibility("visible");
    renderHook(() => useWakeOnReturn());
    vi.setSystemTime(Date.now() + 10_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(wakes(call)).toHaveLength(1);
    // The clock goes back an hour: the last wake is dated after now, and the next focus is not held for the hour.
    vi.setSystemTime(Date.now() - 60 * 60_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(wakes(call)).toHaveLength(2);
    vi.setSystemTime(Date.now() + 1_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(wakes(call)).toHaveLength(2);
  });

  it("marks a return from the page cache after the clock was set back", () => {
    const call = vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
    setVisibility("visible");
    renderHook(() => useWakeOnReturn());
    vi.setSystemTime(Date.now() + 10_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    vi.setSystemTime(Date.now() - 60 * 60_000);
    // Back from the page cache. jsdom drops `persisted` from the event's init: it is set as a browser sets it.
    const shown = new PageTransitionEvent("pageshow", { persisted: true });
    Object.defineProperty(shown, "persisted", { value: true });
    act(() => { window.dispatchEvent(shown); });
    expect(wakes(call)).toEqual([["wake"], ["wake", { returned: true }]]);
  });

  it("clears a background Load failed warning in the chat header and reconnects on return with zero clicks", async () => {
    function Harness() {
      useWakeOnReturn();
      return <ChatConnection peerKey="peer" />;
    }
    type Pairing = NonNullable<LinkView["pairing"]>;
    setVisibility("visible");
    const view = renderApp(<Harness />);
    const base: Partial<LinkView> = {
      availableTransports: ["webrtc/1", "iroh/1"],
      peerParticipationKey: "saved",
      peerOnline: true,
    };

    // Live in the open chat, with a recent focus just before the user switches to another app.
    act(() => {
      view.engine.update({ links: [linkView({ ...base, dataLink: "open", pairing: { status: "ready", transport: "webrtc/1", peerKey: "peer" } as Pairing })] });
      vi.setSystemTime(Date.now() + 10_000);
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getByTestId("connection-options").dataset.state).toBe("connected");

    // Hidden for 2 s: WebKit aborts background fetches with Load failed and drops the session.
    setVisibility("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      view.engine.update({
        links: [linkView({
          ...base,
          dataLink: "idle",
          discoveryError: "Could not read discovery: TypeError: Load failed",
          pairing: { status: "error", peerKey: "peer", error: "Could not publish connection details: Publish failed on every relay: TypeError: Load failed. Retrying." } as Pairing,
        })],
      });
    });
    expect(screen.getByTestId("connection-options").dataset.state).toBe("failure");

    // When wake({ returned: true }) arrives, the engine clears the background error and dials the open chat live.
    view.engine.on("wake", (params) => {
      if ((params as { returned?: boolean } | undefined)?.returned) {
        view.engine.update({ links: [linkView({ ...base, dataLink: "connecting", pairing: { status: "connecting", peerKey: "peer" } as Pairing })] });
        queueMicrotask(() => {
          view.engine.update({ links: [linkView({ ...base, dataLink: "open", pairing: { status: "ready", transport: "webrtc/1", peerKey: "peer" } as Pairing })] });
        });
      }
    });

    // User switches back 2 s later (< 5 s after focus), without clicking the header or Reconnect.
    vi.setSystemTime(Date.now() + 2_000);
    setVisibility("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });

    expect(view.engine.callsTo("wake")).toContainEqual({ returned: true });
    expect(view.engine.callsTo("connect")).toEqual([]);
    expect(screen.getByTestId("connection-options").dataset.state).toBe("connected");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
