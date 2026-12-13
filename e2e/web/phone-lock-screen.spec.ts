import type { Locator } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";

const SIDE_INSETS = { top: 24, bottom: 21, left: 47, right: 62 };

async function reachable(locator: Locator, top: number, bottom: number, left = 0, right = Infinity) {
  await locator.scrollIntoViewIfNeeded();
  await expect.poll(() => locator.evaluate((el, [t, b, l, r]) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const tappable = !!hit && (hit === el || el.contains(hit));
    return box.top >= t - 1 && box.bottom <= b + 1 && box.left >= l - 1 && box.right <= r + 1 && tappable
      ? "ok"
      : `${Math.round(box.left)}..${Math.round(box.right)} x ${Math.round(box.top)}..${Math.round(box.bottom)} (want ${l}..${r} x ${t}..${b}, tap=${tappable})`;
  }, [top, bottom, left, right] as const)).toBe("ok");
}

for (const language of ["en", "ar"] as const) {
  test(`on small and landscape phones (${language}): the lock screen fills the window, clears safe areas, and scrolls cleanly from title to Unlock`, { tag: ["@feature:app.mobile-layout", "@feature:settings.lock.startup"] }, async ({ peer }) => {
    const { page } = await peer(`lock-fit-${language}`, { mobile: true, viewport: { width: 390, height: 844 } });
    await page.goto("/#/settings/privacy");
    await page.getByRole("switch", { name: "Lock Screen" }).click();
    await page.getByLabel("New password", { exact: true }).fill("phone secret");
    await page.getByLabel("Confirm password", { exact: true }).fill("phone secret");
    await page.getByRole("button", { name: "Set password" }).click();
    await expect(page.getByText("Password set successfully")).toBeVisible();

    if (language === "ar") {
      await page.evaluate(() => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "ar" }));
      });
    }

    const cdp = await page.context().newCDPSession(page);

    // 1. Landscape at rest (568×320 with cutouts): <dialog> fills 0..568 × 0..320 and Unlock is never clipped off the dialog.
    await page.setViewportSize({ width: 568, height: 320 });
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: SIDE_INSETS });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
    await iosKeyboard(page);

    const dialog = page.locator("dialog[data-lock-screen]");
    await expect(dialog).toBeVisible();
    expect(await dialog.boundingBox()).toEqual({ x: 0, y: 0, width: 568, height: 320 });

    const heading = dialog.locator("h1");
    const field = dialog.locator("input[type=password]");
    const unlock = dialog.locator("button[type=submit]");

    await reachable(heading, SIDE_INSETS.top, 320 - SIDE_INSETS.bottom, SIDE_INSETS.left, 568 - SIDE_INSETS.right);
    await reachable(field, SIDE_INSETS.top, 320 - SIDE_INSETS.bottom, SIDE_INSETS.left, 568 - SIDE_INSETS.right);
    await field.fill("phone secret");
    await reachable(unlock, SIDE_INSETS.top, 320 - SIDE_INSETS.bottom, SIDE_INSETS.left, 568 - SIDE_INSETS.right);
    await field.fill("");
    await field.blur();

    // 2. Small upright (320×568) and landscape (667×375, 874×402) with the on-screen keyboard up.
    for (const s of [
      { width: 320, height: 568, kb: 250, insets: { top: 20, bottom: 0, left: 0, right: 0 } },
      { width: 667, height: 375, kb: 200, insets: SIDE_INSETS },
      { width: 874, height: 402, kb: 200, insets: SIDE_INSETS },
    ]) {
      const visible = s.height - s.kb;
      await page.setViewportSize({ width: s.width, height: s.height });
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: s.insets });
      await keyboard(page, 0);
      await field.focus();
      await keyboard(page, s.kb);
      await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");

      await reachable(heading, s.insets.top, visible, s.insets.left, s.width - s.insets.right);
      await reachable(field, s.insets.top, visible, s.insets.left, s.width - s.insets.right);
      await field.fill("phone secret");
      await reachable(unlock, s.insets.top, visible, s.insets.left, s.width - s.insets.right);
      await field.fill("");
    }

    // Unlock works from the scrolled landscape keyboard state.
    await field.fill("phone secret");
    await unlock.scrollIntoViewIfNeeded();
    await unlock.click();
    await expect(dialog).toHaveCount(0);
  });
}
