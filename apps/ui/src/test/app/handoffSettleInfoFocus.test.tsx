// covers: devices.screens, devices.standby-screen
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { HandoffView } from "@ghostly/browser/devices/handoff";
import { HandoffProgress } from "../../components/devices/Handoff";
import { DeviceStandby } from "../../components/DeviceStandby";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * The ⓘ beside a move's last step (Finishing, the settle wait) goes with that step. When the wait ends with the keyboard
 * focus on it, the focus goes to what comes next (Try again on a standby), else to the move's words, not to the page;
 * a focus that is elsewhere (another button, an open dialog, the page) is left where it is.
 */

const DESKTOP = "D".repeat(43), PHONE = "P".repeat(43);
const view = (patch: Partial<HandoffView>): HandoffView => ({ role: "taker", device: "MacBook", key: DESKTOP, step: "settling", bytes: 0, total: 0, ...patch });

function progress(patch: Partial<HandoffView>) {
  return (
    <>
      <HandoffProgress view={view(patch)} onCancel={() => {}} />
      <button type="button" data-testid="elsewhere">Elsewhere</button>
      <div role="dialog" aria-modal="true" aria-label="A dialog"><button type="button" data-testid="in-dialog">OK</button></div>
    </>
  );
}

describe("the settle wait's ⓘ, gone with the keyboard focus on it", () => {
  for (const role of ["taker", "giver"] as const) {
    for (const failure of ["settle", "dropped", "turn"] as const) {
      it(`${role}, the wait failed (${failure}): the focus goes to the move's words, not to the page`, () => {
        const { rerender } = renderApp(progress({ role, step: "settling" }));
        screen.getByTestId("handoff-settle-info").focus();
        expect(screen.getByTestId("handoff-settle-info")).toHaveFocus();
        rerender(progress({ role, step: "failed", failure }));
        expect(screen.queryByTestId("handoff-settle-info")).toBeNull();
        expect(screen.getByTestId("handoff-progress")).toHaveAttribute("data-failure", failure);
        expect(document.activeElement).not.toBe(document.body);
        expect(screen.getByTestId("handoff-progress")).toHaveFocus();
      });
    }
  }

  it("opened, then the move is done: the focus goes to the move's words", async () => {
    const { rerender, user } = renderApp(progress({ step: "finishing" }));
    await user.click(screen.getByTestId("handoff-settle-info"));
    expect(screen.getByTestId("handoff-settle-text")).toBeInTheDocument();
    expect(screen.getByTestId("handoff-settle-info")).toHaveFocus();
    rerender(progress({ step: "done" }));
    expect(screen.getByTestId("handoff-progress")).toHaveFocus();
  });

  it("the step stays (Finishing after the wait): the focus stays on the ⓘ", () => {
    const { rerender } = renderApp(progress({ step: "settling" }));
    screen.getByTestId("handoff-settle-info").focus();
    rerender(progress({ step: "finishing" }));
    expect(screen.getByTestId("handoff-settle-info")).toHaveFocus();
  });
});

