import { screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readStatusCard, type TaskCard } from "@ghostly/core";
import { AccountBar } from "../../components/AccountBar";
import { MenuItem } from "../../components/Menu";
import { TasksButton } from "../../components/chat/TasksButton";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.menus

/**
 * The row a keyboard user is on in a menu shows a mark of 3:1 or more (WCAG 1.4.11), not only the hover tint: that
 * tint read 1.09:1 in Classic light and 1.2:1 in dark. The app's own ring (`.account-action:focus-visible`, index.css):
 * a 2px accent outline drawn inside the row, so a neighbour or the menu's edge never hides it. No `outline-none`: it
 * would take the ring away. Stylesheets are left out of these tests, so the classes are what is checked.
 */
const RING = ["focus-visible:outline-2", "focus-visible:-outline-offset-2", "focus-visible:outline-accent"];
const classes = (el: Element) => el.className.split(/\s+/);

function expectRing(row: Element) {
  expect(classes(row)).toEqual(expect.arrayContaining(["focus-visible:bg-surface-hover", ...RING]));
  expect(classes(row)).not.toContain("focus-visible:outline-none");
  expect(classes(row)).not.toContain("focus-visible:outline-hidden");
}

describe("a menu row's keyboard focus", () => {
  it("a menu's row (New ▾, a chat's, a group's and a message's ⋮) keeps its tint and adds the accent ring", () => {
    renderApp(<>
      <MenuItem testId="plain" onClick={() => {}}>Refresh</MenuItem>
      <MenuItem testId="hinted" hint="One person, with an invite" onClick={() => {}}>New chat</MenuItem>
      <MenuItem testId="danger" danger onClick={() => {}}>Delete chat</MenuItem>
      <MenuItem testId="toggle" checked={false} onClick={() => {}}>Mute</MenuItem>
    </>);
    for (const id of ["plain", "hinted", "danger", "toggle"]) expectRing(screen.getByTestId(id));
  });

  it("the Tasks button's rows (a task, the Finished toggle) have the same ring", async () => {
    const now = Date.now();
    const card = (extra: Record<string, unknown>) => readStatusCard({ kind: "task", id: "t1", title: "Ship the fix", status: "running", ...extra }) as TaskCard;
    const { user } = renderApp(<TasksButton rows={[
      { id: "m1", card: card({}), sender: "peer", timestamp: now },
      { id: "m2", card: card({ id: "t2", title: "Done one", status: "done" }), sender: "peer", timestamp: now - 1 },
    ]} />);
    await user.click(screen.getByTestId("chat-tasks"));
    const panel = screen.getByTestId("chat-tasks-panel");
    const rows = within(panel).getAllByTestId("chat-tasks-item");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expectRing(row);
    expectRing(within(panel).getByTestId("chat-tasks-finished-toggle"));
  });

  describe("the profile switcher", () => {
    beforeEach(() => { fakeEngine.features = { ...fakeEngine.features, profiles: true }; window.history.replaceState(null, "", "#/"); });
    afterEach(() => { fakeEngine.features = { ...fakeEngine.features, profiles: false }; });

    it("its rows keep their own inset accent ring with the tint", async () => {
      const { user } = renderApp(<Routes><Route path="*" element={<AccountBar />} /></Routes>);
      await user.click(screen.getByTestId("account-profile"));
      const menu = screen.getByRole("menu", { name: "Switch profile" });
      const rows = within(menu).getAllByRole("menuitem");
      expect(rows.length).toBeGreaterThan(1);
      for (const row of rows) {
        expect(classes(row)).toEqual(expect.arrayContaining(["focus-visible:bg-surface-hover", "focus-visible:ring-2", "focus-visible:ring-inset", "focus-visible:ring-accent"]));
      }
    });
  });
});
