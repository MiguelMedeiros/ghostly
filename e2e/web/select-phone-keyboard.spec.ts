import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";

const PORTRAIT_INSETS = { top: 59, bottom: 34, left: 0, right: 0 };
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

for (const language of ["en", "ar"] as const) {
  test(
    `on an iPhone (${language}), an upward Select menu opens above its trigger when the keyboard is up and keeps 44px touch targets in landscape`,
    { tag: ["@feature:app.select", "@feature:app.mobile-layout", "@feature:app.responsive"] },
    async ({ peer }) => {
      const shots = process.env.PR_SCREENSHOT_DIR;
      const tag = process.env.PR_SCREENSHOT_TAG ?? "shot";
      const ana = await peer(`select-kb-${language}`, {
        mobile: true,
        viewport: { width: 390, height: 844 },
        offlineMainnet: true,
      });
      const page = ana.page;

      await page.evaluate((lang) => {
        localStorage.setItem("ghostly_name_step_done", "1");
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, defaultNickname: "Ana", language: lang }));
      }, language);
      await iosKeyboard(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/#/");
      await page.reload();
      await setSafeArea(page, PORTRAIT_INSETS);
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      // 1. Upright 390x844 iPhone with 336px keyboard open (508px visible height).
      await page.evaluate(() => window.dispatchEvent(new Event("open-status-picker")));
      const picker = page.getByTestId("status-picker");
      await expect(picker).toBeVisible();
      await picker.locator('input[type="text"], input:not([type])').first().focus();
      await keyboard(page, 336);

      const trigger = picker.getByTestId("status-end");
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
      const list = page.getByTestId("status-end-list");
      await expect(list).toBeVisible();
      await expect(list).toHaveAttribute("data-placement", "top");

      if (shots) {
        await page.waitForTimeout(80);
        await page.screenshot({ path: join(shots, `${tag}-select-${language}.png`), animations: "disabled" });
      }

      await expect.poll(async () => {
        const tb = (await trigger.boundingBox())!;
        const lb = (await list.boundingBox())!;
        return lb.y >= PORTRAIT_INSETS.top + 7.5 && lb.y + lb.height <= tb.y - 3.5 && lb.y + lb.height <= 508.5;
      }).toBe(true);

      await page.keyboard.press("Escape");
      await expect(list).toBeHidden();
      await keyboard(page, 0);

      // 2. Landscape 844x390 phone (>= 768px coarse pointer): trigger and options are >= 44px tall.
      await page.setViewportSize({ width: 844, height: 390 });
      await setSafeArea(page, LANDSCAPE_INSETS);
      await page.getByTestId("account-profile").click();
      await page.getByTestId("profile-switcher-status").click();
      await expect(picker).toBeVisible();
      await trigger.scrollIntoViewIfNeeded();
      const triggerBox = (await trigger.boundingBox())!;
      expect(triggerBox.height).toBeGreaterThanOrEqual(43.5);
      await trigger.click();
      await expect(list).toBeVisible();
      await expect.poll(async () => (await list.locator('[role="option"]').first().boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    },
  );
}