describe("the settle wait's ⓘ, gone with the keyboard focus elsewhere", () => {
  it("on another button: the focus stays there", () => {
    const { rerender } = renderApp(progress({ step: "settling" }));
    screen.getByTestId("elsewhere").focus();
    rerender(progress({ step: "failed", failure: "settle" }));
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });

  it("moved from the ⓘ to another button before the wait failed: the focus stays there", () => {
    const { rerender } = renderApp(progress({ role: "giver", step: "settling" }));
    screen.getByTestId("handoff-settle-info").focus();
    screen.getByTestId("elsewhere").focus();
    rerender(progress({ role: "giver", step: "failed", failure: "dropped" }));
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });

  it("in an open dialog: the focus stays in it", () => {
    const { rerender } = renderApp(progress({ step: "settling" }));
    screen.getByTestId("handoff-settle-info").focus();
    screen.getByTestId("in-dialog").focus();
    rerender(progress({ step: "failed", failure: "turn" }));
    expect(screen.getByTestId("in-dialog")).toHaveFocus();
  });

  it("a dialog that opens as the wait fails, with the focus on the ⓘ: the dialog keeps the focus it took", () => {
    const withDialog = (patch: Partial<HandoffView>, open: boolean) => (
      <>
        {open && <div role="dialog" aria-modal="true" aria-label="Opened"><button type="button" data-testid="opened" autoFocus>OK</button></div>}
        <HandoffProgress view={view(patch)} />
      </>
    );
    const { rerender } = renderApp(withDialog({ step: "settling" }, false));
    screen.getByTestId("handoff-settle-info").focus();
    rerender(withDialog({ step: "failed", failure: "settle" }, true));
    expect(screen.getByTestId("opened")).toHaveFocus();
  });

  it("on the page, never on the ⓘ: the focus is not moved", () => {
    const { rerender } = renderApp(progress({ step: "settling" }));
    expect(document.activeElement).toBe(document.body);
    rerender(progress({ step: "failed", failure: "settle" }));
    expect(document.activeElement).toBe(document.body);
  });

  it("left from the ⓘ to the page (a click beside it) before the wait failed: the focus is not moved", async () => {
    const { rerender } = renderApp(progress({ step: "settling" }));
    screen.getByTestId("handoff-settle-info").focus();
    screen.getByTestId("handoff-settle-info").blur();
    await Promise.resolve();
    expect(document.activeElement).toBe(document.body);
    rerender(progress({ step: "failed", failure: "settle" }));
    expect(document.activeElement).toBe(document.body);
  });
});

describe("on the standby screen", () => {
  const standbySet: DeviceSetView = {
    state: "standby",
    devices: [
      { key: DESKTOP, name: "MacBook", slot: 0, self: false, active: true, status: "live" },
      { key: PHONE, name: "iPhone", slot: 1, self: true, active: false },
    ],
  };

  function standby(gate: Parameters<typeof DeviceStandby>[0]["gate"], first: HandoffView) {
    let handoff: HandoffView | null = first;
    fakeEngine.on("deviceSet", () => standbySet).on("deviceTakeoverInfo", () => ({ offered: false })).on("deviceHandoffView", () => handoff);
    const rendered = renderApp(<DeviceStandby gate={gate} />);
    return { ...rendered, set: (next: HandoffView) => { handoff = next; } };
  }

  it("the settle wait failed with the focus on its ⓘ: the focus goes to Try again", async () => {
    const { set } = standby({ state: "taking", activeDevice: "MacBook" }, view({ step: "settling" }));
    const info = await screen.findByTestId("handoff-settle-info");
    info.focus();
    set(view({ step: "failed", failure: "settle" }));
    const retry = await screen.findByTestId("handoff-settle-retry", {}, { timeout: 3_000 });
    expect(screen.queryByTestId("handoff-settle-info")).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(retry).toHaveFocus();
  });

  it("a move that failed at its settle wait on a standby: the focus on the ⓘ goes to its Try again", async () => {
    const { set } = standby({ state: "standby", activeDevice: "MacBook" }, view({ step: "settling" }));
    (await screen.findByTestId("handoff-settle-info")).focus();
    set(view({ step: "failed", failure: "dropped" }));
    await waitFor(() => expect(screen.getByTestId("handoff-progress")).toHaveAttribute("data-step", "failed"), { timeout: 3_000 });
    expect(screen.getByTestId("handoff-use-here")).toHaveTextContent("Try again");
    expect(screen.getByTestId("handoff-use-here")).toHaveFocus();
  });

  it("the focus not on the ⓘ: Try again comes and the focus stays where it was", async () => {
    const { set } = standby({ state: "taking", activeDevice: "MacBook" }, view({ step: "settling" }));
    await screen.findByTestId("handoff-settle-info");
    expect(document.activeElement).toBe(document.body);
    set(view({ step: "failed", failure: "settle" }));
    await screen.findByTestId("handoff-settle-retry", {}, { timeout: 3_000 });
    expect(document.activeElement).toBe(document.body);
  });
});
