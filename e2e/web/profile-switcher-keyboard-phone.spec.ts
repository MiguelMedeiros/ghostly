import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";

const UPRIGHT_INSETS = { top: 59, bottom: 34, left: 0, right: 0 };
const LANDSCAPE_INSETS = { top: 0, bottom: 21, left: 47, right: 62 };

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
  "on a phone upright and on its side, opening Switch profile with the keyboard up keeps the switcher visible above the keyboard and focused",
  { tag: ["@feature:app.mobile-layout", "@feature:profiles.switcher"] },
  async ({ peer }) => {
    const { page } = await peer("switcher-kb-phone", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true });
    await iosKeyboard(page);

    await page.evaluate(() => {
      localStorage.setItem("ghostly_profiles", JSON.stringify({
        version: 2,
        active: "",
        profiles: [
          { id: "", name: "Personal", createdAt: 0, builtIn: true },
          { id: "work000001", name: "Work", createdAt: 1 },
          { id: "travel0002", name: "Travel", createdAt: 2 },
          { id: "rsrch00003", name: "Research", createdAt: 3 },
        ],
      }));
      window.dispatchEvent(new Event("profiles-updated"));
    });
    await page.reload();

    // 1. Upright phone (375x667) with keyboard open: sheet stands on the keyboard and stays below the top notch.
    await page.setViewportSize({ width: 375, height: 667 });
    await setSafeArea(page, UPRIGHT_INSETS);
    await page.goto("/#/settings");
    const mobileSearch = page.getByTestId("settings-search");
    await mobileSearch.click();
    await keyboard(page, 300);
    await mobileSearch.fill("switch profile");
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");

    const mobileSwitchResult = page.getByTestId("settings-search-result").first();
    await mobileSwitchResult.click();

    const sheet = page.getByTestId("profile-switcher");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("profile-switcher-item").first()).toBeFocused();
    const visibleUpright = 667 - 300;
    await expect.poll(async () => {
      const box = await sheet.boundingBox();
      return !!box && box.y >= UPRIGHT_INSETS.top - 0.5 && box.y + box.height <= visibleUpright + 0.5;
    }, { timeout: 3000 }).toBe(true);

    await keyboard(page, 0);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(mobileSwitchResult).toBeFocused();

    // 2. Landscape phone (844x390, two-pane coarse short screen) with keyboard open: popover shows above keyboard, focuses Work, and re-fits when keyboard closes.
    await page.setViewportSize({ width: 844, height: 390 });
    await setSafeArea(page, LANDSCAPE_INSETS);
    await page.goto("/#/settings");
    const pageSearch = page.getByTestId("settings-page-search-field");
    await pageSearch.click();
    await keyboard(page, 190);
    await pageSearch.fill("switch profile");
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");

    const landscapeSwitchResult = page.getByTestId("settings-search-result").first();
    await landscapeSwitchResult.click();

    const popover = page.getByTestId("profile-switcher");
    await expect(popover).toBeVisible();
    await expect(popover.getByTestId("profile-switcher-item").first()).toBeFocused();
    const visibleLandscape = 390 - 190;
    await expect.poll(async () => {
      const kbPopoverBox = await popover.boundingBox();
      return !!kbPopoverBox && kbPopoverBox.y >= -0.5 && kbPopoverBox.y + kbPopoverBox.height <= visibleLandscape + 0.5;
    }, { timeout: 3000 }).toBe(true);

    await keyboard(page, 0);
    await expect(popover.getByTestId("profile-switcher-item").first()).toBeFocused();
    const bar = (await page.getByTestId("account-profile").boundingBox())!;
    await expect.poll(async () => {
      const box = await popover.boundingBox();
      return !!box && box.y >= -0.5 && box.y + box.height <= bar.y + 0.5;
    }, { timeout: 3000 }).toBe(true);

    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await expect(landscapeSwitchResult).toBeFocused();
  },
);
