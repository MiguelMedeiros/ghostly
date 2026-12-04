// covers: app.pwa.install-entry, app.mobile-layout
import { act, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstallSteps } from "../../components/InstallApp";
import { resetInstallPrompt, startInstall, watchInstallPrompt } from "../../lib/installPrompt";
import { renderApp } from "../render";

/**
 * An iPhone on its side (667 by 375, under 768 px) shows Add to Home Screen's steps as a sheet across the whole
 * screen, notch side included. Its steps and Got it keep the screen's side insets, as the other phone sheets do
 * (test/layout/phoneSheetsSideInsets.test.tsx); happy-dom has no `env()`, so the classes are what is checked.
 */
const viewport = (width: number, height = 800) =>
  (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });

/** happy-dom has no <dialog> modal; the dialog only needs to open. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

afterEach(() => {
  vi.restoreAllMocks();
  resetInstallPrompt();
  localStorage.clear();
  viewport(1024, 768);
});

function openSteps() {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(5);
  watchInstallPrompt();
  renderApp(<InstallSteps />);
  act(() => startInstall());
  return screen.getByTestId("install-steps");
}

describe("Add to Home Screen's steps on a phone on its side keep clear of the notch", () => {
  it("the sheet pads its sides by the safe area, its top and its bottom as before", () => {
    viewport(667, 375);
    const sheet = openSteps();
    expect(sheet).toHaveAttribute("data-kind", "ios");
    expect(sheet).toHaveClass("pl-[max(1.25rem,env(safe-area-inset-left))]", "pr-[max(1.25rem,env(safe-area-inset-right))]");
    expect(sheet).toHaveClass("pt-5", "pb-[calc(1.25rem+env(safe-area-inset-bottom))]");
    expect(sheet).not.toHaveClass("p-5");
  });

  it("the centred dialog of a wider screen keeps its plain padding", () => {
    viewport(1024, 768);
    const sheet = openSteps();
    expect(sheet).toHaveClass("p-5");
    expect(sheet.className).not.toMatch(/safe-area-inset-(left|right)/);
  });
});
