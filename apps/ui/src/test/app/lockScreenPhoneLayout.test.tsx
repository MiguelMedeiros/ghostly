import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LockScreen } from "../../components/LockScreen";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { hashPassword } from "../../lib/settings";
import { renderApp } from "../render";

// covers: app.mobile-layout, settings.lock.startup

describe("LockScreen phone full-window height, safe areas, and safe scrolling", () => {
  const { showModal, close } = HTMLDialogElement.prototype;

  beforeEach(async () => {
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.open = true; };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) { this.open = false; };
    const hash = await hashPassword("pw");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({
      lockScreen: { enabled: true, passwordHash: hash, timeoutMinutes: 5 },
    }));
  });

  afterEach(() => {
    HTMLDialogElement.prototype.showModal = showModal;
    HTMLDialogElement.prototype.close = close;
  });

  it("keeps <dialog data-lock-screen> full-window, pads [data-app-height] for safe areas, and centers the card with safe my-auto", () => {
    renderApp(<LockScreenProvider><LockScreen /></LockScreenProvider>);
    const dialog = screen.getByLabelText("Ghostly is locked");
    expect(dialog).toHaveAttribute("data-lock-screen", "");
    expect(dialog.style.top).toBe("0px");
    expect(dialog.style.bottom).toBe("0px");
    expect(dialog.style.maxHeight).toBe("none");

    const scroller = dialog.querySelector<HTMLElement>("[data-app-height]")!;
    expect(scroller).toHaveClass(
      "flex",
      "flex-col",
      "items-center",
      "overflow-y-auto",
      "pt-[max(1rem,env(safe-area-inset-top))]",
      "pb-[max(1rem,env(safe-area-inset-bottom))]",
      "[[data-keyboard=true]_&]:pb-4",
      "scroll-pt-[max(1rem,env(safe-area-inset-top))]",
      "scroll-pb-[max(1rem,env(safe-area-inset-bottom))]",
      "[[data-keyboard=true]_&]:scroll-pb-4",
      "pl-[max(1rem,env(safe-area-inset-left))]",
      "pr-[max(1rem,env(safe-area-inset-right))]",
    );
    expect(scroller).not.toHaveClass("justify-center");

    const card = scroller.firstElementChild as HTMLElement;
    expect(card).toHaveClass("my-auto", "w-full", "max-w-sm");
    expect(card).not.toHaveClass("mx-4", "py-4");
  });
});
