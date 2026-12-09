import { expect, test } from "@playwright/test";
import { reloadKeepsLines, shaped, touchStays } from "./reload-place";

/**
 * A phone reader who reloads the home mid-page finds what they were reading, not the spot the old offset is at in
 * the server's page, whose chapters have another height (stage.tsx).
 */
for (const at of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
  test(`a phone reader ${at * 100}% down the home keeps their lines over a reload`, async ({ page }) => {
    await reloadKeepsLines(page, at);
  });
}

/**
 * Leaving the home keeps the reader's place without measuring the page: in pagehide Chromium has it to lay out anew,
 * and a whole page's layout there holds the next page back (on a phone, about a tenth of a second).
 */
test("a phone reader leaving the home mid-page keeps their place without measuring the page", async ({ page }) => {
  await page.addInitScript(touchStays);
  await page.addInitScript(() => {
    let reads = 0;
    const count = <T extends object>(on: T, name: keyof T) => {
      const read = on[name] as (...args: unknown[]) => unknown;
      (on as Record<keyof T, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
        reads++;
        return read.apply(this, args);
      };
    };
    count(Document.prototype, "elementFromPoint");
    count(Element.prototype, "getBoundingClientRect");
    count(Element.prototype, "getClientRects");
    count(window, "getComputedStyle");
    // Added before the page's own listeners, so it runs first; the page's last one (below) reads the count.
    addEventListener("pagehide", () => (reads = 0));
    (window as unknown as { readsOnHide: () => number }).readsOnHide = () => reads;
  });
  await page.goto("/", { waitUntil: "load" });
  await page.waitForFunction(shaped);
  await page.waitForTimeout(1500);
  await page.mouse.move(200, 200);
  await page.evaluate(() => scrollTo({ top: Math.round((document.documentElement.scrollHeight - innerHeight) * 0.5), behavior: "instant" }));
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(1500);
  await page.evaluate(() =>
    addEventListener("pagehide", () => sessionStorage.setItem("reads-on-hide", String((window as unknown as { readsOnHide: () => number }).readsOnHide()))),
  );

  await page.goto("/privacy", { waitUntil: "load" });
  const { reads, kept } = await page.evaluate(() => ({ reads: sessionStorage.getItem("reads-on-hide"), kept: sessionStorage.getItem("ghostly.home.place") }));
  expect(kept, "the place kept for a step back").not.toBeNull();
  expect(reads, "sizes and offsets read on the way out").toBe("0");
});
