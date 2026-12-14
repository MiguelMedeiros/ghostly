import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/**
 * A phone on its side under 768 px (667 by 375, a notch on one side, rounded corners on the other): the app's bottom
 * sheets span the screen's whole width. The New ▾ menu (the sheet every phone menu is) and the account switcher kept
 * 4-8 px from the screen's edges, so their icons and words sat under the notch's 47 px.
 */
const SIDE = { width: 667, height: 375 };
const INSETS = { top: 24, bottom: 21, left: 47, right: 62 };

async function setSafeArea(page: Page) {
  await (await page.context().newCDPSession(page)).send("Emulation.setSafeAreaInsetsOverride", { insets: INSETS });
  await expect.poll(() => page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.paddingLeft = "env(safe-area-inset-left)";
    const left = getComputedStyle(probe).paddingLeft;
    probe.remove();
    return left;
  })).toBe(`${INSETS.left}px`);
}

/** Every box drawn inside the sheet's rows: icons and words, not the rows themselves (their hover fill may reach). */
const outside = (sheet: Locator) => sheet.evaluate((root, { insets, width }) => {
  const out: string[] = [];
  for (const el of root.querySelectorAll<HTMLElement>("[data-menu-icon], [data-menu-text], [role^=menuitem] > span")) {
    const box = el.getBoundingClientRect();
    if (!box.width) continue;
    if (box.left < insets.left - 0.5 || box.right > width - insets.right + 0.5)
      out.push(`${(el.textContent ?? el.tagName).trim().slice(0, 24) || el.tagName} ${Math.round(box.left)}..${Math.round(box.right)}`);
  }
  return out;
}, { insets: INSETS, width: SIDE.width });

test("a phone on its side: the menu sheet and the account switcher keep their rows clear of the notch", { tag: ["@feature:app.mobile-layout", "@feature:profiles.switcher"] }, async ({ peer }) => {
  const { page } = await peer("sheets-side", { mobile: true, viewport: SIDE });
  await setSafeArea(page);

  for (const language of ["en", "ar"] as const) {
    await page.evaluate((lang) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
    }, language);
    await page.goto("/#/");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

    await page.getByTestId("sidebar-new-more").click();
    const menu = page.getByTestId("sidebar-new-menu");
    await expect(menu).toHaveAttribute("data-menu", "sheet");
    expect(await outside(menu), `New menu ${language}`).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await page.getByTestId("mobile-tab-settings").click();
    await page.getByTestId("settings-profile-switch").click();
    const switcher = page.getByTestId("profile-switcher");
    await expect(switcher).toBeVisible();
    expect(await outside(switcher), `switcher ${language}`).toEqual([]);
    await test.info().attach(`switcher ${language}`, { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await page.keyboard.press("Escape");
    await expect(switcher).toHaveCount(0);
  }
});
