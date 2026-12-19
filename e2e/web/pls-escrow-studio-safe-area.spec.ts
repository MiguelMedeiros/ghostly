import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";

const UPRIGHT_INSETS = { top: 59, bottom: 34, left: 0, right: 0 };
const LANDSCAPE_INSETS = { top: 24, bottom: 21, left: 47, right: 62 };

async function setSafeArea(page: Page, insets: { top: number; bottom: number; left: number; right: number }) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
  await expect.poll(() => page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.padding = "env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
    const s = getComputedStyle(probe);
    const out = `${s.paddingTop},${s.paddingRight},${s.paddingBottom},${s.paddingLeft}`;
    probe.remove();
    return out;
  })).toBe(`${insets.top}px,${insets.right}px,${insets.bottom}px,${insets.left}px`);
}

test(
  "on a phone upright and on its side, PlsEscrowStudioHost stays clear of horizontal and vertical safe areas and the keyboard",
  { tag: ["@feature:app.mobile-layout", "@feature:apps.pls-escrow-studio"] },
  async ({ peer }) => {
    const { page } = await peer("studio-safe-area", { mobile: true, viewport: { width: 568, height: 320 }, offlineMainnet: true });
    await iosKeyboard(page);

    for (const language of ["en", "ar"] as const) {
      await page.evaluate((lang) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
      }, language);
      await page.goto("/#/apps");
      await page.reload();
      await iosKeyboard(page);
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      for (const vp of [
        { width: 375, height: 667, kb: 260, insets: UPRIGHT_INSETS },
        { width: 568, height: 320, kb: 150, insets: LANDSCAPE_INSETS },
        { width: 667, height: 375, kb: 190, insets: LANDSCAPE_INSETS },
        { width: 844, height: 390, kb: 190, insets: LANDSCAPE_INSETS },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await setSafeArea(page, vp.insets);

        await page.getByTestId("studio-app-pls-escrow-open").click();
        const dialog = page.locator("[data-testid='pls-escrow-studio-backdrop'] > [role='dialog']");
        await expect(page.getByTestId("pls-escrow-studio")).toBeVisible();

        await expect.poll(async () => {
          const restBox = await dialog.boundingBox();
          if (!restBox) return false;
          const bottomLimit = vp.width >= 640 ? vp.height - vp.insets.bottom + 0.5 : vp.height + 0.5;
          return (
            restBox.x >= vp.insets.left - 0.5 &&
            restBox.x + restBox.width <= vp.width - vp.insets.right + 0.5 &&
            restBox.y >= vp.insets.top - 0.5 &&
            restBox.y + restBox.height <= bottomLimit
          );
        }, { message: `rest bounds ${language} ${vp.width}x${vp.height}` }).toBe(true);

        // Open keyboard on an input inside Protected Payment / Studio and verify dialog stays above keyboard.
        const field = dialog.locator("input, textarea").first();
        await field.focus();
        await keyboard(page, vp.kb);
        await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
        const visible = vp.height - vp.kb;
        await expect.poll(async () => {
          const kbBox = await dialog.boundingBox();
          return !!kbBox && kbBox.y >= vp.insets.top - 0.5 && kbBox.y + kbBox.height <= visible + 0.5;
        }, { message: `kb bounds ${language} ${vp.width}x${vp.height}` }).toBe(true);

        await keyboard(page, 0);
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      }
    }
  },
);
