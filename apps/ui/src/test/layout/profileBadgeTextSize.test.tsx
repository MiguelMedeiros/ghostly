import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MobileTabBar } from "../../components/MobileTabBar";
import { ProfileBadge } from "../../components/ProfileBadge";
import type { ProfileEntry } from "../../lib/profiles";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, profiles.switcher

/**
 * A profile's initial in its coloured dot (the phone's Settings tab, the lock screen, Settings, Profile, the switcher)
 * at Android's larger font sizes. The app's WebView takes the system's font size as textZoom (MainActivity.kt), which
 * grows every font, px ones too, but no box sized in px, em, ch or cap. On the API 35 emulator at font scale 1.5 and 2,
 * the Settings tab's 14px dot held a 16px letter whose 24px line was centred on it: the letter hung under the dot and
 * over the tab's name, in Arabic, Latin and Chinese alike. `lh` is the one unit that follows the line as drawn there,
 * so a dot at least one line high and wide holds its letter at any font size, and stays as it was where the line fits.
 * jsdom lays nothing out, so the dot's own minimum is read.
 */
const entry = { id: "p1", name: "شادي" } as ProfileEntry;

describe("a profile's initial", () => {
  it.each([14, 22, 36, 52])("in a %ipx dot: the dot is at least one line of its letter high and wide", (size) => {
    const { container, unmount } = render(<ProfileBadge entry={entry} size={size} />);
    const dot = container.querySelector<HTMLElement>("[data-initial]")!;
    expect(dot.dataset.initial).toBe("ش");
    expect(dot.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-w-[1lh]", "min-h-[1lh]"]));
    // Still the size asked for where the line fits: nothing moves at the usual font size, nor on the web.
    expect(dot.style.width).toBe(`${size}px`);
    expect(dot.style.height).toBe(`${size}px`);
    unmount();
  });

  it("a picture keeps its size: only a letter grows with the text", () => {
    const { container } = render(<ProfileBadge entry={entry} size={14} avatar="data:image/png;base64,AA==" />);
    const img = container.querySelector("img")!;
    expect(img.style.width).toBe("14px");
    expect(img.className).not.toMatch(/1lh/);
  });

  it("on the phone's Settings tab, grown, it widens away from the icon: held by its left edge, where it sits today", () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: true };
    try {
      renderApp(<MobileTabBar />);
    } finally {
      fakeEngine.features = { ...fakeEngine.features, profiles: false };
    }
    const place = screen.getByTestId("mobile-tab-profile");
    const classes = place.className.split(/\s+/);
    // The icon is 24px wide: a 14px dot held 10px past its right edge starts 20px in. In px, as the icon is: a rem
    // offset grows with the browser's text size and leaves the icon (e2e/web/tab-profile-text-size.spec.ts).
    expect(classes).toEqual(expect.arrayContaining(["absolute", "bottom-0", "left-[20px]"]));
    expect(classes.filter((name) => /^-?(right|end|inset)-/.test(name))).toEqual([]);
    expect(place.querySelector("[data-initial]")).not.toBeNull();
  });
});
