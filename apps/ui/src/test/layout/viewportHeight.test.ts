import { act, renderHook } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_HEIGHT_READERS, useViewportHeight } from "../../hooks/useViewportHeight";

// covers: app.mobile-layout

/** A visual viewport the test moves, and a window whose `innerHeight` it sets. */
class Viewport extends EventTarget {
  width = 402;
  height = 874;
  offsetTop = 0;
}
let viewport: Viewport;
let inner = 874;
/** A phone's touch screen, unless a test says the device has none (a laptop, a desktop). */
let touchPoints = 5;

function resize(height: number, innerHeight = inner, width = viewport.width) {
  viewport.height = height;
  viewport.width = width;
  inner = innerHeight;
  act(() => { viewport.dispatchEvent(new Event("resize")); });
}
const keyboard = () => document.documentElement.dataset.keyboard;
let shell: HTMLElement;
const appHeight = () => shell.style.getPropertyValue("--app-height");

beforeEach(() => {
  shell = document.body.appendChild(document.createElement("div"));
  shell.className = "app-shell";
  viewport = new Viewport();
  inner = 874;
  touchPoints = 5;
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  Object.defineProperty(window, "innerHeight", { configurable: true, get: () => inner });
  Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, get: () => touchPoints });
});
afterEach(() => {
  Reflect.deleteProperty(window, "visualViewport");
  Reflect.deleteProperty(window, "innerHeight");
  Reflect.deleteProperty(navigator, "maxTouchPoints");
  delete document.documentElement.dataset.keyboard;
  shell.remove();
});

