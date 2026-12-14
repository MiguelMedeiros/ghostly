import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/*
 * The phone's Settings tab carries the active profile's dot at its icon's corner. It was placed 1.25rem from the icon's
 * left, so the browser's text size moved it: at 200 % (WCAG 1.4.4) it sat 16px past the 24px icon, and on a 320 or
 * 360 px phone half of it was past the screen's edge. Held in px, as the icon is, it stays at the icon's corner.
 */

/** The browser's default text size, as its settings set it (rem follows it). */
async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
  await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(px);
}

async function useLanguage(page: Page, language: string): Promise<void> {
  await page.evaluate((language) => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
  }, language);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
}

/** Where the dot sits: its offset from the Settings icon's left edge, and whether it is whole inside the tab. */
const dotPlace = (page: Page) => page.getByTestId("mobile-tab-settings").evaluate((tab) => {
  const icon = tab.querySelector("svg")!.getBoundingClientRect();
  const dot = tab.querySelector("[data-testid=mobile-tab-profile]")!.getBoundingClientRect();
  const box = tab.getBoundingClientRect();
  return {
    fromIcon: Math.round(dot.left - icon.left),
    inside: dot.left >= box.left - 0.5 && dot.right <= box.right + 0.5 && dot.left >= 0 && dot.right <= innerWidth + 0.5,
  };
});

test("on a phone at a doubled text size, the Settings tab's profile dot stays at its icon's corner, on the screen", { tag: ["@feature:app.accessibility", "@feature:app.mobile-layout", "@feature:profiles.switcher"] }, async ({ peer }) => {
  const { page } = await peer("tab-profile", { mobile: true, viewport: { width: 320, height: 640 } });
  await page.getByTestId("mobile-tab-settings").click();
  await expect(page.getByTestId("mobile-tab-profile")).toBeVisible();
  const usual = await dotPlace(page);
  expect(usual.inside).toBe(true);

  for (const language of ["en", "ar"]) {
    await useLanguage(page, language);
    for (const width of [320, 360]) {
      await page.setViewportSize({ width, height: 640 });
      await textSize(page, 32);
      await expect.soft.poll(() => dotPlace(page), `${language}, ${width} px`).toEqual(usual);
    }
  }
});
