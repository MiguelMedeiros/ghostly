import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { STORE_URL, serveStore, testStore } from "../support/appStore";

/*
 * A store listing a newer version of an app installed at another says which one is installed, beside its Update. The
 * installed version is as long as its publisher wrote it (a bundle allows 64 characters, one word with no space): on a
 * 375 px phone that line ran past the row's end, its last characters cut off by the store's box, at the usual text
 * size and at the browser's doubled one, in English and in Arabic.
 */
const PHONE = { width: 375, height: 812 };
const VERSION = "1.2.0-beta.3+20261106.a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5";

async function useLanguage(page: Page, language: string): Promise<void> {
  await page.evaluate((language) => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
  }, language);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
}

/** The browser's default text size, as its settings set it (rem follows it). */
async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
  await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(px);
}

test("on a phone, a store's line naming the installed version beside Update stays inside its row", { tag: ["@feature:apps.page", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  expect(VERSION).toHaveLength(64);
  const ana = await peer("ana", { mobile: true, viewport: PHONE });
  const served = await testStore({ version: VERSION });
  await serveStore(ana.context, served);
  const page = ana.page;
  await page.goto("/#/apps");
  await page.getByTestId("apps-add").click();
  await page.getByTestId("apps-add-url").fill(STORE_URL);
  await page.getByTestId("apps-add-check").click();
  await page.getByTestId("apps-add-store-confirm").click();
  const block = page.getByTestId("app-store").filter({ hasText: served.storeName });
  await block.getByTestId("app-listing-install").click();
  await page.getByTestId("app-install").getByTestId("app-install-confirm").click();
  await expect(page.getByTestId("installed-app")).toContainText(VERSION);
  // The store now lists a newer version, which asks for more (so the update check leaves it to the person).
  served.files = (await testStore({ version: "1.3.0", sequence: 2, permissions: ["chat", "name"] })).files;

  for (const language of ["en", "ar"]) {
    await useLanguage(page, language);
    await block.getByTestId("app-store-refresh").click();
    const row = block.getByTestId("app-listing");
    await expect(row.getByTestId("app-listing-update")).toBeVisible();
    for (const size of [16, 32]) {
      await textSize(page, size);
      await row.scrollIntoViewIfNeeded();
      const have = row.getByTestId("app-listing-have");
      await expect(have).toContainText(VERSION);
      // The line's box and every character of it inside the row's padding: none runs past the row's end, cut off.
      const { line, text, inner } = await have.evaluate((element) => {
        const li = element.closest("li")!, style = getComputedStyle(li), outer = li.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        const pick = ({ left, right }: DOMRect) => ({ left: Math.round(left), right: Math.round(right) });
        const text = [...range.getClientRects()].map(pick);
        return {
          line: pick(element.getBoundingClientRect()), text: { left: Math.min(...text.map((r) => r.left)), right: Math.max(...text.map((r) => r.right)) },
          inner: { left: Math.round(outer.left + parseFloat(style.paddingLeft)), right: Math.round(outer.right - parseFloat(style.paddingRight)) },
        };
      });
      expect.soft(line.left, `${language} at ${size}px: the line starts in its row`).toBeGreaterThanOrEqual(inner.left - 1);
      expect.soft(line.right, `${language} at ${size}px: the line ends in its row`).toBeLessThanOrEqual(inner.right + 1);
      expect.soft(text.left, `${language} at ${size}px: its text starts in its row`).toBeGreaterThanOrEqual(inner.left - 1);
      expect.soft(text.right, `${language} at ${size}px: its text ends in its row`).toBeLessThanOrEqual(inner.right + 1);
      // Update, under it, is on the screen whole.
      const update = await row.getByTestId("app-listing-update").evaluate((button) => button.getBoundingClientRect());
      expect.soft(update.left, `${language} at ${size}px: Update starts on the screen`).toBeGreaterThanOrEqual(0);
      expect.soft(update.right, `${language} at ${size}px: Update ends on the screen`).toBeLessThanOrEqual(PHONE.width);
    }
    await textSize(page, 16);
  }
});
