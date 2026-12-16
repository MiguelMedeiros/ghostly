import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { STORE_URL, serveStore, testStore, type TestStore } from "../support/appStore";

/*
 * An app's version is as long as its publisher wrote it (a bundle allows 64 characters, one word with no space). On a
 * 375 px phone, two lines naming one ran past their box, at the usual text size and at the browser's doubled one, in
 * English and in Arabic: a store's "Version <x> installed" beside the Update of a newer version, its end cut off by the
 * store's box (its start off the screen in Arabic), and the installed app's "Version <x> is ready." for an update
 * waiting, off the screen's edge.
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

/** Chess installed from the test store at `installed`; the store then lists a newer version that asks for more (so the update check leaves it to the person). */
async function newerListed(page: Page, served: TestStore, installed: string, newer: string): Promise<Locator> {
  await page.goto("/#/apps");
  await page.getByTestId("apps-add").click();
  await page.getByTestId("apps-add-url").fill(STORE_URL);
  await page.getByTestId("apps-add-check").click();
  await page.getByTestId("apps-add-store-confirm").click();
  const block = page.getByTestId("app-store").filter({ hasText: served.storeName });
  await block.getByTestId("app-listing-install").click();
  await page.getByTestId("app-install").getByTestId("app-install-confirm").click();
  await expect(page.getByTestId("installed-app")).toContainText(installed);
  served.files = (await testStore({ version: newer, sequence: 2, permissions: ["chat", "name"] })).files;
  return block;
}

/** `line`'s box and every character of it inside `box`'s padding: none runs past its end, cut off or off the screen. */
async function expectInside(line: Locator, box: string, what: string): Promise<void> {
  const { shown, text, inner } = await line.evaluate((element, box) => {
    const outer = element.closest<HTMLElement>(box)!, style = getComputedStyle(outer), edges = outer.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const pick = ({ left, right }: DOMRect) => ({ left: Math.round(left), right: Math.round(right) });
    const rects = [...range.getClientRects()].map(pick);
    return {
      shown: pick(element.getBoundingClientRect()), text: { left: Math.min(...rects.map((r) => r.left)), right: Math.max(...rects.map((r) => r.right)) },
      inner: { left: Math.round(edges.left + parseFloat(style.paddingLeft)), right: Math.round(edges.right - parseFloat(style.paddingRight)) },
    };
  }, box);
  expect.soft(shown.left, `${what}: the line starts in its box`).toBeGreaterThanOrEqual(inner.left - 1);
  expect.soft(shown.right, `${what}: the line ends in its box`).toBeLessThanOrEqual(inner.right + 1);
  expect.soft(text.left, `${what}: its text starts in its box`).toBeGreaterThanOrEqual(inner.left - 1);
  expect.soft(text.right, `${what}: its text ends in its box`).toBeLessThanOrEqual(inner.right + 1);
}

test("on a phone, a store's line naming the installed version beside Update stays inside its row", { tag: ["@feature:apps.page", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  expect(VERSION).toHaveLength(64);
  const ana = await peer("ana", { mobile: true, viewport: PHONE });
  const served = await testStore({ version: VERSION });
  await serveStore(ana.context, served);
  const page = ana.page;
  const block = await newerListed(page, served, VERSION, "1.3.0");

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
      await expectInside(have, "li", `${language} at ${size}px`);
      // Update, under it, is on the screen whole.
      const update = await row.getByTestId("app-listing-update").evaluate((button) => button.getBoundingClientRect());
      expect.soft(update.left, `${language} at ${size}px: Update starts on the screen`).toBeGreaterThanOrEqual(0);
      expect.soft(update.right, `${language} at ${size}px: Update ends on the screen`).toBeLessThanOrEqual(PHONE.width);
    }
    await textSize(page, 16);
  }
});

test("on a phone, an installed app's update waiting says its version inside its box", { tag: ["@feature:apps.page", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const ana = await peer("ana", { mobile: true, viewport: PHONE });
  const served = await testStore();
  await serveStore(ana.context, served);
  const page = ana.page;
  await newerListed(page, served, "1.2.0", VERSION);

  for (const language of ["en", "ar"]) {
    await useLanguage(page, language);
    // The page's update check finds the newer version; the app's screen offers it.
    await expect(page.getByTestId("installed-app")).toContainText(language === "ar" ? "تحديث بانتظارك" : "Update waiting for you", { timeout: 30_000 });
    for (const size of [16, 32]) {
      await textSize(page, size);
      await page.getByTestId("installed-app").getByRole("button").first().click();
      const update = page.getByTestId("app-update");
      await update.scrollIntoViewIfNeeded();
      const line = update.locator("p").first();
      await expect(line).toContainText(VERSION);
      await expectInside(line, "[data-testid=app-update]", `${language} at ${size}px`);
      await page.keyboard.press("Escape");
      await expect(update).toBeHidden();
    }
    await textSize(page, 16);
  }
});
