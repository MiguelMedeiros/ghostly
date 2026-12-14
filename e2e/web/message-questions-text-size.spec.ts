import type { Page } from "@playwright/test";
import { chat, connect, expect, link, say, test } from "../support/fixtures";

/*
 * A message's Delete question and its Details footer on a 375 px phone with the browser's text size at 200 % (WCAG
 * 1.4.4). In French the question's Annuler and Supprimer shared one line that never wrapped, so Annuler started 16 px
 * past the screen's start edge; and the footer's "Tout copier en JSON" ran past the screen's end and squeezed the keys
 * hint beside it to a word or two a line. Both rows wrap now, as the group questions' do
 * (group-dialogs-text-size.spec.ts).
 */
const PHONE = { width: 375, height: 667 };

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

/** The boxes of these elements that stand past the screen's sides: none when the screen holds them all. */
const boxesOut = (page: Page, selector: string) => page.evaluate((selector) => {
  const out: string[] = [];
  for (const element of document.querySelectorAll<HTMLElement>(selector)) {
    const own = element.getBoundingClientRect();
    if (!own.width) continue;
    if (own.left < -0.5 || own.right > innerWidth + 0.5) out.push(`"${element.textContent?.trim()}" at ${Math.round(own.left)}-${Math.round(own.right)}, the screen is 0-${innerWidth}`);
  }
  return out;
}, selector);

/** How many lines the element's text takes. */
const lines = (page: Page, selector: string) => page.evaluate((selector) => {
  const range = document.createRange();
  range.selectNodeContents(document.querySelector(selector)!);
  return new Set([...range.getClientRects()].filter((rect) => rect.width).map((rect) => Math.round(rect.top))).size;
}, selector);

test("on a phone at a doubled text size, a message's Delete question and its Details footer keep their buttons on the screen", { tag: ["@feature:app.accessibility", "@feature:app.mobile-layout", "@feature:chat.paired.delete-message", "@feature:chat.paired.message-details"] }, async ({ peer }) => {
  test.setTimeout(4 * 60_000);
  const [bob, alice] = await Promise.all([peer("message-questions-bob", { mobile: true, viewport: PHONE }), peer("message-questions-alice")]);
  await link(alice, bob);
  await connect(alice, bob);
  const text = "a question at a large text size";
  await say(alice, text);
  await expect(chat(bob).getByText(text)).toBeVisible();
  const { page } = bob;
  await textSize(page, 32);
  const options = async (item: string) => {
    await chat(bob).locator("[data-message-row]").filter({ hasText: text }).last().getByTestId("message-options").click();
    await page.getByTestId("message-menu").getByTestId(item).click();
  };

  // pt ran the copy button furthest past the end edge (to x 424), es put Cancelar 1 px past the start edge.
  for (const language of ["en", "fr", "pt", "es", "ar"]) {
    await useLanguage(page, language);
    await expect(chat(bob).getByText(text)).toBeVisible();

    await options("message-delete");
    await expect(page.getByTestId("message-delete-confirm")).toBeVisible();
    expect.soft(await boxesOut(page, "[data-testid=message-delete-menu] button, [data-testid=message-delete-menu] p"), `${language}: Delete`).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("message-delete-menu")).toHaveCount(0);

    await options("message-details");
    await expect(page.getByTestId("message-details")).toHaveAttribute("data-loaded", "yes");
    expect.soft(await boxesOut(page, "[data-testid=message-details-keys-hint], [data-testid=message-details-copy-all]"), `${language}: Details footer`).toEqual([]);
    // The hint keeps its width: beside a button that does not fit, it was squeezed to a word or two a line.
    expect.soft(await lines(page, "[data-testid=message-details-keys-hint]"), `${language}: the keys hint's lines`).toBeLessThanOrEqual(2);
    await page.getByTestId("message-details-close").click();
    await expect(page.getByTestId("message-details")).toHaveCount(0);
  }
});
