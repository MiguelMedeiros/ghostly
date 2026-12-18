// covers: apps.linked-files, app.mobile-layout, app.accessibility
import { afterEach, describe, expect, it, vi } from "vitest";
import { sheet } from "../../lib/apps/webFiles";

/**
 * The client's own sheet for an app's files (Choose files / Allow again) is built on the page's body, outside the
 * root's padding. On a phone its buttons take a thumb's 44px, its layer clears the notch and the home bar, its button
 * row wraps at large text, and its first button looks off while it is off (the moment after it shows, and while the
 * browser's picker is up). happy-dom lays nothing out: this reads the classes and the state.
 */
const SAFE = [
  "pt-[max(1rem,env(safe-area-inset-top))]",
  "pb-[max(1rem,env(safe-area-inset-bottom))]",
  "pl-[max(1rem,env(safe-area-inset-left))]",
  "pr-[max(1rem,env(safe-area-inset-right))]",
];

/** Waits for the history to settle: closing a sheet goes back over its layer's entry. */
const settled = () => new Promise<void>((resolve) => { const done = () => { removeEventListener("popstate", done); resolve(); }; addEventListener("popstate", done); setTimeout(done, 200); });

afterEach(async () => {
  await settled();
  document.body.replaceChildren();
});

const open = (testId: string) => {
  let answer: (value: unknown) => void = () => {};
  const picking = new Promise<unknown>((resolve) => { answer = resolve; });
  const asked = sheet({ title: "Cinema asks to read files", note: "Nothing is copied.", secondary: "Cancel", primary: "Choose files", testId, act: () => picking });
  const layer = document.querySelector<HTMLElement>(`[data-testid=${testId}]`)!;
  return {
    layer,
    box: layer.querySelector<HTMLElement>("[role=dialog]")!,
    cancel: layer.querySelector<HTMLButtonElement>("[data-testid=app-files-cancel]")!,
    choose: layer.querySelector<HTMLButtonElement>("[data-testid=app-files-choose]")!,
    answer,
    asked,
  };
};

describe("the linked-files sheet on a phone", () => {
  it.each(["app-files-sheet", "app-files-again"])("%s: its layer clears the safe areas, and the sheet is no taller than what that leaves", async (testId) => {
    const { layer, box, cancel, asked } = open(testId);
    expect(layer).toHaveClass("fixed", "inset-0", ...SAFE);
    expect(layer.className).not.toMatch(/(^|\s)p-4(\s|$)/);
    expect(box.className).toMatch(/(^|\s)max-h-(full|\[min\([^\]]*,100%\)\])(\s|$)/);
    cancel.click();
    await expect(asked).resolves.toBeNull();
  });

  it("Cancel and the first button take a 44px tap on a touch screen, and their row wraps at large text", async () => {
    const { cancel, choose, asked } = open("app-files-sheet");
    for (const button of [cancel, choose]) expect(button).toHaveClass("touch:min-h-11", "touch:min-w-[44px]");
    expect(choose.parentElement).toBe(cancel.parentElement);
    expect(cancel.parentElement).toHaveClass("flex", "flex-wrap");
    cancel.click();
    await expect(asked).resolves.toBeNull();
  });

  it("the first button is dimmed while it is off: the moment after the sheet shows, and while the picker is up", async () => {
    const { choose, answer, asked } = open("app-files-sheet");
    expect(choose).toHaveClass("disabled:opacity-40");
    // Off as it shows: a click the person was already making is not an answer.
    expect(choose.disabled).toBe(true);
    await vi.waitFor(() => expect(choose.disabled).toBe(false));
    choose.click();
    // Off again while the browser's picker is up, and still drawn dimmed.
    expect(choose.disabled).toBe(true);
    expect(choose).toHaveClass("disabled:opacity-40");
    answer("picked");
    await expect(asked).resolves.toBe("picked");
  });
});
