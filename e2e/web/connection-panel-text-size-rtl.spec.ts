import type { Page } from "@playwright/test";
import { connect, expect, link, test } from "../support/fixtures";

/**
 * A chat's Connection options on a 375 px phone at 200% of the browser's text size. The transport rows sit in a
 * <fieldset>, which is never narrower than its content by default: the WebRTC row's "In use · 34 ms" mark, one line and
 * long in Arabic, made every row 391 px wide in a ~311 px panel. In RTL the rest went off the panel's left edge, which
 * cuts it: no transport's radio was on screen, and Fallback's switch sat at x = -37..3. Kept to the panel's width, the
 * name keeps its room and the mark goes onto a second line: "WebRTC" stays whole, not "W…" in English, "WebR…" in
 * French or "…RTC" in Arabic, where the mark's longest word left the name less than its width.
 */
const PHONE = { width: 375, height: 667 };

/** The browser's default text size, as its settings set it (rem follows it). */
async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
  await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(px);
}

test("on a 375px phone at 200% text size, Connection options keep every transport's radio and Fallback inside the panel, in Arabic, French and English", { tag: ["@feature:app.mobile-layout", "@feature:chat.paired.status", "@feature:transport.chat-switch"] }, async ({ peer }) => {
  const alice = await peer("alice");
  const bob = await peer("bob", { mobile: true, viewport: PHONE });
  await link(alice, bob);
  await connect(alice, bob);
  const page = bob.page;
  await textSize(page, 32);
  for (const [language, title] of [["ar", "خيارات الاتصال"], ["fr", "Options de connexion"], ["en", "Connection options"]] as const) {
    await page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await expect(page.getByTestId("connection-options")).toHaveAttribute("data-state", "connected", { timeout: 90_000 });
    await page.getByTestId("connection-options").click();
    const panel = page.getByRole("dialog", { name: title });
    await expect(panel.locator("[data-in-use]")).toBeVisible();

    const { box, parts } = await panel.evaluate((el) => {
      const edge = el.getBoundingClientRect();
      // Each row, its radio (the last box in the row) and Fallback's switch.
      const rows = [...el.querySelectorAll<HTMLElement>('[role="radio"]')];
      const radios = rows.map((row) => row.lastElementChild as HTMLElement);
      const toggle = el.querySelector<HTMLElement>('[role="switch"]')!;
      const of = (name: string, node: HTMLElement) => { const r = node.getBoundingClientRect(); return { name, left: r.left, right: r.right }; };
      return {
        box: { left: edge.left, right: edge.right },
        parts: [...rows.map((row) => of(row.getAttribute("aria-label")!, row)), ...radios.map((radio, i) => of(`${rows[i].getAttribute("aria-label")} radio`, radio)), of("Fallback", toggle)],
      };
    });
    expect(parts.length, language).toBeGreaterThanOrEqual(5);
    for (const part of parts) {
      expect.soft(part.left, `${language} ${part.name}: ${JSON.stringify(part)} in ${JSON.stringify(box)}`).toBeGreaterThanOrEqual(box.left);
      expect.soft(part.right, `${language} ${part.name}: ${JSON.stringify(part)} in ${JSON.stringify(box)}`).toBeLessThanOrEqual(box.right);
    }
    // The in-use row's name stays whole: the mark goes under it, not the name to "…RTC" (Arabic), "WebR…" (French) or
    // "W…" (English).
    const name = panel.locator("[data-in-use] .truncate");
    expect(await name.evaluate((el) => el.scrollWidth - el.clientWidth), `${language}: the in-use row's name cut-off width`).toBeLessThanOrEqual(0);
    // And the mark keeps its content in its own box, off the name: squeezed beside it, its longest word spilled out on
    // the start side (the name's), which no scrollWidth shows. In Arabic it is under the name.
    const at = await panel.locator("[data-in-use]").evaluate((row) => {
      const box = (r: DOMRect) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      const mark = row.querySelector<HTMLElement>('[data-testid$="-mark"]')!;
      const text = document.createRange();
      text.selectNodeContents(mark.lastChild!);
      return { name: box(row.querySelector(".truncate")!.getBoundingClientRect()), mark: box(mark.getBoundingClientRect()),
        dot: box(mark.firstElementChild!.getBoundingClientRect()), text: box(text.getBoundingClientRect()) };
    });
    const where = `${language}: ${JSON.stringify(at)}`;
    if (language === "ar") expect.soft(at.mark.top, `${where}: the mark under the name`).toBeGreaterThanOrEqual(at.name.bottom - 0.5);
    for (const part of [at.dot, at.text]) {
      expect.soft(part.left, `${where}: inside the mark`).toBeGreaterThanOrEqual(at.mark.left - 0.5);
      expect.soft(part.right, `${where}: inside the mark`).toBeLessThanOrEqual(at.mark.right + 0.5);
      const apart = part.right <= at.name.left + 0.5 || part.left >= at.name.right - 0.5 || part.top >= at.name.bottom - 0.5 || part.bottom <= at.name.top + 0.5;
      expect.soft(apart, `${where}: off the name`).toBe(true);
    }
    await page.keyboard.press("Escape");
  }
});
