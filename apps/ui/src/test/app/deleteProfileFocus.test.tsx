// covers: profiles.delete
import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { registryKey, unregisterProfile } from "../../lib/profiles";
import { Profile } from "../../pages/Profile";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// The data's removal is covered elsewhere (settledPerProfile, lockScreen): here the profile only leaves the registry,
// as the real one does at its end, with its `profiles-updated`.
vi.mock("../../lib/profileData", async (original) => ({
  ...(await original<typeof import("../../lib/profileData")>()),
  deleteProfile: vi.fn(async (id: string) => { unregisterProfile(id); }),
}));

const WORK = "abcdefghij", PLAY = "klmnopqrst";
function device(...others: [string, string][]) {
  localStorage.setItem(registryKey(), JSON.stringify({
    version: 1, active: "",
    profiles: [{ id: "", name: "Personal", createdAt: 0 }, ...others.map(([id, name], i) => ({ id, name, createdAt: i + 1 }))],
  }));
}
const row = (name: string) => screen.getAllByTestId("profile-row").find((r) => r.textContent?.includes(name))!;

/** Its trash pressed from the keyboard, its name typed, Delete pressed from the keyboard. */
async function deleteFromKeyboard(user: ReturnType<typeof renderApp>["user"], name: string) {
  within(row(name)).getByTestId("profile-delete").focus();
  await user.keyboard("{Enter}");
  await user.type(screen.getByTestId("delete-profile-confirm"), name);
  screen.getByTestId("delete-profile-go").focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(screen.queryByTestId("delete-profile")).toBeNull());
  expect(screen.getAllByTestId("profile-row").some((r) => r.textContent?.includes(name))).toBe(false);
}

// The deleted profile's row goes, and the trash button that asked with it: the focus fell to the page.
describe("deleting another profile, by the keyboard", () => {
  afterEach(() => { fakeEngine.features = { ...fakeEngine.features, profiles: false }; });

  it("gives the focus to the next row's control, which takes its place", async () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: true };
    device([WORK, "Work"], [PLAY, "Play"]);
    const { user } = renderApp(<Profile />, { language: "en" });
    await deleteFromKeyboard(user, "Work");
    await waitFor(() => expect(within(row("Play")).getByTestId("profile-switch")).toHaveFocus());
  });

  it("gives the focus to New profile when it was the only other one", async () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: true };
    device([WORK, "Work"]);
    const { user } = renderApp(<Profile />, { language: "en" });
    await deleteFromKeyboard(user, "Work");
    await waitFor(() => expect(screen.getByTestId("profile-new")).toHaveFocus());
  });

  it("at the end of a list with nothing after it, gives the focus to the control before it", async () => {
    // Profiles cannot be switched here: no New profile after the rows, and the rows' Switch is off.
    device([WORK, "Work"], [PLAY, "Play"]);
    const { user } = renderApp(<Profile />, { language: "en" });
    await deleteFromKeyboard(user, "Play");
    await waitFor(() => expect(within(row("Work")).getByTestId("profile-delete")).toHaveFocus());
  });

  it("cancelled, gives the focus back to the trash button", async () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: true };
    device([WORK, "Work"], [PLAY, "Play"]);
    const { user } = renderApp(<Profile />, { language: "en" });
    const trash = within(row("Work")).getByTestId("profile-delete");
    trash.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("delete-profile")).toBeNull());
    expect(trash).toHaveFocus();
  });
});
