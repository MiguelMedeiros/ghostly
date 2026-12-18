import { screen } from "@testing-library/react";
import { useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppNavigation } from "../../hooks/useAppNavigation";
import { openLayer, traversing } from "../../lib/layerHistory";
import { NAV_KEY } from "../../lib/navigation";
import { renderApp } from "../render";

// covers: app.navigation.back

/*
 * A move of the app's own that goes back waits for the browser's popstate, for at most 1.5 s: a Back that never
 * lands (nothing that far back) is given up on. That wait is counted on a clock that only goes forward. Counted on the
 * wall clock, one set back meanwhile (a laptop's clock put right by the network as it wakes, an hour off after
 * Windows on the same machine) held every move of the app's, and every dialog's own history entry, for the whole step.
 */
const HOUR = 3_600_000;
let wall = 0;
let mono = 0;

beforeEach(() => {
  wall = 0;
  mono = 0;
  const realNow = Date.now.bind(Date);
  const realPerf = performance.now.bind(performance);
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + wall);
  vi.spyOn(performance, "now").mockImplementation(() => realPerf() + mono);
});
afterEach(() => vi.restoreAllMocks());

/** Two seconds go by, and the wall clock is set back an hour meanwhile. */
const clockSetBack = () => {
  mono += 2_000;
  wall += 2_000 - HOUR;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a traversal of the app's own that never landed, then the clock set back", () => {
  it("no longer holds the next move", async () => {
    function Harness() {
      const nav = useAppNavigation();
      return (
        <>
          <p data-testid="where">{useLocation().pathname}</p>
          <button onClick={() => nav.up()}>Up</button>
          <button onClick={() => nav.place("/wallet")}>Wallets</button>
        </>
      );
    }
    // Settings over home, as its own first entry: its Back goes back one entry, which is not there.
    const { user } = renderApp(<Harness />, { route: { pathname: "/settings", state: { [NAV_KEY]: { below: [], up: false } } } });
    await user.click(screen.getByRole("button", { name: "Up" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/settings");
    clockSetBack();
    await user.click(screen.getByRole("button", { name: "Wallets" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/wallet");
  });

  it("no longer holds the entry of a dialog opened next", async () => {
    traversing();
    clockSetBack();
    const close = openLayer(() => {});
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((history.state as Record<string, unknown> | null)?.ghostlyLayer, "Back closes the dialog").toBe(1);
    close();
  });
});
