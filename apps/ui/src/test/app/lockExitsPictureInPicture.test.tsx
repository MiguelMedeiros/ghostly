import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LockScreenProvider, useLockScreen } from "../../contexts/LockScreenContext";
import { handOverUnlock } from "../../lib/lockHandover";
import { activeProfileId } from "../../lib/profiles";
import { renderApp } from "../render";

// covers: settings.lock.now

function Probe() {
  const { isLocked, lock } = useLockScreen();
  return <button data-testid="lock" onClick={lock}>{String(isLocked)}</button>;
}

/** The browser's picture-in-picture, as far as the page sees it: the element shown there, and leaving it. */
function pictureInPicture(element: Element | null) {
  const exit = vi.fn(() => Promise.resolve());
  Object.defineProperty(document, "pictureInPictureElement", { configurable: true, get: () => element });
  Object.defineProperty(document, "exitPictureInPicture", { configurable: true, value: exit });
  return exit;
}

describe("a video in picture-in-picture when the profile locks", () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    delete (document as { pictureInPictureElement?: unknown }).pictureInPictureElement;
    delete (document as { exitPictureInPicture?: unknown }).exitPictureInPicture;
  });

  function renderUnlocked() {
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: "x", timeoutMinutes: 5 } }));
    handOverUnlock(activeProfileId(), "x");
    renderApp(<LockScreenProvider><Probe /></LockScreenProvider>);
    expect(screen.getByTestId("lock").textContent).toBe("false");
  }

  it("leaves it: its window floats over the lock otherwise, and plays from there", () => {
    const exit = pictureInPicture(document.createElement("video"));
    renderUnlocked();
    expect(exit).not.toHaveBeenCalled();
    act(() => { fireEvent.click(screen.getByTestId("lock")); });
    expect(screen.getByTestId("lock").textContent).toBe("true");
    expect(exit).toHaveBeenCalledOnce();
  });

  it("asks nothing of the browser when nothing is in it", () => {
    const exit = pictureInPicture(null);
    renderUnlocked();
    act(() => { fireEvent.click(screen.getByTestId("lock")); });
    expect(screen.getByTestId("lock").textContent).toBe("true");
    expect(exit).not.toHaveBeenCalled();
  });
});
