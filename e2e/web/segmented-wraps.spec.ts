import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/*
 * The shared Segmented choice kept each option on one line: on a 375 px phone at a larger browser text size (Chrome's
 * Font size) PLS Escrow Studio's collateral option "2-of-3 + CSV Recovery (taproot-csv-v1)" ran from 74 to 615 px in
 * English, and off the left side in Arabic; Market's listing status ran past too, and the Studio's body scrolled
 * sideways. Wider than its row, an option wraps its words.
 */
const PHONE = { width: 375, height: 667 };

async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: px } });
}

async function useLanguage(page: Page, language: string): Promise<void> {
  await page.evaluate((language) => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
  }, language);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
}

/** The options of the choices in the Studio's body past its sides, as "words: left..right", and how far the body scrolls sideways. */
function outside(page: Page): Promise<{ options: string[]; sideways: number }> {
  return page.getByTestId("pls-studio-body").evaluate((body) => {
    const box = body.getBoundingClientRect();
    const options = [...body.querySelectorAll<HTMLElement>("[role=radiogroup] [role=radio]")]
      .map((option) => ({ option, at: option.getBoundingClientRect() }))
      .filter(({ at }) => at.width > 1 && (at.left < box.left - 0.5 || at.right > box.right + 0.5))
      .map(({ option, at }) => `${option.textContent!.trim()}: ${Math.round(at.left)}..${Math.round(at.right)} of ${Math.round(box.left)}..${Math.round(box.right)}`);
    return { options, sideways: body.scrollWidth - body.clientWidth };
  });
}

test("a phone at 150% and 200% text size: a Segmented choice's long option wraps inside the screen (PLS Escrow Studio's collateral and listing status)", { tag: ["@feature:app.accessibility", "@feature:app.mobile-layout", "@feature:apps.pls-escrow-studio"] }, async ({ peer }) => {
  const { page } = await peer("segmented-wraps", { mobile: true, viewport: PHONE });
  for (const language of ["en", "fr", "ar"]) {
    await useLanguage(page, language);
    for (const px of [24, 32]) {
      await textSize(page, px);
      await page.evaluate(() => { location.hash = "#/apps"; });
      await page.getByTestId("studio-app-pls-escrow-open").click();
      await expect(page.getByTestId("pls-escrow-studio")).toBeVisible();
      if (!(await page.getByTestId("pls-tab-builder").isVisible())) await page.getByTestId("pls-studio-dev-toggle").click();
      for (const tab of ["builder", "market"]) {
        await page.getByTestId(`pls-tab-${tab}`).click();
        await expect(page.getByTestId(`pls-tab-${tab}`)).toHaveAttribute("aria-selected", "true");
        const { options, sideways } = await outside(page);
        expect.soft(options, `${language} at ${px}px: ${tab}'s options`).toEqual([]);
        expect.soft(sideways, `${language} at ${px}px: ${tab} scrolls sideways`).toBeLessThanOrEqual(0);
      }
      await page.getByTestId("pls-studio-close").click();
      await expect(page.getByTestId("pls-escrow-studio")).toBeHidden();
    }
  }
});
