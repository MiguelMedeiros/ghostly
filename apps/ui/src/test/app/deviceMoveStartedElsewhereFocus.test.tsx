// covers: devices.screens
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { HandoffView } from "@ghostly/browser/devices/handoff";
import { DevicesSection } from "../../components/devices/DevicesSection";
import { DEVICE_SET_EVERY_MS } from "../../lib/devices";
import { renderApp } from "../render";

/*
 * A move the other device starts with Use here (WISP 06 § Handoff progress, "on both devices"): on the active device the
 * section shows its steps, and Move to and this device's ⋮ go. The keyboard focus that was on one of them goes to the
 * move's steps, not to the page; focus anywhere else stays where the person left it.
 */

const DESKTOP = "D".repeat(43), PHONE = "P".repeat(43);
const set = (): DeviceSetView => ({
  state: "active",
  devices: [
    { key: DESKTOP, name: "MacBook", slot: 0, self: true, active: true },
    { key: PHONE, name: "iPhone", slot: 1, self: false, active: false, status: "live" },
  ],
});
/** What the engine says once the iPhone pressed Use here. */
const started: HandoffView = { role: "giver", device: "iPhone", key: PHONE, step: "authorizing", bytes: 0, total: 0 };

/** The section with nothing under way, a field of another section beside it, and the switch the other device presses. */
async function shown() {
  const app = renderApp(<><input aria-label="Display name" /><DevicesSection /></>);
  let handoff: HandoffView | null = null;
  app.engine.on("deviceSet", () => set());
  app.engine.on("deviceHandoffView", () => handoff);
  const [self, phone] = await screen.findAllByTestId("device-row");
  // The section reads the move again on its next poll: that poll, now, not 3 s of the test's time later.
  const useHere = async () => {
    handoff = started;
    await act(() => vi.advanceTimersByTimeAsync(DEVICE_SET_EVERY_MS));
  };
  return { self, phone, useHere };
}

describe("Profile, Devices: a move the other device started", () => {
  // The polls' intervals only: the rest of the page, and the test's own waits, keep the real clock.
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("the keyboard on Move to iPhone: once the move's steps show, the focus is on them, not on the page", async () => {
    const { phone, useHere } = await shown();
    within(phone).getByTestId("device-move").focus();
    await useHere();
    const running = await screen.findByTestId("handoff-running", {}, { timeout: 5_000 });
    expect(screen.queryByTestId("device-move")).toBeNull();
    await waitFor(() => expect(running).toHaveFocus());
  });

  it("the keyboard on this device's own ⋮: once the move's steps show, the focus is on them, not on the page", async () => {
    const { self, useHere } = await shown();
    within(self).getByTestId("device-menu-self").focus();
    await useHere();
    const running = await screen.findByTestId("handoff-running", {}, { timeout: 5_000 });
    // No Rename while a move runs: the ⋮ holds nothing else on this device's own row.
    expect(screen.queryByTestId("device-menu-self")).toBeNull();
    await waitFor(() => expect(running).toHaveFocus());
  });

  it("the focus on a field elsewhere on the page stays there", async () => {
    const { useHere } = await shown();
    const field = screen.getByRole("textbox", { name: "Display name" });
    field.focus();
    await useHere();
    const running = await screen.findByTestId("handoff-running", {}, { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(running).not.toHaveFocus();
    expect(field).toHaveFocus();
  });

  it("the focus on a row that stays (the iPhone's ⋮, Check connection) stays there", async () => {
    const { phone, useHere } = await shown();
    const menu = within(phone).getByTestId("device-menu");
    menu.focus();
    await useHere();
    await screen.findByTestId("handoff-running", {}, { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(menu).toHaveFocus();
  });
});
