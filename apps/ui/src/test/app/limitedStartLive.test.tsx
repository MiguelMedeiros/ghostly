// covers: devices.turn.limited, devices.restore-guard
import { act, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { LimitedBanner, resetLimitedStart } from "../../components/devices/LimitedStart";
import { activeProfileId, listProfiles } from "../../lib/profiles";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * The line above the chat list on a restored copy whose turn could not be read: what a screen reader reads when it
 * changes is its title and hint, nothing else. The name field, Start as its own profile, the ⓘ and its text sit beside
 * that live line, and a refusal is said once, by its own alert.
 */

/** The live region an element sits in, itself aside: what is read again, whole, when the element's text changes. */
const liveRegionAround = (element: HTMLElement) => element.parentElement?.closest("[role=status], [role=alert], [role=log], [aria-live]") ?? null;
/** Every live region inside `element`. */
const liveRegionsIn = (element: HTMLElement) => [...element.querySelectorAll<HTMLElement>("[role=status], [role=alert], [role=log], [aria-live]")];

describe("the restored copy's line", () => {
  beforeEach(() => resetLimitedStart());

  it("reads its title and hint when they change, and no field, button or ⓘ text with them", async () => {
    const { user } = renderApp(<LimitedBanner />);
    act(() => fakeEngine.setState({ limited: true, restoreCheck: "checking" }));
    const banner = await screen.findByTestId("restore-limited-banner");
    expect(banner).not.toHaveAttribute("role");
    expect(banner).not.toHaveAttribute("aria-live");
    expect(liveRegionAround(banner)).toBeNull();
    const [line, ...others] = liveRegionsIn(banner);
    expect(others).toEqual([]);
    expect(line).toHaveAttribute("role", "status");
    expect(line.textContent).toBe("Restored copy, offline for now · Checking whether your profile runs on another device.");
    // The ⓘ and what it opens are not news.
    expect(liveRegionAround(screen.getByTestId("restore-limited-info"))).toBeNull();
    await user.click(screen.getByTestId("restore-limited-info"));
    expect(liveRegionAround(screen.getByTestId("restore-limited-text"))).toBeNull();
    // A tombstone: the same line reads the new hint, and the field and its button sit outside it.
    act(() => fakeEngine.setState({ limited: true, restoreCheck: "removed" }));
    expect(liveRegionsIn(banner)).toEqual([line]);
    expect(line.textContent).toBe("Restored copy, offline for now · This backup is from before a device was removed. Starting it makes a second copy of your profile.");
    expect(liveRegionAround(screen.getByTestId("restore-limited-name"))).toBeNull();
    expect(liveRegionAround(screen.getByTestId("restore-limited-own"))).toBeNull();
    for (const region of liveRegionsIn(banner)) expect(region.querySelector("button, input, textarea, select, [role=button]")).toBeNull();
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
    // The banner's live line holds the title and hint only: the refusal is not in it.
    const banner = screen.getByTestId("restore-limited-banner");
    const status = liveRegionsIn(banner).filter((region) => region.getAttribute("role") === "status");
    expect(status).toHaveLength(1);
    expect(status[0]).not.toHaveTextContent("This copy is not waiting for that choice");
    expect(status[0].contains(error)).toBe(false);
  });
});
