import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { STORE_URL, serveStore, testStore } from "../support/appStore";

/*
 * The install screen of an app that asks for the internet, on a 320 px phone with the browser's text size doubled
 * (Chrome's Settings → Font size): its line "Downloads from raw.githubusercontent.com, which sees your IP address." held
 * the host as one word that did not wrap, so it ran past the screen's end (its left one in Arabic) and the whole screen
 * scrolled sideways.
 */
const PHONE = { width: 320, height: 640 };

/** The browser's default text size, as its settings set it (rem follows it). */
async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
  await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(px);
}

async function settings(page: Page, values: { language?: string }): Promise<void> {
  await page.evaluate((values) => localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}"), ...values })), values);
  await page.reload();
}

test("on a 320 px phone at a doubled text size, the install screen's \"Downloads from <host>\" line wraps and the screen does not scroll sideways, in English and Arabic", { tag: ["@feature:apps.page", "@feature:app.accessibility", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const store = await testStore({ permissions: ["chat", "internet"] });
  const ana = await peer("ana", { mobile: true, viewport: PHONE });
  await serveStore(ana.context, store);
  const page = ana.page;
  await page.goto("/#/apps");
  await page.getByTestId("apps-add").click();
  await page.getByTestId("apps-add-url").fill(STORE_URL);
  await page.getByTestId("apps-add-check").click();
  await page.getByTestId("apps-add-store-confirm").click();
  const listing = page.getByTestId("app-store").filter({ hasText: store.storeName }).getByTestId("app-listing-install");
  await expect(listing).toBeVisible();

  for (const language of ["en", "ar"]) {
    await settings(page, { language });
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    await textSize(page, 32);
    await listing.click();
    const screen = page.getByTestId("app-install");
    const line = screen.getByTestId("app-ip-line");
    await expect(line).toContainText("raw.githubusercontent.com");

    // The line's words start and end inside the screen, and nothing in it scrolls sideways.
    const { left, right, boxLeft, boxRight, scrolls, holds } = await line.evaluate((el, screenEl) => {
      const box = screenEl as HTMLElement;
      const range = document.createRange();
      range.selectNodeContents(el);
      const r = range.getBoundingClientRect(), outer = box.getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(r.right), boxLeft: Math.round(outer.left), boxRight: Math.round(outer.right), scrolls: box.scrollWidth, holds: box.clientWidth };
    }, await screen.elementHandle());
    expect.soft(left, `${language}: the line starts inside the screen`).toBeGreaterThanOrEqual(boxLeft);
    expect.soft(right, `${language}: the line ends inside the screen`).toBeLessThanOrEqual(boxRight);
    expect.soft(scrolls, `${language}: the install screen's width`).toBeLessThanOrEqual(holds);
    await line.scrollIntoViewIfNeeded();
    await screen.screenshot({ path: test.info().outputPath(`install-320-32px-${language}.png`) });
    await page.keyboard.press("Escape");
    await expect(screen).toBeHidden();
  }
});
