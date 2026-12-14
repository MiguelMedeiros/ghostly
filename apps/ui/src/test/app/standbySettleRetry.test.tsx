// covers: devices.standby-screen
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { HandoffView } from "@ghostly/browser/devices/handoff";
import { DeviceStandby } from "../../components/DeviceStandby";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Try again on a device that took the profile and could not check which device is active (WISP 06 § The handoff, the
 * settle wait): the keyboard focus goes to the move once the check runs again, not to the page; a refusal is said; a
 * second press while the engine answers asks nothing more.
 */

const DESKTOP = "D".repeat(43), PHONE = "P".repeat(43);
const standbySet: DeviceSetView = {
  state: "standby",
  devices: [
    { key: DESKTOP, name: "MacBook", slot: 0, self: false, active: true, status: "live" },
    { key: PHONE, name: "iPhone", slot: 1, self: true, active: false },
  ],
};
const failed: HandoffView = { role: "taker", device: "MacBook", key: DESKTOP, step: "failed", bytes: 0, total: 0, failure: "settle" };

function settleFailed(settle: () => unknown) {
  let handoff: HandoffView | null = failed;
  let calls = 0;
  fakeEngine.on("deviceSet", () => standbySet).on("deviceTakeoverInfo", () => ({ offered: false }))
    .on("deviceHandoffView", () => handoff)
    .on("deviceHandoffSettle", async () => {
      calls += 1;
      const next = await settle();
      handoff = next as HandoffView | null;
      return handoff;
    });
  const rendered = renderApp(<DeviceStandby gate={{ state: "taking", activeDevice: "MacBook" }} />);
  return { ...rendered, calls: () => calls };
}

describe("Try again after a settle that failed", () => {
  it("pressed from the keyboard: its button goes, and the focus lands on the move's steps, not on the page", async () => {
    const { user, calls } = settleFailed(() => ({ ...failed, step: "settling", failure: undefined }));
    const retry = await screen.findByTestId("handoff-settle-retry");
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTestId("handoff-progress")).toHaveAttribute("data-step", "settling"), { timeout: 3_000 });
    expect(screen.queryByTestId("handoff-settle-retry")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("handoff-progress")).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(within(screen.getByTestId("handoff-standby")).getByTestId("handoff-progress")).toBe(document.activeElement);
    expect(calls()).toBe(1);
  });

  it("refused by the engine: the refusal is said once, in an alert under the button, which keeps the focus", async () => {
    const { user } = settleFailed(() => { throw new Error("handoff-refused: This device is not taking the profile."); });
    const retry = await screen.findByTestId("handoff-settle-retry");
    retry.focus();
    await user.keyboard("{Enter}");
    const notice = await screen.findByTestId("handoff-settle-error");
    expect(notice).toHaveAttribute("role", "alert");
    expect(notice).toHaveTextContent("This device is not taking the profile");
    // One alert says it: the move's own line (the settle failure) is not read out again with it.
    expect(screen.getAllByRole("alert").filter((alert) => alert.textContent?.includes("This device is not taking the profile"))).toHaveLength(1);
    expect(screen.getAllByRole("alert").filter((alert) => alert.textContent?.includes("Can't check which device is active"))).toHaveLength(1);
    // The engine's line behind the ⓘ, not in the title.
    expect(screen.getByTestId("handoff-settle-error-title")).not.toHaveTextContent("handoff-refused");
    expect(retry).toHaveFocus();
    await waitFor(() => expect(retry).not.toHaveAttribute("aria-disabled"));
  });

  it("pressed twice while the engine answers: one check, and the button says it waits without losing the focus", async () => {
    let answer: (view: HandoffView) => void = () => {};
    const { user, calls } = settleFailed(() => new Promise<HandoffView>((resolve) => { answer = resolve; }));
    const retry = await screen.findByTestId("handoff-settle-retry");
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"));
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).not.toBeDisabled();
    await user.keyboard("{Enter}");
    await user.click(retry);
    expect(retry).toHaveFocus();
    await waitFor(() => expect(calls()).toBe(1));
    answer({ ...failed, step: "settling", failure: undefined });
    await waitFor(() => expect(screen.getByTestId("handoff-progress")).toHaveAttribute("data-step", "settling"), { timeout: 3_000 });
    expect(calls()).toBe(1);
  });
});
