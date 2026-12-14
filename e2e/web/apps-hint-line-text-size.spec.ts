import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { serveStore } from "../support/appStore";

/*
 * The Apps page on a 375 px phone with the browser's text size at 200 % (WCAG 1.4.4): a built-in app's row says
 * "Comes with Ghostly · <tagline>" on one line under its name. Ghostly's words never shrank, so in Japanese the tagline
 * got 2 px (nothing of it, not even its "…") and in French the words themselves ran past the screen's edge. The tagline
 * goes under them now when the line leaves it too little room, and is cut there only at its own end.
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
  await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
}

/** What of the hint line is lost: a part past the row's padding box or the screen, a tagline left too narrow to read. */
const hintLost = (page: Page) => page.getByTestId("built-in-app").first().evaluate((row) => {
  const hint = row.querySelector<HTMLElement>("[data-testid=built-in-app-hint]")!;
  const box = row.getBoundingClientRect(), style = getComputedStyle(row);
  const start = box.left + parseFloat(style.paddingLeft) - 0.5, end = box.right - parseFloat(style.paddingRight) + 0.5;
  const out: string[] = [];
  for (const part of hint.children) {
    const own = part.getBoundingClientRect();
    if (own.left < start || own.right > end || own.left < 0 || own.right > innerWidth)
      out.push(`"${part.textContent?.trim()}" at ${Math.round(own.left)}-${Math.round(own.right)}, the row holds ${Math.round(start)}-${Math.round(end)}`);
  }
  // Whole, or cut at its end with room for a few words (4 rem): a tagline squeezed to its "…" says nothing.
  const tagline = hint.lastElementChild as HTMLElement;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  if (tagline.clientWidth < Math.min(tagline.scrollWidth, 4 * rem) - 0.5)
    out.push(`tagline ${tagline.clientWidth} px wide of ${tagline.scrollWidth}`);
  return out;
});

test("on a phone at a doubled text size, a built-in app's tagline stays readable beside or under \"Comes with Ghostly\" in every language", { tag: ["@feature:app.accessibility", "@feature:app.mobile-layout", "@feature:apps.built-in"] }, async ({ peer }) => {
  const { context, page } = await peer("built-in-hint", { mobile: true, viewport: PHONE, offlineMainnet: true });
  await serveStore(context, { files: new Map() });
  await context.addInitScript(() => {
    try { localStorage.setItem("ghostly-test-built-in-apps", "on"); } catch { /* opaque origin */ }
  });
  await page.goto("/#/apps");
  await textSize(page, 32);

  for (const language of ["en", "pt", "fr", "es", "it", "ja", "zh", "ar"]) {
    await useLanguage(page, language);
    await expect(page.getByTestId("built-in-app-hint").first()).toBeVisible();
    expect.soft(await hintLost(page), language).toEqual([]);
  }
});