describe("what the keyboard leaves", () => {
  it("is written on what reads it, not inherited from <html> (each change restyled the whole document)", async () => {
    renderHook(() => useViewportHeight());
    resize(471);
    expect(document.documentElement.style.getPropertyValue("--app-height")).toBe("");
    expect(appHeight()).toBe("471px");
    const row = shell.appendChild(document.createElement("p"));
    // A sheet that opens with the keyboard up stands on it from the start.
    const sheet = document.body.appendChild(document.createElement("div"));
    sheet.innerHTML = '<dialog class="sheet"></dialog>';
    await act(async () => {});
    expect(sheet.querySelector("dialog")?.style.getPropertyValue("--app-height")).toBe("471px");
    expect(row.style.getPropertyValue("--app-height")).toBe("");
    sheet.remove();
  });

  it("is written again on a new width, where a panel can have become a sheet with the same height", () => {
    renderHook(() => useViewportHeight());
    const panel = document.body.appendChild(document.createElement("div"));
    try {
      panel.className = "sheet";
      resize(874, 874, 500);
      expect(panel.style.getPropertyValue("--app-height")).toBe("874px");
    } finally {
      panel.remove();
    }
  });

  it("is registered as not inherited, and every rule that reads it is on one of the elements it is written on", () => {
    const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/@property --app-height \{[^}]*inherits: false;/);
    const readers = APP_HEIGHT_READERS.split(", ");
    const rules = [...css.matchAll(/([^{};]+)\{[^{}]*var\(--app-height/g)].map((m) => m[1].trim());
    expect(rules.length).toBeGreaterThan(5);
    for (const selectors of rules) for (const selector of selectors.split(",")) {
      // The element the rule styles: the last compound of its selector.
      const subject = selector.replace(/:has\(.*\)/, "").trim().split(/\s+|>/).filter(Boolean).pop()!;
      expect(readers.some((reader) => subject.startsWith(reader)), selector).toBe(true);
    }
  });
});

describe("a pinch on the page", () => {
  it("is not Safari's zoom of the whole app (a picture zooms in its viewer)", () => {
    const { unmount } = renderHook(() => useViewportHeight());
    const pinch = new Event("gesturestart", { cancelable: true, bubbles: true });
    document.body.dispatchEvent(pinch);
    expect(pinch.defaultPrevented).toBe(true);
    unmount();
    const after = new Event("gesturestart", { cancelable: true, bubbles: true });
    document.body.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});

describe("the app's height and the keyboard", () => {
  it("in Safari, where the page keeps its height under the keyboard", () => {
    renderHook(() => useViewportHeight());
    expect(appHeight()).toBe("874px");
    expect(keyboard()).toBe("false");
    resize(471);
    expect(appHeight()).toBe("471px");
    expect(keyboard()).toBe("true");
    resize(874);
    expect(appHeight()).toBe("874px");
    expect(keyboard()).toBe("false");
  });

  it("in an installed web app or on Android, where the page shrinks with the keyboard", () => {
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      act(() => field.focus());
      resize(471, 471);
      expect(appHeight()).toBe("471px");
      expect(keyboard()).toBe("true");
      // iOS puts `innerHeight` back a moment later, with no event: the answer stays the same.
      inner = 874;
      act(() => { viewport.dispatchEvent(new Event("scroll")); });
      expect(keyboard()).toBe("true");
      resize(874, 874);
      expect(keyboard()).toBe("false");
    } finally {
      field.remove();
    }
  });

  it("turned with the keyboard up where the page shrinks with it, the keyboard stays up both ways", () => {
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      act(() => field.focus());
      resize(471, 471);
      expect(keyboard()).toBe("true");
      // On its side, the keyboard still up: no height seen there says how tall the screen is without it.
      resize(180, 180, 874);
      expect(appHeight()).toBe("180px");
      expect(keyboard()).toBe("true");
      // Upright again: the whole height seen upright still counts.
      resize(471, 471, 402);
      expect(keyboard()).toBe("true");
      // On its side again, and the keyboard goes down there.
      resize(180, 180, 874);
      expect(keyboard()).toBe("true");
      resize(402, 402, 874);
      expect(keyboard()).toBe("false");
      // The keyboard up again on its side is measured against the height now seen there.
      resize(180, 180, 874);
      expect(keyboard()).toBe("true");
      // Turned to a width never seen, and the field loses the focus there: the keyboard goes with it.
      resize(300, 300, 600);
      expect(keyboard()).toBe("true");
      act(() => field.blur());
      expect(keyboard()).toBe("false");
    } finally {
      field.remove();
    }
  });

  it("keeps the keyboard up when focus moves to another field or an app frame after turning where the page shrinks with it", () => {
    renderHook(() => useViewportHeight());
    const first = document.body.appendChild(document.createElement("input"));
    const label = document.body.appendChild(document.createElement("label"));
    label.textContent = "Confirm ";
    const second = label.appendChild(document.createElement("input"));
    const frame = document.createElement("iframe");
    try {
      act(() => first.focus());
      resize(471, 471);
      expect(keyboard()).toBe("true");
      resize(180, 180, 874);
      expect(keyboard()).toBe("true");

      // Moving directly to a second field keeps the carried keyboard state.
      act(() => second.focus());
      expect(appHeight()).toBe("180px");
      expect(keyboard()).toBe("true");

      // Pressing a <label> blurs the current field before click focuses the label's control.
      act(() => first.focus());
      act(() => {
        label.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        first.blur();
      });
      expect(keyboard()).toBe("true");
      act(() => {
        label.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        second.focus();
        label.click();
      });
      expect(keyboard()).toBe("true");

      // Moving focus to an app's iframe also keeps mayType active until focus leaves typing controls.
      act(() => {
        second.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: frame }));
      });
      expect(keyboard()).toBe("true");

      act(() => second.blur());
      expect(keyboard()).toBe("false");
    } finally {
      first.remove();
      label.remove();
    }
  });

  it("keeps the carried keyboard up across suggestion-bar height changes and button taps that focus another field", () => {
    vi.useFakeTimers();
    renderHook(() => useViewportHeight());
    const first = document.body.appendChild(document.createElement("textarea"));
    const opener = document.body.appendChild(document.createElement("button"));
    const second = document.body.appendChild(document.createElement("input"));
    const plain = document.body.appendChild(document.createElement("button"));
    try {
      act(() => first.focus());
      resize(471, 471);
      expect(keyboard()).toBe("true");
      // Turned on its side with the suggestion strip open (160 px left), then the strip hides (+36 px, keyboard still up).
      resize(160, 160, 874);
      expect(keyboard()).toBe("true");
      resize(196, 196, 874);
      expect(appHeight()).toBe("196px");
      expect(keyboard()).toBe("true");
      // The strip comes back (-36 px) and hides again (+36 px): still up.
      resize(160, 160, 874);
      resize(196, 196, 874);
      expect(keyboard()).toBe("true");

      // Tapping a button (Search, Reply, Forward) blurs the active field on pointerdown before click focuses the next field.
      act(() => {
        opener.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        first.blur();
      });
      expect(keyboard()).toBe("true");
      act(() => {
        opener.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        opener.click();
        second.focus();
        vi.runAllTimers();
      });
      expect(keyboard()).toBe("true");

      // Tapping a button that focuses no field clears the carried keyboard once the click settles.
      act(() => {
        plain.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        second.blur();
        plain.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        plain.click();
        vi.runAllTimers();
      });
      expect(keyboard()).toBe("false");
    } finally {
      vi.useRealTimers();
      first.remove();
      opener.remove();
      second.remove();
      plain.remove();
    }
  });

  it("turned with the keyboard up on Android, which gives the whole height first: the keyboard goes down there", () => {
    // As the API 35 emulator reports it: upright 412×842, on its side 866×364, the keyboard laid out after the turn.
    viewport.width = 412;
    viewport.height = 842;
    inner = 842;
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      act(() => field.focus());
      resize(530, 530);
      expect(keyboard()).toBe("true");
      resize(364, 364, 866);
      resize(127, 127, 866);
      expect(keyboard()).toBe("true");
      // Back takes the keyboard down, the field keeps the focus.
      resize(364, 364, 866);
      expect(keyboard()).toBe("false");
      resize(842, 842, 412);
      expect(keyboard()).toBe("false");
      // On its side once more, a height seen there now.
      resize(530, 530);
      resize(364, 364, 866);
      resize(127, 127, 866);
      expect(keyboard()).toBe("true");
      resize(364, 364, 866);
      expect(keyboard()).toBe("false");
    } finally {
      field.remove();
    }
  });

  it("a window made shorter with nothing focused is not a keyboard (split screen, a quarter of the screen)", () => {
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      resize(674, 674);
      expect(appHeight()).toBe("674px");
      expect(keyboard()).toBe("false");
      // A field in the shorter window has the focus, and no keyboard comes up (a laptop).
      act(() => field.focus());
      expect(keyboard()).toBe("false");
      act(() => field.blur());
      resize(437, 437);
      expect(keyboard()).toBe("false");
      resize(874, 874);
      expect(keyboard()).toBe("false");
    } finally {
      field.remove();
    }
  });

  it("with no touch screen, a window made shorter while a field has the focus is not a keyboard (a narrow desktop window, 200 % zoom)", () => {
    touchPoints = 0;
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("input"));
    try {
      act(() => field.focus());
      // Another window stacked under it, devtools docked, full screen left.
      resize(574, 574);
      expect(appHeight()).toBe("574px");
      expect(keyboard()).toBe("false");
      // The field loses the focus, nothing resizes: the tab bar was left hidden until the next resize.
      act(() => field.blur());
      expect(keyboard()).toBe("false");
      act(() => field.focus());
      expect(keyboard()).toBe("false");
    } finally {
      field.remove();
    }
  });

  it("on a touch laptop, a window made shorter while a field has the focus is not a keyboard once the field loses it", () => {
    // A 2-in-1 or a Chromebook with its keyboard: a touch screen, the touchpad the primary pointer.
    touchPoints = 10;
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      ({ matches: query === "(pointer: fine)", media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);
    viewport.width = 700;
    viewport.height = 900;
    inner = 900;
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("input"));
    try {
      act(() => field.focus());
      resize(600, 600);
      expect(appHeight()).toBe("600px");
      expect(keyboard()).toBe("false");
      // The field loses the focus, nothing resizes: the tab bar was left hidden until the next resize.
      act(() => field.blur());
      expect(appHeight()).toBe("600px");
      expect(keyboard()).toBe("false");
    } finally {
      field.remove();
      vi.restoreAllMocks();
    }
  });

  it("a browser toolbar that slides away is not a keyboard", () => {
    renderHook(() => useViewportHeight());
    resize(800, 800);
    expect(keyboard()).toBe("false");
    resize(874, 874);
    expect(keyboard()).toBe("false");
  });

  it("a hardware keyboard's shortcut bar counts while a field has the focus", () => {
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      // An iPhone on its side: the bar leaves 334 of 402px, less than a keyboard takes.
      resize(402, 402, 874);
      act(() => field.focus());
      resize(334, 402, 874);
      expect(appHeight()).toBe("334px");
      expect(keyboard()).toBe("true");
      // The field loses the focus and the bar goes.
      act(() => field.blur());
      resize(402, 402, 874);
      expect(keyboard()).toBe("false");
      // Without a field, a gap that small is a toolbar sliding away.
      resize(334, 402, 874);
      expect(keyboard()).toBe("false");
    } finally {
      field.remove();
    }
  });

  it("keeps the shortcut bar once the phone turns, while iOS reports the whole height again", () => {
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      act(() => field.focus());
      resize(806);
      expect(appHeight()).toBe("806px");
      // On its side: iOS reports the whole screen, the bar still over the field.
      resize(402, 402, 874);
      expect(appHeight()).toBe("334px");
      expect(keyboard()).toBe("true");
      // And upright again.
      resize(806, 874, 402);
      resize(874, 874, 402);
      expect(appHeight()).toBe("806px");
      // Done: the field loses the focus, the bar goes, and nothing resizes.
      act(() => field.blur());
      expect(appHeight()).toBe("874px");
      expect(keyboard()).toBe("false");
      // A new focus with nothing covered and no turn is not a bar.
      act(() => field.focus());
      expect(appHeight()).toBe("874px");
      expect(keyboard()).toBe("false");
    } finally {
      field.remove();
    }
  });

  it("keeps the shortcut bar when focus moves between fields after the phone turns", () => {
    renderHook(() => useViewportHeight());
    const first = document.body.appendChild(document.createElement("input"));
    const label = document.body.appendChild(document.createElement("label"));
    label.textContent = "Confirm ";
    const second = label.appendChild(document.createElement("input"));
    try {
      act(() => first.focus());
      resize(806);
      expect(appHeight()).toBe("806px");
      // Turned on its side: iOS reports the whole height while the 68px shortcut bar stays up.
      resize(402, 402, 874);
      expect(appHeight()).toBe("334px");
      expect(keyboard()).toBe("true");

      // Direct field-to-field focus switch keeps the shortcut bar's 68px deduction.
      act(() => second.focus());
      expect(appHeight()).toBe("334px");
      expect(keyboard()).toBe("true");

      // A tap on a <label> blurs the active field on pointerdown before focusing the label's input.
      act(() => first.focus());
      act(() => {
        label.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        first.blur();
      });
      expect(appHeight()).toBe("334px");
      expect(keyboard()).toBe("true");
      act(() => {
        label.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        second.focus();
        label.click();
      });
      expect(appHeight()).toBe("334px");
      expect(keyboard()).toBe("true");

      // Tapping a plain button (Reply, Clear, Search) also blurs on pointerdown before click focuses the next field.
      vi.useFakeTimers();
      const button = document.body.appendChild(document.createElement("button"));
      try {
        act(() => {
          button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
          second.blur();
        });
        expect(appHeight()).toBe("334px");
        expect(keyboard()).toBe("true");
        act(() => {
          button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
          button.click();
          first.focus();
          vi.runAllTimers();
        });
        expect(appHeight()).toBe("334px");
        expect(keyboard()).toBe("true");
      } finally {
        button.remove();
        vi.useRealTimers();
      }

      // Leaving typing fields clears the bar synchronously, and focusing again starts clean.
      act(() => first.blur());
      expect(appHeight()).toBe("402px");
      expect(keyboard()).toBe("false");
      act(() => first.focus());
      expect(appHeight()).toBe("402px");
      expect(keyboard()).toBe("false");
    } finally {
      first.remove();
      label.remove();
    }
  });

  describe("back from the background, the keyboard gone with no resize heard", () => {
    /** The page in the background, or shown again: its visibility, and the window's focus as it comes back. */
    function visibility(state: "hidden" | "visible") {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
        if (state === "visible") window.dispatchEvent(new FocusEvent("focus"));
      });
    }
    afterEach(() => { Reflect.deleteProperty(document, "visibilityState"); vi.useRealTimers(); });

    it("is measured again as the page shows", () => {
      renderHook(() => useViewportHeight());
      resize(538);
      expect(keyboard()).toBe("true");
      visibility("hidden");
      viewport.height = 874;
      visibility("visible");
      expect(appHeight()).toBe("874px");
      expect(keyboard()).toBe("false");
    });

    it("and again while iOS settles: the keyboard's height a moment longer, then the whole one unheard", () => {
      vi.useFakeTimers();
      renderHook(() => useViewportHeight());
      resize(538);
      visibility("hidden");
      visibility("visible");
      expect(keyboard()).toBe("true");
      viewport.height = 874;
      act(() => { vi.advanceTimersByTime(1000); });
      expect(appHeight()).toBe("874px");
      expect(keyboard()).toBe("false");
    });
  });

  it("starts over when the phone turns", () => {
    renderHook(() => useViewportHeight());
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      act(() => field.focus());
      // Landscape: a much shorter screen, with no keyboard.
      resize(402, 402, 874);
      expect(keyboard()).toBe("false");
      resize(180, 180, 874);
      expect(keyboard()).toBe("true");
    } finally {
      field.remove();
    }
  });
});

