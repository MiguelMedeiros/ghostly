// covers: devices.takeover
import { describe, expect, it, vi } from "vitest";
import { configure, screen, waitFor } from "@testing-library/react";
import { TakeoverDialog } from "../../components/devices/TakeoverDialog";
import type { TakeoverOutcome } from "../../lib/takeoverOutcome";
import { renderApp } from "../render";

/*
 * What a forced Take over that did not make this device the active one says (WISP 06 § Forced takeover): the race line
 * only when this device wrote its turn and went back to what it was; a turn it could not read (nothing written) says
 * so and offers Try again; a closed address says something else closed the device set.
 */
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

/** happy-dom has no <dialog> modal; the dialog only needs to open. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const RACE = "Another device took over at the same moment.";
const CANNOT_CHECK = "Can't check which device is active";
const CLOSED = "Something else closed your device set.";

/** A restored copy: no password, no name to type, no Lost or stolen? question. */
async function takeOver(outcome: TakeoverOutcome) {
  const rendered = renderApp(<TakeoverDialog password={false} restored onClose={() => {}} />);
  rendered.engine.on("deviceTakeover", () => outcome);
  await rendered.user.click(screen.getByTestId("takeover-go"));
  return { ...rendered, notice: await screen.findByTestId("takeover-error") };
}

describe("a forced Take over that did not start", () => {
  it.each<[string, TakeoverOutcome]>([
    ["a turn read with no good answer", { kind: "show", screen: "cannot-check", result: "unreachable" }],
    ["a replaced device's stay on a turn it could not read", { kind: "stay", result: "unreachable" }],
  ])("%s: can't check which device is active, with Try again", async (_, outcome) => {
    const { user, engine, notice } = await takeOver(outcome);
    expect(notice).toHaveTextContent(CANNOT_CHECK);
    expect(notice).toHaveTextContent("Check your connection.");
    expect(notice).not.toHaveTextContent(RACE);
    expect(screen.getByTestId("takeover-go")).toHaveTextContent("Try again");
    await user.click(screen.getByTestId("takeover-go"));
    await waitFor(() => expect(engine.callsTo("deviceTakeover")).toHaveLength(2));
  });

  it.each<[string, TakeoverOutcome]>([
    ["a closed address", { kind: "show", screen: "cannot-check", result: "closed" }],
    ["an address that takes no further record", { kind: "show", screen: "cannot-check", result: "none", exhausted: true }],
    ["a replaced device at a closed address", { kind: "stay", result: "unreachable", exhausted: true }],
    ["a tombstone that keeps it waiting", { kind: "gated", state: "moving", result: "tombstone" }],
  ])("%s: something else closed the device set", async (_, outcome) => {
    const { notice } = await takeOver(outcome);
    expect(notice).toHaveTextContent(CLOSED);
    expect(notice).not.toHaveTextContent(RACE);
    expect(screen.getByTestId("takeover-go")).toHaveTextContent("Take over");
  });

  it("a tombstone that removed it: this device was removed", async () => {
    const { notice } = await takeOver({ kind: "gated", state: "removed", result: "tombstone" });
    expect(notice).toHaveTextContent("This device was removed");
    expect(notice).not.toHaveTextContent(RACE);
  });

  it.each<[string, TakeoverOutcome]>([
    ["standby", { kind: "gated", state: "standby", result: "other" }],
    ["superseded", { kind: "gated", state: "superseded", result: "other" }],
  ])("a takeover that wrote and lost (back to %s): the race line, and only it", async (_, outcome) => {
    const { notice } = await takeOver(outcome);
    expect(notice).toHaveTextContent(RACE);
    expect(notice).not.toHaveTextContent(CANNOT_CHECK);
    expect(notice).not.toHaveTextContent(CLOSED);
    expect(screen.getByTestId("takeover-go")).toHaveTextContent("Take over");
  });
});
