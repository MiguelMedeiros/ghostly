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
    expect(moreEmoji).toHaveClass("max-md:w-[44px]", "max-md:h-[44px]");
    expect(moreEmoji).not.toHaveClass("max-md:w-10", "max-md:h-10", "max-md:w-11", "max-md:h-11");

    const pizzaChip = within(dialog).getByRole("button", { name: "🍕" });
    expect(pizzaChip).toHaveClass("max-md:w-[44px]", "max-md:h-[44px]");

    for (const radio of within(dialog).getAllByRole("radio")) {
      expect(radio.closest("label")).toHaveClass("max-md:min-h-11");
    }

    for (const name of ["Clear status", "Cancel", "Save"]) {
      expect(within(dialog).getByRole("button", { name })).toHaveClass("max-md:min-h-11");
    }

    await act(async () => {});
  });
});
