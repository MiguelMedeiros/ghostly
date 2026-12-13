import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { serveStore } from "../support/appStore";

/*
 * The Apps page on a 375 px phone with the browser's text size at 200 % (WCAG 1.4.4): a built-in app's row has Remove
 * and Open side by side. Their pair never wrapped, so in Portuguese "Remover" pushed "Abrir" past the row and the
 * screen's edge, where nothing scrolls to it. The pair wraps now, Open under Remove when both don't fit.
 */
const PHONE = { width: 375, height: 740 };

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

/** The row's buttons that stand past its padding box or the screen: none when it holds them all. */
const buttonsOut = (page: Page) => page.getByTestId("built-in-app").first().evaluate((row) => {
  const box = row.getBoundingClientRect(), style = getComputedStyle(row);
  const start = box.left + parseFloat(style.paddingLeft) - 0.5, end = box.right - parseFloat(style.paddingRight) + 0.5;
  const out: string[] = [];
  for (const button of row.querySelectorAll<HTMLElement>("button")) {
    const own = button.getBoundingClientRect();
    if (own.left < start || own.right > end || own.left < 0 || own.right > innerWidth)
      out.push(`"${button.textContent?.trim()}" at ${Math.round(own.left)}-${Math.round(own.right)}, the row holds ${Math.round(start)}-${Math.round(end)}`);
  }
  return out;
});

test("on a phone at a doubled text size, a built-in app's Remove and Open stay inside its row in every language", { tag: ["@feature:app.accessibility", "@feature:app.mobile-layout", "@feature:apps.built-in"] }, async ({ peer }) => {
  const { context, page } = await peer("built-in-row", { mobile: true, viewport: PHONE, offlineMainnet: true });
  await serveStore(context, { files: new Map() });
  await context.addInitScript(() => {
    try { localStorage.setItem("ghostly-test-built-in-apps", "on"); } catch { /* opaque origin */ }
  });
  await page.goto("/#/apps");
  await textSize(page, 32);

  for (const language of ["en", "pt", "fr", "es", "it", "ar"]) {
    await useLanguage(page, language);
    await expect(page.getByTestId("built-in-app-open").first()).toBeVisible();
    expect.soft(await buttonsOut(page), language).toEqual([]);
  }
});
