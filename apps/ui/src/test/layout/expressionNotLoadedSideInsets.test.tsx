// covers: app.mobile-layout, app.emoji-picker, app.pwa.offline
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { lazyPart } from "../../components/LazyPart";
import { MessageInput } from "../../components/MessageInput";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { loadEmoji } from "../../lib/emoji";
import { renderApp } from "../render";

/*
 * A phone on its side under 768px (667x375, 568x320) shows the emoji/GIF panel as a sheet across the whole screen, and
 * below 640px the "part not loaded" notice too. Their first and last emoji, tabs and buttons ran under the side cutouts:
 * they now pad the screen's side insets as the other sheets do (the Apps sheets, Menu's), physical left/right so
 * Arabic gets the same edges. happy-dom has no `env()` and lays nothing out: this reads the classes.
 */
const viewport = (width: number, height: number) =>
  (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });

beforeAll(() => loadEmoji());
afterEach(() => { viewport(1024, 768); vi.restoreAllMocks(); });

describe("phone sheets on a phone on its side keep clear of the side cutouts", () => {
  it.each(["en", "ar"] as const)("the emoji/GIF sheet pads its sides by the safe area (%s)", (language) => {
    viewport(667, 375);
    renderApp(<LockScreenProvider><MessageInput onSend={vi.fn().mockResolvedValue(null)} onSendFile={vi.fn().mockResolvedValue(null)} /></LockScreenProvider>, { language });
    fireEvent.click(screen.getByTestId("composer-expressions"));
    const sheet = screen.getByTestId("expression-panel");
    expect(sheet).toHaveClass("sheet", "expression-sheet", "pl-[env(safe-area-inset-left)]", "pr-[env(safe-area-inset-right)]");
    expect(sheet.className).not.toMatch(/(^|\s)p[se]-\[/);
  });

  it("the emoji popover on a wide screen is left as it was", () => {
    renderApp(<LockScreenProvider><MessageInput onSend={vi.fn().mockResolvedValue(null)} onSendFile={vi.fn().mockResolvedValue(null)} /></LockScreenProvider>);
    fireEvent.click(screen.getByTestId("composer-expressions"));
    const popover = screen.getByTestId("expression-panel");
    expect(popover).toHaveClass("expression-popover");
    expect(popover.className).not.toContain("safe-area-inset");
  });

  it.each(["en", "ar"] as const)("the part-not-loaded sheet pads its sides by the safe area below sm (%s)", async (language) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    viewport(568, 320);
    const Part = lazyPart<object>(() => Promise.reject(new TypeError("Failed to fetch dynamically imported module")), { dialog: true });
    renderApp(<Part onNotLoadedClose={() => {}} />, { language });
    const dialog = await screen.findByTestId("part-not-loaded-dialog");
    expect(dialog).toHaveClass("pl-[max(1rem,env(safe-area-inset-left))]", "pr-[max(1rem,env(safe-area-inset-right))]", "sm:px-4",
      "pb-[calc(1rem+env(safe-area-inset-bottom))]");
    expect(dialog).not.toHaveClass("p-4");
  });
});
