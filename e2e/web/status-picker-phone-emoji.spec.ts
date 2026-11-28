import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";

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
    `on a two-pane landscape phone (${language}), StatusPicker keeps 44px touch controls and shows matching emoji rows above the keyboard`,
    { tag: ["@feature:chat.status.picker", "@feature:app.mobile-layout", "@feature:app.responsive"] },
    async ({ peer }) => {
      const shots = process.env.PR_SCREENSHOT_DIR;
      const tag = process.env.PR_SCREENSHOT_TAG ?? "shot";
      const ana = await peer(`status-emoji-${language}`, {
        mobile: true,
        viewport: { width: 844, height: 390 },
        offlineMainnet: true,
      });
      const page = ana.page;

      await page.evaluate((lang) => {
        localStorage.setItem("ghostly_name_step_done", "1");
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, defaultNickname: "Ana", language: lang }));
      }, language);
      await iosKeyboard(page);
      await page.setViewportSize({ width: 844, height: 390 });
      await page.goto("/#/");
      await page.reload();
      await setSafeArea(page, LANDSCAPE_INSETS);
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      await page.getByTestId("account-profile").click();
      await page.getByTestId("profile-switcher-status").click();
      const picker = page.getByTestId("status-picker");
      await expect(picker).toBeVisible();

      // 1. Touch targets on >= 768px coarse-pointer landscape phone are >= 44px.
      const chipBox = (await picker.locator("button[aria-pressed]").first().boundingBox())!;
      expect(chipBox.width).toBeGreaterThanOrEqual(43.5);
      expect(chipBox.height).toBeGreaterThanOrEqual(43.5);

      const radioBox = (await picker.locator('div[role="radiogroup"] label').first().boundingBox())!;
      expect(radioBox.height).toBeGreaterThanOrEqual(43.5);

      const statusInput = picker.locator('input[type="text"], input:not([type])').first();
      await statusInput.scrollIntoViewIfNeeded();
      const inputBox = (await statusInput.boundingBox())!;
      expect(inputBox.height).toBeGreaterThanOrEqual(43.5);

      const saveBtn = picker.locator("button").last();
      await saveBtn.scrollIntoViewIfNeeded();
      const saveBox = (await saveBtn.boundingBox())!;
      expect(saveBox.height).toBeGreaterThanOrEqual(43.5);

      // 2. More emoji search with 200px keyboard open (190px visible height) fits compactly and shows >= 2 full rows of emoji.
      const moreBtn = picker.locator('button[aria-expanded]:not([role="combobox"])');
      await moreBtn.scrollIntoViewIfNeeded();
      const moreBox = (await moreBtn.boundingBox())!;
      expect(moreBox.width).toBeGreaterThanOrEqual(43.5);
      expect(moreBox.height).toBeGreaterThanOrEqual(43.5);
      await moreBtn.click();
      await expect(picker.getByTestId("emoji-grid")).toBeVisible();

      const emojiSearch = picker.locator(".expression-search input");
      await emojiSearch.focus();
      await keyboard(page, 200);
      await emojiSearch.fill("fire");

      await expect.poll(async () => picker.evaluate((dlg) => {
        const dBox = dlg.getBoundingClientRect();
        const top = Math.max(dBox.top, 0);
        const bottom = Math.min(dBox.bottom, 190);
        const searchRect = dlg.querySelector<HTMLElement>(".expression-search input")!.getBoundingClientRect();
        const searchVisible = searchRect.top >= top - 1 && searchRect.bottom <= bottom + 1;
        const cells = [...dlg.querySelectorAll<HTMLElement>("[data-emoji]")].filter((c) => {
          const r = c.getBoundingClientRect();
          return r.height > 0 && r.top >= top - 1 && r.bottom <= bottom + 1;
        });
        const panel = dlg.querySelector<HTMLElement>(".expression-panel");
        return searchVisible && Boolean(panel?.hasAttribute("data-compact")) && cells.length >= 10;
      })).toBe(true);

      if (shots) {
        await page.waitForTimeout(80);
        await page.screenshot({ path: join(shots, `${tag}-status-emoji-${language}.png`), animations: "disabled" });
      }
    },
  );
}
