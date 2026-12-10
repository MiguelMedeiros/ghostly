import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/**
 * Hold messages… on a 375 px phone at 200% of the browser's text size. Its switch row was one line: the switch and the
 * row's padding left the words beside it ~45 px, so in French, Spanish and Arabic a word wider than that ("l'absence")
 * ran past its column and under the switch. Now, as a Settings row, the words keep their room and the switch goes under
 * them.
 */
const PHONE = { width: 375, height: 740 };

/** The browser's default text size, as its settings set it (rem follows it). */
async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
  await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(px);
}

for (const language of ["fr", "es", "ar"]) {
  test(`on a 375px phone at 200% text size, Hold messages' switch keeps its words whole beside or above it, in ${language}`, { tag: ["@feature:delivery.hold.enable", "@feature:app.mobile-layout"] }, async ({ peer }) => {
    const alice = await peer(`hold-text-size-${language}`, { mobile: true, viewport: PHONE });
    const page = alice.page;
    await page.evaluate((chosen) => localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}"), language: chosen })), language);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await textSize(page, 32);
    await page.getByTestId("sidebar-new-chat").click();
    await page.getByTestId("chat-options").click();
    await page.getByTestId("chat-more-open").click();
    await page.getByTestId("chat-hold-open").click();
    const toggle = page.getByTestId("chat-hold-toggle");
    await expect(toggle).toBeVisible();

    // Each line of the switch's words (its name and what the contact allows): inside its own box, and clear of the switch.
    const lines = await toggle.evaluate((element) => {
      const knob = element.getBoundingClientRect();
      const words = [...element.closest("[data-testid=chat-hold] .divide-y > div")!.querySelectorAll("p")];
      return words.flatMap((p) => {
        const box = p.getBoundingClientRect(), range = document.createRange();
        range.selectNodeContents(p);
        return [...range.getClientRects()].map((line) => ({
          text: (p.textContent ?? "").slice(0, 30), line: [Math.round(line.left), Math.round(line.right)], box: [Math.round(box.left), Math.round(box.right)],
          underSwitch: line.right > knob.left + 1 && line.left < knob.right - 1 && line.bottom > knob.top + 1 && line.top < knob.bottom - 1,
        }));
      });
    });
    expect(lines.length).toBeGreaterThan(0);
    for (const { text, line, box, underSwitch } of lines) {
      expect.soft(line[0], `"${text}": a line ${line} in its box ${box}`).toBeGreaterThanOrEqual(box[0] - 1);
      expect.soft(line[1], `"${text}": a line ${line} in its box ${box}`).toBeLessThanOrEqual(box[1] + 1);
      expect.soft(underSwitch, `"${text}": a line ${line} under the switch`).toBe(false);
    }
  });
}
