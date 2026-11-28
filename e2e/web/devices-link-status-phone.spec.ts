import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { pasteInvite } from "../support/clipboard";

/**
 * Another device's row on a 320 px phone at 200 % text (WISP 06 § User experience): its link state ("● Connected",
 * "● Not connected") is one word that does not wrap, wider than the column the row's mark left for the text, and it ran
 * past the row and over the card's edge in English and Portuguese. On a row that narrow the mark goes, and the state
 * stays inside the row, whole.
 */

const PHONE = { mobile: true, viewport: { width: 320, height: 568 } };

/** The browser's default text size, as its settings set it (rem follows it). */
async function textSize(page: Page, px: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
  await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(px);
}

/** The link state ends inside the row's padding, so inside the card too, and its words are not cut. */
async function expectInsideRow(row: Locator, status: Locator): Promise<void> {
  const { right, inner, cut } = await status.evaluate((el) => {
    const box = el.closest<HTMLElement>("[data-testid=device-row]")!;
    return {
      right: el.getBoundingClientRect().right,
      inner: box.getBoundingClientRect().right - parseFloat(getComputedStyle(box).paddingRight),
      cut: el.scrollWidth - el.clientWidth,
    };
  });
  expect(right, `"${await status.textContent()}" ends inside the row`).toBeLessThanOrEqual(inner + 0.5);
  expect(cut, "the state's cut-off width").toBe(0);
  await expect(row).toBeVisible();
}

for (const { language, live, gone } of [
  { language: "en", live: "Connected", gone: "Not connected" },
  { language: "pt", live: "Conectado", gone: "Não conectado" },
]) {
  test(`on a 320 px phone at 200 % text in ${language}, another device's row says "${live}" and "${gone}" inside the card`, { tag: ["@feature:devices.screens"] }, async ({ peer }) => {
    const [active, phone] = await Promise.all([peer("active", PHONE), peer("phone", PHONE)]);
    await active.page.evaluate((language) => {
      for (const key of ["ghostly_app_settings", ...Object.keys(localStorage).filter((key) => key.endsWith("_app_settings"))]) {
        localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), language }));
      }
    }, language);
    await active.page.goto("/#/profile");
    await active.page.reload();
    await expect(active.page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));

    await active.page.getByTestId("device-add-open").click();
    const add = active.page.getByTestId("device-add");
    await add.getByTestId("device-add-password").fill("a long lock password");
    await add.getByTestId("device-add-password-again").fill("a long lock password");
    await add.getByTestId("device-add-next").click();
    const code = (await add.getByTestId("device-add-code").getAttribute("data-code"))!;

    // On a phone the chat list offers I already use Ghostly (the home pane has it on a wider screen).
    await phone.page.getByTestId("sidebar-already").click();
    await phone.page.getByTestId("device-join-add").click();
    await pasteInvite(phone.page, code);
    await phone.page.getByTestId("device-join-name").fill("Phone");
    await phone.page.getByTestId("device-join-next").click();
    await expect(add.getByTestId("device-add-digits")).toBeVisible();
    await add.getByTestId("device-add-match").click();
    // Done, the button under "<device> added".
    await add.locator("[data-testid=device-add-done] ~ button").click();
    await phone.page.getByTestId("device-join-continue").click();

    const row = active.page.getByTestId("device-row").filter({ hasText: "Phone" });
    const status = row.getByTestId("device-link-status");
    await expect(status).toHaveAttribute("data-status", "live", { timeout: 120_000 });
    await textSize(active.page, 32);
    await row.scrollIntoViewIfNeeded();
    await expect(status).toHaveText(live);
    await expectInsideRow(row, status);
    await expect(row.locator("[data-look]"), "the row's mark").toBeHidden();

    // The other device closed: its link drops.
    await phone.page.close();
    await expect(status).toHaveText(gone, { timeout: 120_000 });
    await expectInsideRow(row, status);
  });
}
