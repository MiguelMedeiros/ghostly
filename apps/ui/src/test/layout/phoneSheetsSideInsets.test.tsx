import { useRef } from "react";
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Menu, MenuItem } from "../../components/Menu";
import { MessageDetailsPanel } from "../../components/MessageDetailsPanel";
import { ProfileSwitcherMenu } from "../../components/ProfileSwitcher";
import type { useProfileGlances } from "../../hooks/useProfileSwitcher";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.menus, profiles.switcher, chat.paired.message-details

/**
 * A phone on its side under 768 px (667 by 375) shows the bottom sheets across the whole screen, notch side included.
 * Their rows keep the screen's side insets as the wallet's, Tasks' and Usage's sheets do (e2e/web/phone-sheets-side-insets.spec.ts
 * measures it in Chromium; happy-dom has no `env()`).
 */
const viewport = (width: number, height = 800) =>
  (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });

afterEach(() => viewport(1024, 768));

function NewMenu() {
  const anchor = useRef<HTMLDivElement>(null);
  return <div ref={anchor}>
    <Menu testId="menu" open onClose={() => {}} anchorRef={anchor}>
      <MenuItem testId="row" onClick={() => {}}>New group</MenuItem>
    </Menu>
  </div>;
}

describe("phone sheets on a phone on its side keep clear of the notch", () => {
  it("a menu's sheet pads its sides by the safe area", () => {
    viewport(667, 375);
    renderApp(<NewMenu />);
    const sheet = screen.getByTestId("menu");
    expect(sheet).toHaveAttribute("data-menu", "sheet");
    expect(sheet).toHaveClass("pl-[max(0.25rem,env(safe-area-inset-left))]", "pr-[max(0.25rem,env(safe-area-inset-right))]");
    expect(sheet).not.toHaveClass("px-1");
  });

  it("the account switcher's sheet pads its sides by the safe area", () => {
    viewport(667, 375);
    const glances = { current: { id: "default", name: "Personal", createdAt: 0 }, others: [] } as unknown as ReturnType<typeof useProfileGlances>;
    renderApp(<ProfileSwitcherMenu variant="sheet" glances={glances} onClose={() => {}} />);
    const sheet = screen.getByTestId("profile-switcher");
    expect(sheet).toHaveClass("pt-2", "pl-[max(0.5rem,env(safe-area-inset-left))]", "pr-[max(0.5rem,env(safe-area-inset-right))]", "pb-safe");
    expect(sheet).not.toHaveClass("p-2");
  });

  it("a message's details sheet pads its sides by the safe area", () => {
    viewport(667, 375);
    renderApp(<MessageDetailsPanel onClose={() => {}} message={{ id: "m1", text: "42", sender: "me", timestamp: 1, delivery: "sent" }} />);
    const sheet = screen.getByTestId("message-details");
    expect(sheet).toHaveAttribute("data-side", "bottom");
    expect(sheet).toHaveClass("pl-[env(safe-area-inset-left)]", "pr-[env(safe-area-inset-right)]");
  });
});
