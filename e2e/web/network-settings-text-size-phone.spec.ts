import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/**
 * Settings → Network on a 375 px phone at 200% of the browser's text size. "Pkarr relays" shares its line with its ⓘ
 * and Reset, which kept its whole width: in French, Spanish and Arabic the label was squeezed to ~45 px and broke
 * inside its words ("Rel / ais / Pka / rr"). Reset now goes under the label when both do not fit, and the ⓘ stays beside it.
 */
const PHONE = { width: 375, height: 667 };

/** The browser's default text size, as its settings set it (rem follows it). */
async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
  await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(px);
}

test("on a 375px phone at 200% text size, the Pkarr relays label keeps its words whole beside its ⓘ, and Reset stays on the screen, in French, Spanish and Arabic", { tag: ["@feature:settings.network.relays", "@feature:app.mobile-layout", "@feature:app.accessibility"] }, async ({ peer }) => {
  const { page } = await peer("alice", { mobile: true, viewport: PHONE });
  await page.goto("/#/settings/network");
  await textSize(page, 32);
  for (const language of ["fr", "es", "ar"]) {
    await page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    const field = page.getByTestId("network-relays-field");
    await expect(field.getByTestId("network-relays")).toBeVisible();

    const { broken, info, reset } = await field.evaluate((block) => {
      const label = block.querySelector<HTMLElement>('label[for="network-relays"]')!;
      const text = label.firstChild as Text;
      // A word broken across two lines has two line boxes.
      const broken: string[] = [];
      for (const match of text.data.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(text, match.index);
        range.setEnd(text, match.index + match[0].length);
        if (range.getClientRects().length > 1) broken.push(match[0]);
      }
      const box = label.getBoundingClientRect();
      const mark = block.querySelector<HTMLElement>('[data-testid="row-info"]')!.getBoundingClientRect();
      const button = block.querySelector<HTMLElement>('button[aria-label]:not([data-testid])')!.getBoundingClientRect();
      return {
        broken,
        // The ⓘ on the label's line(s), not alone under it.
        info: mark.top < box.bottom && mark.bottom > box.top,
        reset: button.left >= 0 && button.right <= window.innerWidth,
      };
    });
    expect(broken, `${language}: label words broken across lines`).toEqual([]);
    expect(info, `${language}: the ⓘ beside the label`).toBe(true);
    expect(reset, `${language}: Reset on the screen`).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), language).toBeLessThanOrEqual(0);
  }
});
