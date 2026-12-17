import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { STORE_URL, serveStore, testStore } from "../support/appStore";

/*
 * The install screen of an app that asks for the internet, on a 320 px phone with the browser's text size doubled
 * (Chrome's Settings → Font size): its line "Downloads from raw.githubusercontent.com, which sees your IP address." held
 * the host as one word that did not wrap, so it ran past the screen's end and the whole screen scrolled sideways.
 */
const PHONE = { width: 320, height: 640 };

/** The browser's default text size, as its settings set it (rem follows it). */
async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
  await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(px);
}

test("on a 320 px phone at a doubled text size, the install screen's \"Downloads from <host>\" line wraps and the screen does not scroll sideways", { tag: ["@feature:apps.page", "@feature:app.accessibility", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const store = await testStore({ permissions: ["chat", "internet"] });
  const ana = await peer("ana", { mobile: true, viewport: PHONE });
  await serveStore(ana.context, store);
  const page = ana.page;
  await page.goto("/#/apps");
  await textSize(page, 32);
  await page.getByTestId("apps-add").click();
  await page.getByTestId("apps-add-url").fill(STORE_URL);
  await page.getByTestId("apps-add-check").click();
  await page.getByTestId("apps-add-store-confirm").click();
  await page.getByTestId("app-store").filter({ hasText: store.storeName }).getByTestId("app-listing-install").click();
  const screen = page.getByTestId("app-install");
  const line = screen.getByTestId("app-ip-line");
  await expect(line).toContainText("raw.githubusercontent.com");

  // The line's words end inside the screen, and nothing in it scrolls sideways.
  const { lineEnd, end, scrolls, holds } = await line.evaluate((el, box) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const outer = (box as HTMLElement).getBoundingClientRect();
    return { lineEnd: Math.round(range.getBoundingClientRect().right), end: Math.round(outer.right), scrolls: (box as HTMLElement).scrollWidth, holds: (box as HTMLElement).clientWidth };
  }, await screen.elementHandle());
  expect.soft(lineEnd, "the line's words end inside the screen").toBeLessThanOrEqual(end);
  expect(scrolls, "the install screen's width").toBeLessThanOrEqual(holds);
});