describe("the focused field and the keyboard", () => {
  /** A text field at `top`..`top + 40` in the page, focused, whose scrolling the test watches. */
  function field(top: number) {
    const input = document.body.appendChild(document.createElement("input"));
    input.getBoundingClientRect = () => ({ top, bottom: top + 40, left: 0, right: 300, width: 300, height: 40, x: 0, y: top, toJSON() {} });
    input.scrollIntoView = vi.fn();
    input.focus();
    return input;
  }
  const frame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  afterEach(() => { document.body.innerHTML = ""; });

  it("brings a field the keyboard came up over into what is left", async () => {
    renderHook(() => useViewportHeight());
    const low = field(675);
    resize(471);
    await frame();
    expect(low.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  });

  it("leaves a field already in view where it is", async () => {
    renderHook(() => useViewportHeight());
    const high = field(132);
    resize(471);
    await frame();
    expect(high.scrollIntoView).not.toHaveBeenCalled();
  });
});

describe("installed", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "standalone");
    delete document.documentElement.dataset.standalone;
  });

  it("says so on the page, which then is as tall as the screen (apps/ui/src/index.css)", () => {
    renderHook(() => useViewportHeight());
    expect(document.documentElement.dataset.standalone).toBe("false");
    Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    renderHook(() => useViewportHeight());
    expect(document.documentElement.dataset.standalone).toBe("true");
  });
});
