import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstallHint } from "../../components/InstallApp";
import { resetInstallPrompt, watchInstallPrompt } from "../../lib/installPrompt";
import { renderApp } from "../render";

// covers: app.pwa.install-entry, app.mobile-layout, app.accessibility

describe("the install hint's phone touch targets", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetInstallPrompt();
    localStorage.clear();
  });

  it("gives both Not now and Install at least a 44 px phone box on any touch screen (touch:min-h-11 touch:min-w-[44px])", () => {
    watchInstallPrompt();
    window.dispatchEvent(
      Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
        prompt: vi.fn(() => Promise.resolve()),
        userChoice: Promise.resolve({ outcome: "dismissed" as const }),
      }),
    );

    renderApp(<InstallHint hasChats />);
    const later = screen.getByTestId("install-hint-later");
    const install = screen.getByTestId("install-hint-install");

    expect(later).toHaveClass("touch:min-h-11", "touch:min-w-[44px]");
    expect(later.className).not.toContain("max-md:");
    expect(install).toHaveClass("touch:min-h-11", "touch:min-w-[44px]");
    expect(install.className).not.toContain("max-md:");
  });
});
