import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/*
 * Forwarding on a 375 px phone with the browser's text size at 200 % (WCAG 1.4.4): the select bar and the Forward to…
 * dialog. The select bar's Forward kept its whole label on the count's line and ran off the screen's edge (x 234-433 in
 * English, 286-510 in French), where nothing scrolls to it; the dialog's footer kept its hint, Cancel and Send on one
 * line and squeezed the hint to one letter a line in French. Both wrap their buttons now. A group of one has the same
 * bar and dialog as a 1:1 chat (useForwarding) and needs no contact.
 */
const PHONE = { width: 375, height: 667 };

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

/** The buttons under `selector` that stand past the screen's sides: none when it holds them all. */
const buttonsOff = (page: Page, selector: string) => page.evaluate((selector) => {
  const out: string[] = [];
  for (const button of document.querySelectorAll<HTMLElement>(`${selector} button`)) {
    const own = button.getBoundingClientRect();
    if (own.width && (own.left < -0.5 || own.right > innerWidth + 0.5)) out.push(`"${button.textContent?.trim()}" at ${Math.round(own.left)}-${Math.round(own.right)}`);
  }
  return out;
}, selector);

test("on a phone at a doubled text size, the select bar and Forward to… keep their buttons on the screen and their hint readable", { tag: ["@feature:app.accessibility", "@feature:app.mobile-layout", "@feature:chat.forward"] }, async ({ peer }) => {
  const { page } = await peer("forward-text-size", { mobile: true, viewport: PHONE });
  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  await page.getByTestId("new-group-name").fill("Clube do livro");
  await page.getByTestId("new-group-create").click();
  await page.getByTestId("group-share-dialog").getByTestId("group-share-done").click();
  await expect(page.getByTestId("group-chat")).toHaveAttribute("data-status", "active");
  const box = page.getByPlaceholder("Message…");
  await box.fill("the meeting moved to Thursday");
  await box.press("Enter");
  const row = page.locator("[data-message-row]").filter({ hasText: "the meeting moved to Thursday" }).last();
  await expect(row).toBeVisible();
  await textSize(page, 32);

  for (const language of ["en", "fr", "ar"]) {
    await useLanguage(page, language);
    // Still 32 px after the reload: at 16 px every check below would pass on the old layout too.
    await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(32);
    await row.hover();
    await row.getByTestId("message-options").click({ force: true });
    await page.getByTestId("message-select-start").click();
    await expect(page.getByTestId("select-forward")).toBeEnabled();
    expect.soft(await buttonsOff(page, "[data-testid=select-bar]"), `${language}: select bar`).toEqual([]);

    await page.getByTestId("select-forward").click();
    const hint = page.getByTestId("forward-chosen");
    await expect(hint).toBeVisible();
    expect.soft(await buttonsOff(page, "[data-testid=forward-dialog]"), `${language}: Forward to…`).toEqual([]);
    // The hint keeps a line's width: squeezed beside the buttons it was 20 px, a letter a line.
    expect.soft((await hint.boundingBox())!.width, `${language}: the hint's width`).toBeGreaterThan(120);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("forward-dialog")).toHaveCount(0);
    await page.getByTestId("select-cancel").click();
    await expect(page.getByTestId("select-bar")).toHaveCount(0);
  }
});
