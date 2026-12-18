import type { Page } from "@playwright/test";
import { expect, say, test } from "../support/fixtures";
import { pair } from "../support/paired";

/**
 * A 375×667 phone at 200 % of the browser's text size (32px), in French: the pinned message's ⓘ opens six lines under
 * its bar. It stayed open while the chat went on, so with a reply or an edit started under it the message list was 0px
 * tall and the field went past the screen's bottom (597-717 of 667 for an edit), what was typed partly out of sight.
 * The explanation gives way now: a reply or an edit that starts closes it, and Escape closes it with the focus back on
 * the ⓘ. The keyboard's own case (the pinned bar behind it) is phone-landscape.spec.ts.
 */
test.describe.configure({ timeout: 5 * 60_000 });

const PHONE = { width: 375, height: 667 };

/** The whole composer (+, the field, Send) and some of the message list are on the screen. */
const room = (page: Page) => page.evaluate(() => {
  const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
  const composer = box("[data-composer]"), field = box(".composer-field"), list = box("[data-message-list]");
  if (!composer || !field || !list) return "missing";
  const out: string[] = [];
  if (composer.bottom > window.innerHeight + 1) out.push(`composer ${Math.round(composer.top)}-${Math.round(composer.bottom)} of ${window.innerHeight}`);
  if (field.top < 0 || field.bottom > window.innerHeight + 1) out.push(`field ${Math.round(field.top)}-${Math.round(field.bottom)} of ${window.innerHeight}`);
  if (list.height < 40) out.push(`list ${Math.round(list.height)}px`);
  return out.length ? out.join(", ") : "fits";
});

test("on a 375px phone at 200 % text in French, the pinned message's open ⓘ gives way to a reply or an edit and the field stays on the screen", { tag: ["@feature:chat.pins", "@feature:chat.replies", "@feature:chat.edit", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("pinned-info-a"), peer("pinned-info-b", { mobile: true, viewport: PHONE })]);
  await pair(alice, bob);
  for (let i = 0; i < 3; i++) { await say(alice, `From alice ${i}`); await say(bob, `From bob ${i}`); }
  const page = bob.page;
  const row = (text: string) => page.locator(".chat-wallpaper [data-message-row]").filter({ hasText: text }).last();
  const menu = async (text: string, item: string) => {
    await row(text).hover();
    await row(text).getByTestId("message-options").click({ force: true });
    await page.getByTestId(item).click();
  };
  await expect(row("From alice 2")).toBeVisible();
  await menu("From alice 1", "message-pin");
  await expect(page.getByTestId("pinned-snippet")).toHaveText("From alice 1");

  // French, and the browser's text size at 32px (Android Chrome's text scaling): rem grows, the screen stays 375px.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32, fixed: 26 } });
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "fr" }));
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", /^fr/);
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
  await expect(page.getByTestId("pinned-snippet")).toHaveText("From alice 1");
  await expect(row("From bob 2")).toBeAttached();

  const info = page.getByTestId("pinned-info"), text = page.getByTestId("pinned-info-text");
  for (const [start, from, bar] of [["message-edit", "From bob 2", "composer-edit"], ["message-reply", "From alice 2", "composer-reply"]] as const) {
    await info.click();
    await expect(text).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`${start}-1-info-open.png`) });
    await menu(from, start);
    await expect(page.getByTestId(bar)).toBeVisible();
    // It was 0px of list and the field past the bottom; the explanation closes, the bar stays.
    await expect(text).toHaveCount(0);
    await expect(info).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("pinned-bar")).toBeVisible();
    await expect.poll(() => room(page)).toBe("fits");
    await page.screenshot({ path: test.info().outputPath(`${start}-2-started.png`) });
    await page.getByTestId(`${bar}-cancel`).click();
    await expect(page.getByTestId(bar)).toHaveCount(0);
  }

  // Escape closes it, the focus back on the ⓘ.
  await info.click();
  await expect(text).toBeVisible();
  await info.press("Escape");
  await expect(text).toHaveCount(0);
  await expect(info).toBeFocused();
});
