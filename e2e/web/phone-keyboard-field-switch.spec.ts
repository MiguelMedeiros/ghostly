import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";

// covers: app.mobile-layout, app.responsive

const BAR = 68;

async function within(locator: Locator, bottom: number) {
  await expect.poll(async () => {
    const box = (await locator.boundingBox())!;
    return box.y >= 0 && box.y + box.height <= bottom + 1;
  }).toBe(true);
}

for (const language of ["en", "ar"] as const) {
  test(`turning a phone or tablet with a hardware keyboard (${language}): moving focus between fields keeps the shortcut bar room`, { tag: ["@feature:app.mobile-layout", "@feature:app.responsive"] }, async ({ peer }) => {
    const shots = process.env.PR_SCREENSHOT_DIR;
    const tag = process.env.PR_SCREENSHOT_TAG ?? "shot";
    const { page } = await peer(`turn-bar-${language}`, { mobile: true, viewport: { width: 402, height: 874 }, offlineMainnet: true });
    if (language !== "en") {
      await page.evaluate((code) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: code }));
      }, language);
      await page.reload();
    }
    await iosKeyboard(page);
    if (language === "ar") await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await page.getByTestId("sidebar-new-chat").first().click();

    const composer = page.locator(".composer-textarea");
    await composer.focus();
    await expect(composer).toBeFocused();
    await keyboard(page, BAR);
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");

    // Turn to landscape (874×402): iOS reports the whole height again while the 68px bar stays up.
    await page.setViewportSize({ width: 874, height: 402 });
    await keyboard(page, 0);
    await within(composer, 402 - BAR);

    // Move focus to the chat list's search field and back to the composer: the 68px bar stays accounted for.
    const search = page.getByRole("searchbox").first();
    await search.focus();
    await expect(search).toBeFocused();
    await composer.focus();
    await expect(composer).toBeFocused();

    if (shots) {
      await page.screenshot({ path: join(shots, `${tag}-keyboard-switch-${language}.png`), animations: "disabled" });
    }

    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    await within(composer, 402 - BAR);

    // Tapping a <label> to move between fields in Settings -> Privacy after a turn also keeps the bar.
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto("/#/settings/privacy");
    await page.getByRole("switch", { name: /Lock Screen|شاشة القفل/i }).click();
    const first = page.getByTestId("settings-password-new");
    const second = page.getByTestId("settings-password-confirm");
    await first.focus();
    await expect(first).toBeFocused();
    await keyboard(page, BAR);
    await page.setViewportSize({ width: 1024, height: 768 });
    await keyboard(page, 0);
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    await second.locator("..").click();
    await expect(second).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");

    await second.blur();
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "false");
  });

  test(`turning an installed phone with the soft keyboard up (${language}): moving focus between fields keeps keyboard state`, { tag: ["@feature:app.mobile-layout", "@feature:app.responsive"] }, async ({ peer }) => {
    const { page } = await peer(`turn-soft-${language}`, {
      mobile: true,
      viewport: { width: 402, height: 874 },
      offlineMainnet: true,
      beforeOpen: async (context) => {
        await context.addInitScript(() => {
          const real = window.matchMedia.bind(window);
          window.matchMedia = ((query: string) =>
            query === "(pointer: fine)"
              ? ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false } as MediaQueryList)
              : real(query)) as typeof window.matchMedia;
        });
      },
    });
    if (language !== "en") {
      await page.evaluate((code) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: code }));
      }, language);
      await page.reload();
    }
    await page.getByTestId("sidebar-new-chat").first().click();
    const composer = page.locator(".composer-textarea");
    await composer.focus();
    await expect(composer).toBeFocused();
    await page.setViewportSize({ width: 402, height: 471 });
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");

    // Turn to landscape (874×180 left above the keyboard, width never seen at full height yet) and switch to Search chats.
    await page.setViewportSize({ width: 874, height: 180 });
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    const search = page.getByRole("searchbox").first();
    await search.focus();
    await expect(search).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    await expect(page.locator(".account-footer")).toBeHidden();

    // Also test a two-field form on a 375×667 -> 667×180 phone rotation.
    await search.blur();
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/#/settings/privacy");
    await page.getByRole("switch", { name: /Lock Screen|شاشة القفل/i }).click();
    const first = page.getByTestId("settings-password-new");
    const second = page.getByTestId("settings-password-confirm");
    await first.focus();
    await expect(first).toBeFocused();
    await page.setViewportSize({ width: 375, height: 390 });
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    await page.setViewportSize({ width: 667, height: 180 });
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    await second.locator("..").click();
    await expect(second).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    await expect(page.getByTestId("mobile-tabs")).toBeHidden();

    await second.blur();
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "false");
  });
}
