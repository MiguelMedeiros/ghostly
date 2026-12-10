import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountBar } from "../../components/AccountBar";
import { MobileTabBar } from "../../components/MobileTabBar";
import { openProfileSwitcher } from "../../hooks/useProfileSwitcher";
import { createProfile } from "../../lib/profiles";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { windowIs } from "../viewport";

// covers: app.mobile-layout, profiles.switcher

beforeEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: true };
  createProfile("Work");
});

afterEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: false };
  delete document.documentElement.dataset.keyboard;
  windowIs(false);
});

describe("ProfileSwitcher on phones with the on-screen keyboard open", () => {
  it("marks the phone switcher sheet as an --app-height reader and anchors it above the keyboard", () => {
    windowIs(true);
    document.documentElement.dataset.keyboard = "true";
    renderApp(<MobileTabBar />);

    act(() => openProfileSwitcher());
    const sheet = screen.getByTestId("profile-switcher");
    expect(sheet).toHaveAttribute("data-app-height");
    expect(sheet).toHaveClass(
      "bottom-[calc(100%-var(--app-height,100%))]",
      "!max-h-[min(80dvh,calc(var(--app-height,100dvh)-env(safe-area-inset-top)-1rem))]",
      "[[data-keyboard=true]_&]:!pb-2",
    );
    expect(sheet).not.toHaveClass("bottom-0");
  });

  it("keeps the account-bar switcher wrapper mounted as a block while open on short coarse screens with the keyboard up", async () => {
    windowIs(false);
    document.documentElement.dataset.keyboard = "true";
    const { user } = renderApp(<AccountBar />);

    const bar = screen.getByTestId("account-bar");
    expect(bar).not.toHaveClass("!block");

    await user.click(screen.getByTestId("account-profile"));
    expect(bar).toHaveClass("!block");
    expect(within(bar).getByRole("navigation")).toHaveClass("short:pointer-coarse:[[data-keyboard=true]_&]:!hidden");
    expect(screen.getByTestId("profile-switcher")).toBeInTheDocument();
  });
});
