// covers: devices.turn.limited, devices.restore-guard
import { act, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { LimitedBanner, resetLimitedStart } from "../../components/devices/LimitedStart";
import { activeProfileId, listProfiles } from "../../lib/profiles";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * The line above the chat list on a restored copy whose turn could not be read: what a screen reader reads when it
 * shows or changes is its title and hint, nothing else, from a live region there before the line. The name field, Start
 * as its own profile, the ⓘ and its text sit outside that region, and a refusal is said once, by its own alert.
 */

/** The live region an element sits in, itself aside: what is read again, whole, when the element's text changes. */
const liveRegionAround = (element: HTMLElement) => element.parentElement?.closest("[role=status], [role=alert], [role=log], [aria-live]") ?? null;
/** Every live region inside `element`. */
const liveRegionsIn = (element: HTMLElement) => [...element.querySelectorAll<HTMLElement>("[role=status], [role=alert], [role=log], [aria-live]")];

describe("the restored copy's line", () => {
  beforeEach(() => resetLimitedStart());

  it("is said by a live region that was there, empty, before the line showed: one added with its text is often not read", () => {
    renderApp(<LimitedBanner />);
    const before = screen.queryAllByRole("status");
    act(() => fakeEngine.setState({ limited: true, restoreCheck: "checking" }));
    const said = screen.getAllByRole("status").find((region) => region.textContent?.includes("Restored copy, offline for now"));
    expect(said?.textContent).toBe("Restored copy, offline for now · Checking whether your profile runs on another device.");
    expect(before).toContain(said);
    // The line on screen is not a second region saying it again.
    expect(liveRegionsIn(screen.getByTestId("restore-limited-banner"))).toEqual([]);
    expect(screen.getByTestId("restore-limited-title")).toHaveAttribute("aria-hidden", "true");
    // A tombstone: the same region says the new hint.
    act(() => fakeEngine.setState({ limited: true, restoreCheck: "removed" }));
    expect(said?.textContent).toBe("Restored copy, offline for now · This backup is from before a device was removed. Starting it makes a second copy of your profile.");
    // Gone: the region stays, empty.
    act(() => fakeEngine.setState({}));
    expect(screen.queryByTestId("restore-limited-banner")).toBeNull();
    expect(said).toBeInTheDocument();
    expect(said?.textContent).toBe("");
  });

  it("reads its title and hint when they change, and no field, button or ⓘ text with them", async () => {
    const { user } = renderApp(<LimitedBanner />);
    act(() => fakeEngine.setState({ limited: true, restoreCheck: "checking" }));
    const banner = await screen.findByTestId("restore-limited-banner");
    expect(banner).not.toHaveAttribute("role");
    expect(banner).not.toHaveAttribute("aria-live");
    expect(liveRegionAround(banner)).toBeNull();
    expect(liveRegionsIn(banner)).toEqual([]);
    const line = screen.getByTestId("restore-limited-said");
    expect(line).toHaveAttribute("role", "status");
    expect(line.textContent).toBe("Restored copy, offline for now · Checking whether your profile runs on another device.");
    // The ⓘ and what it opens are not news.
    expect(liveRegionAround(screen.getByTestId("restore-limited-info"))).toBeNull();
    await user.click(screen.getByTestId("restore-limited-info"));
    expect(liveRegionAround(screen.getByTestId("restore-limited-text"))).toBeNull();
    // A tombstone: the same line reads the new hint, and the field and its button sit outside it.
    act(() => fakeEngine.setState({ limited: true, restoreCheck: "removed" }));
    expect(liveRegionsIn(banner)).toEqual([]);
    expect(line.textContent).toBe("Restored copy, offline for now · This backup is from before a device was removed. Starting it makes a second copy of your profile.");
    expect(liveRegionAround(screen.getByTestId("restore-limited-name"))).toBeNull();
    expect(liveRegionAround(screen.getByTestId("restore-limited-own"))).toBeNull();
    expect(line.querySelector("button, input, textarea, select, [role=button]")).toBeNull();
  });

  it("a refused Start as its own profile is said once: by its alert, which sits in no other live region", async () => {
    fakeEngine.on("deviceRestoreStartOwn", () => { throw new Error("This copy is not waiting for that choice"); });
    const { user, engine } = renderApp(<LimitedBanner />);
    act(() => fakeEngine.setState({ limited: true, restoreCheck: "removed" }));
    const name = listProfiles().find((profile) => profile.id === activeProfileId())!.name;
    await user.type(await screen.findByTestId("restore-limited-name"), name);
    await user.click(screen.getByTestId("restore-limited-own"));
    await waitFor(() => expect(engine.callsTo("deviceRestoreStartOwn")).toHaveLength(1));
    const error = await screen.findByTestId("restore-limited-error");
    expect(error).toHaveTextContent("This copy is not waiting for that choice");
    expect(error).toHaveAttribute("role", "alert");
    expect(liveRegionAround(error)).toBeNull();
    // The line's live region holds the title and hint only: the refusal is not in it.
    const said = screen.getByTestId("restore-limited-said");
    expect(said).not.toHaveTextContent("This copy is not waiting for that choice");
    expect(said.contains(error)).toBe(false);
  });
});
