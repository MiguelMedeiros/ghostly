import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";
import { smallTargets } from "../support/touchTargets";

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
  "on a phone upright and on its side, StatusPicker keeps 44 px targets and stays clear of safe areas and the keyboard",
  { tag: ["@feature:app.mobile-layout", "@feature:chat.status.picker"] },
  async ({ peer }) => {
    const { page } = await peer("status-picker-phone", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true });
    await iosKeyboard(page);

    // Seed a second profile and set an initial status so Clear status is also rendered and measured.
    await page.evaluate(() => {
      localStorage.setItem("ghostly_profiles", JSON.stringify({
        version: 2,
        active: "",
        profiles: [
          { id: "", name: "Personal", createdAt: 0, builtIn: true },
          { id: "work000001", name: "Work", createdAt: 1 },
        ],
      }));
      window.dispatchEvent(new Event("profiles-updated"));
    });
    await page.reload();

    await page.getByTestId("mobile-tab-settings").click();
    await page.getByTestId("settings-profile-switch").click();
    await page.getByTestId("profile-switcher-status").click();
    const initialDialog = page.getByTestId("status-picker");
    await expect(initialDialog).toBeVisible();
    await initialDialog.getByRole("textbox").fill("On phone");
    await initialDialog.getByRole("button", { name: "Save" }).click();
    await expect(initialDialog).toHaveCount(0);

    for (const language of ["en", "ar"] as const) {
      await page.evaluate((lang) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
      }, language);
      await page.goto("/#/settings");
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      for (const vp of [
        { width: 375, height: 667, kb: 260, insets: UPRIGHT_INSETS },
        { width: 568, height: 320, kb: 160, insets: LANDSCAPE_INSETS },
        { width: 667, height: 375, kb: 190, insets: LANDSCAPE_INSETS },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await setSafeArea(page, vp.insets);

        await page.evaluate(() => window.dispatchEvent(new Event("open-status-picker")));
        const dialog = page.getByTestId("status-picker");
        await expect(dialog).toBeVisible();

        // Measure availability options, emoji chips, and action buttons (< 768px) with each section scrolled into view.
        await dialog.evaluate((el) => { el.scrollTop = 0; });
        expect(
          await smallTargets(page, 44, "[data-testid=status-picker] [role=radiogroup] label"),
          `availability targets ${language} ${vp.width}x${vp.height}`,
        ).toEqual([]);
        await dialog.locator("[role=group]").scrollIntoViewIfNeeded();
        expect(
          await smallTargets(page, 44, "[data-testid=status-picker] [role=group] button"),
          `emoji targets ${language} ${vp.width}x${vp.height}`,
        ).toEqual([]);
        await dialog.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        expect(
          await smallTargets(page, 44, "[data-testid=status-picker] > div:last-of-type button"),
          `action targets ${language} ${vp.width}x${vp.height}`,
        ).toEqual([]);
        await dialog.evaluate((el) => { el.scrollTop = 0; });

        // Expand More emoji so the dialog grows to its full height, and check safe-area boundaries once fade-in settles.
        await dialog.locator("[role=group] button[aria-expanded]").click();
        await expect.poll(async () => {
          const restBox = await dialog.boundingBox();
          return (
            !!restBox &&
            restBox.x >= vp.insets.left - 0.5 &&
            restBox.x + restBox.width <= vp.width - vp.insets.right + 0.5 &&
            restBox.y >= vp.insets.top - 0.5 &&
            restBox.y + restBox.height <= vp.height - vp.insets.bottom + 0.5
          );
        }, { message: `rest bounds ${language} ${vp.width}x${vp.height}` }).toBe(true);

        // Keyboard open: dialog stays between top safe-area and keyboard.
        await dialog.locator("input:not([type=radio])").first().focus();
        await keyboard(page, vp.kb);
        await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
        const visible = vp.height - vp.kb;
        await expect.poll(async () => {
          const kbBox = await dialog.boundingBox();
          return !!kbBox && kbBox.y >= vp.insets.top - 0.5 && kbBox.y + kbBox.height <= visible + 0.5;
        }, { message: `kb bounds ${language} ${vp.width}x${vp.height}`, timeout: 3000 }).toBe(true);

        await keyboard(page, 0);
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      }
    }
  },
);
