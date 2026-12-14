// covers: devices.screens

import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { HandoffView } from "@ghostly/browser/devices/handoff";
import { HandoffProgress } from "../../components/devices/Handoff";
import { DevicesSection } from "../../components/devices/DevicesSection";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * A move's progress is said from one status line there for the whole move (WISP 06 § Handoff progress): a status that
 * comes with its text is often not read, and each step's line was a new one, mounted with the step it named.
 */

const DESKTOP = "D".repeat(43), PHONE = "P".repeat(43);
const view = (patch: Partial<HandoffView>): HandoffView => ({ role: "taker", device: "MacBook", key: DESKTOP, step: "connecting", bytes: 0, total: 0, ...patch });
const progress = (patch: Partial<HandoffView>) => <HandoffProgress view={view(patch)} onCancel={() => {}} />;
const statuses = (root: ParentNode = document) => [...root.querySelectorAll("[role=status], [aria-live]")];

describe("the move's progress, said", () => {
  it("each next step is new words in the same status line, not a new line that comes with them", () => {
    const { rerender } = renderApp(progress({ step: "connecting" }));
    const said = screen.getByRole("status");
    expect(said.textContent).toBe("Connecting to MacBook");
    rerender(progress({ step: "authorizing" }));
    expect(screen.getByRole("status")).toBe(said);
    expect(said.textContent).toBe("Checking the password");
    rerender(progress({ step: "copying", bytes: 1, total: 4 }));
    expect(said.isConnected).toBe(true);
    expect(screen.getByRole("status")).toBe(said);
    expect(said.textContent).toBe("Copying files");
    // What is said is what is shown for the step now, and nothing in the steps is a live region of its own.
    expect(screen.getByTestId("handoff-line").textContent).toBe(said.textContent);
    expect(statuses(screen.getByRole("list"))).toEqual([]);
    expect(screen.getByRole("list").contains(said)).toBe(false);
  });

  it("the end is said from the same line, and the done line shown has no role of its own", () => {
    const { rerender } = renderApp(progress({ step: "settling" }));
    const said = screen.getByRole("status");
    rerender(progress({ step: "done" }));
    expect(screen.getByRole("status")).toBe(said);
    expect(said.textContent).toBe("This device is now active.");
    expect(screen.getByTestId("handoff-line")).not.toHaveAttribute("role");
    expect(statuses(screen.getByTestId("handoff-progress"))).toEqual([said]);
  });

  it("a failure is the alert alone: the status line says nothing more", () => {
    const { rerender } = renderApp(progress({ step: "copying", bytes: 1, total: 4 }));
    const said = screen.getByRole("status");
    rerender(progress({ step: "failed", failure: "password" }));
    expect(screen.getByRole("status")).toBe(said);
    expect(said.textContent).toBe("");
    expect(screen.getByRole("alert")).toHaveTextContent("Wrong password.");
  });
});

describe("the move under way in Profile, Devices", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it("is said from one status line, in no other live region, through its steps", async () => {
    const two: DeviceSetView = { state: "active", devices: [
      { key: DESKTOP, name: "MacBook", slot: 0, self: true, active: true },
      { key: PHONE, name: "iPhone", slot: 1, self: false, active: false, status: "live" },
    ] };
    let move: HandoffView = { role: "giver", device: "iPhone", key: PHONE, step: "connecting", bytes: 0, total: 0 };
    fakeEngine.on("deviceSet", () => two).on("deviceHandoffView", () => move);
    renderApp(<DevicesSection />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    const running = screen.getByTestId("handoff-running");
    const [said] = statuses(running);
    expect(statuses(running)).toEqual([said]);
    expect(said.parentElement?.closest("[role=status], [role=alert], [role=log], [aria-live]")).toBeNull();
    expect(said.textContent).toBe("Connecting to iPhone");
    move = { ...move, step: "copying", bytes: 10, total: 100 };
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(statuses(within(screen.getByTestId("handoff-running")).getByTestId("handoff-progress"))).toEqual([said]);
    expect(said.isConnected).toBe(true);
    expect(said.textContent).toBe("Copying files");
  });
});
