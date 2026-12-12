import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/*
 * The device dialogs on a phone with the browser's text size at 200 % (WCAG 1.4.4). Their title sat beside the × on one
 * line, and the ×'s box, the gap and the dialog's padding grow with the text: the title was left less room than one of
 * its words, which it broke ("dispositiv / o" at 375 px; at 320 px also "Adicionar", "Aggiungi", "Ajouter"). The × goes
 * above the title then, as in Join. Add a device stands for every dialog in the same frame (Remove, Rename, Take over...).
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
  await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
}

/** The title's words drawn on more than one line. */
const brokenWords = (page: Page) => page.locator("dialog[open] h2").evaluate((title) => {
  const text = title.firstChild as Text;
  const broken: string[] = [];
  for (const match of text.data.matchAll(/\S+/g)) {
    const range = document.createRange();
    range.setStart(text, match.index);
    range.setEnd(text, match.index + match[0].length);
    const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
    if (lines.size > 1) broken.push(match[0]);
  }
  return broken;
});

for (const width of [320, 375]) {
  test(`on a ${width} px phone at a doubled text size, Add a device's title keeps each word whole and its × inside the dialog`, { tag: ["@feature:app.accessibility", "@feature:app.mobile-layout", "@feature:devices.enroll"] }, async ({ peer }) => {
    const { page } = await peer(`device-title-${width}`, { mobile: true, viewport: { width, height: 667 } });
    await page.goto("/#/profile");
    await textSize(page, 32);
    for (const language of ["pt", "es", "it", "fr"]) {
      await useLanguage(page, language);
      await page.getByTestId("device-add-open").click();
      const dialog = page.getByTestId("device-add");
      await expect(dialog.locator("h2")).toBeVisible();
      expect.soft(await brokenWords(page), `${language}: words broken across lines`).toEqual([]);
      const [close, box] = await Promise.all([dialog.locator("button").first().boundingBox(), dialog.boundingBox()]);
      expect.soft(close!.x, `${language}: the × inside the dialog`).toBeGreaterThanOrEqual(box!.x);
      expect.soft(close!.x + close!.width, `${language}: the × inside the dialog`).toBeLessThanOrEqual(box!.x + box!.width);
      expect.soft(Math.min(close!.width, close!.height), `${language}: the ×'s size`).toBeGreaterThanOrEqual(44);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
  });
}
