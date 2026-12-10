import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountBar } from "../../components/AccountBar";
import { StatusPickerHost } from "../../components/StatusPicker";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, chat.status.picker

beforeEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: true };
  fakeEngine.update({ settings: { ...fakeEngine.state.settings, ownStatus: { availability: "busy", text: "Coding" } } });
  fakeEngine.on("getOwnStatus", () => ({
    status: fakeEngine.state.settings.ownStatus,
    sharePresence: true,
  }));
});

afterEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: false };
});

describe("StatusPicker phone touch targets and safe-area padding", () => {
  it("sizes emoji chips to 44x44 px in fixed pixels, availability options and actions to min-h-11, and pads the backdrop for safe areas", async () => {
    const { user } = renderApp(<><AccountBar /><StatusPickerHost /></>);
    await user.click(screen.getByTestId("account-profile"));
    await user.click(await screen.findByTestId("profile-switcher-status"));

    const dialog = await screen.findByTestId("status-picker");
    const backdrop = dialog.parentElement!;
    expect(backdrop).toHaveClass(
      "pt-[max(0.75rem,env(safe-area-inset-top))]",
      "pb-[max(0.75rem,env(safe-area-inset-bottom))]",
      "pl-[max(0.75rem,env(safe-area-inset-left))]",
      "pr-[max(0.75rem,env(safe-area-inset-right))]",
      "[[data-keyboard=true]_&]:pb-2",
    );
    expect(backdrop).not.toHaveClass("p-3");

    const moreEmoji = within(dialog).getByRole("button", { name: "More emoji" });
    expect(moreEmoji).toHaveClass("touch:w-[44px]", "touch:h-[44px]");
    expect(moreEmoji).not.toHaveClass("max-md:w-10", "max-md:h-10", "max-md:w-11", "max-md:h-11", "touch:w-11", "touch:h-11");

    const pizzaChip = within(dialog).getByRole("button", { name: "🍕" });
    expect(pizzaChip).toHaveClass("touch:w-[44px]", "touch:h-[44px]");
    expect(pizzaChip.parentElement).toHaveClass("touch:gap-1");

    for (const radio of within(dialog).getAllByRole("radio")) {
      expect(radio.closest("label")).toHaveClass("touch:min-h-11");
    }

    expect(within(dialog).getByRole("textbox")).toHaveClass("touch:min-h-11");

    for (const name of ["Clear status", "Cancel", "Save"]) {
      expect(within(dialog).getByRole("button", { name })).toHaveClass("touch:min-h-11");
    }

    await act(async () => {});
  });

  it("switches More emoji into compact height when searching with a short mobile keyboard viewport, and restores 300px when the keyboard closes", async () => {
    const originalVisualViewport = window.visualViewport;
    const vpEvents = new EventTarget();
    let vh = 390;
    const fakeViewport = {
      width: 844,
      get height() { return vh; },
      offsetTop: 0,
      offsetLeft: 0,
      pageTop: 0,
      pageLeft: 0,
      scale: 1,
      addEventListener: vpEvents.addEventListener.bind(vpEvents),
      removeEventListener: vpEvents.removeEventListener.bind(vpEvents),
      dispatchEvent: vpEvents.dispatchEvent.bind(vpEvents),
    };
    Object.defineProperty(window, "visualViewport", { configurable: true, value: fakeViewport });
    try {
      const { user } = renderApp(<><AccountBar /><StatusPickerHost /></>);
      await user.click(screen.getByTestId("account-profile"));
      await user.click(await screen.findByTestId("profile-switcher-status"));

      const dialog = await screen.findByTestId("status-picker");
      Object.defineProperty(dialog, "clientHeight", { configurable: true, get: () => (vh < 300 ? 156 : 340) });

      await user.click(within(dialog).getByRole("button", { name: "More emoji" }));
      const search = await within(dialog).findByPlaceholderText("Search emoji");
      const panel = dialog.querySelector<HTMLElement>(".expression-panel")!;
      expect(panel).not.toHaveAttribute("data-compact");
      expect(panel.style.height).toBe("300px");

      search.focus();
      document.documentElement.dataset.keyboard = "true";
      vh = 190;
      act(() => {
        vpEvents.dispatchEvent(new Event("resize"));
      });
      await new Promise((frame) => requestAnimationFrame(() => setTimeout(frame, 20)));

      expect(panel).toHaveAttribute("data-compact");
      expect(parseFloat(panel.style.height)).toBeLessThanOrEqual(156);
      expect(parseFloat(panel.style.height)).toBeGreaterThanOrEqual(108);

      document.documentElement.dataset.keyboard = "false";
      vh = 390;
      act(() => {
        vpEvents.dispatchEvent(new Event("resize"));
      });
      await new Promise((frame) => requestAnimationFrame(() => setTimeout(frame, 20)));

      expect(panel).not.toHaveAttribute("data-compact");
      expect(panel.style.height).toBe("300px");
    } finally {
      delete document.documentElement.dataset.keyboard;
      Object.defineProperty(window, "visualViewport", { configurable: true, value: originalVisualViewport });
    }
  });
});
