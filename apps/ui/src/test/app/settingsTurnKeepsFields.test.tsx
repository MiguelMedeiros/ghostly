// covers: settings.sections
import { act, screen } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { MOBILE_QUERY } from "../../hooks/useIsMobile";
import { Settings } from "../../pages/Settings";
import { renderApp } from "../render";

/** The window as wide as a phone or not, and a turn that changes it while the page is open (`windowIs` can't). */
function turnable(phone: boolean) {
  let matches = phone;
  const heard = new Set<() => void>();
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => query !== MOBILE_QUERY ? matchMedia(query) : ({
    media: query, onchange: null, get matches() { return matches; },
    addEventListener: (_: string, listener: () => void) => heard.add(listener),
    removeEventListener: (_: string, listener: () => void) => heard.delete(listener),
  } as unknown as MediaQueryList));
  return (toPhone: boolean) => act(() => { matches = toPhone; heard.forEach((listener) => listener()); });
}

afterEach(() => vi.restoreAllMocks());

// A phone turned on its side with the keyboard up (an Android phone 412 px wide is 866 px on its side) goes from one
// section's screen to the page of every section: the field being typed in kept its text, its focus and the keyboard.
it.each([true, false])("a section's field keeps what was typed and the focus when the window turns (from a phone: %s)", async (phone) => {
  const turn = turnable(phone);
  const scrolled: Element[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this); });
  const { user } = renderApp(
    <LockScreenProvider><UpdateProvider>
      <Routes><Route path="/settings/:section?" element={<Settings />} /></Routes>
    </UpdateProvider></LockScreenProvider>, { route: "/settings/network" });
  const field = await screen.findByLabelText("TURN username");
  await user.click(field);
  await user.type(field, "ghost");
  turn(!phone);
  const after = screen.getByLabelText("TURN username");
  expect(after).toBe(field);
  expect(after).toHaveValue("ghost");
  expect(after).toHaveFocus();
  // On the page of every section, the page goes to the field, not to the section's top above it.
  if (phone) expect(scrolled[scrolled.length - 1]).toBe(field);
});

// The lock password typed on a phone (Privacy & security) is the field the page goes to after the turn too, not the
// section's top that leaves it under the keyboard.
it("a new lock password being typed on a phone stays in view when the phone turns", async () => {
  const turn = turnable(true);
  const scrolled: Element[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this); });
  const { user } = renderApp(
    <LockScreenProvider><UpdateProvider>
      <Routes><Route path="/settings/:section?" element={<Settings />} /></Routes>
    </UpdateProvider></LockScreenProvider>, { route: "/settings/privacy" });
  await user.click(await screen.findByTestId("settings-lock"));
  const field = screen.getByTestId("settings-password-new");
  await user.type(field, "secret");
  turn(false);
  expect(screen.getByTestId("settings-password-new")).toBe(field);
  expect(field).toHaveValue("secret");
  expect(field).toHaveFocus();
  expect(scrolled[scrolled.length - 1]).toBe(field);
});
