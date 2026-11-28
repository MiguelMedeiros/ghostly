import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { APP_URL, serveStore, testStore } from "../support/appStore";
import { iosKeyboard, keyboard } from "../support/keyboard";
import { smallTargets } from "../support/touchTargets";

const UPRIGHT_INSETS = { top: 59, bottom: 34, left: 0, right: 0 };
const LANDSCAPE_LEFT_NOTCH = { top: 24, bottom: 21, left: 47, right: 0 };
const LANDSCAPE_BOTH_INSETS = { top: 24, bottom: 21, left: 47, right: 62 };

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
  "on a phone upright and on its side, a full-screen Mini-App opened alone keeps Close and its frame inside physical safe areas and above the keyboard",
  { tag: ["@feature:app.mobile-layout", "@feature:apps.view"] },
  async ({ peer }) => {
    const store = await testStore({ permissions: [], view: "full", title: "Notes", tagline: "Quick notes" });
    const { context, page } = await peer("alone-safe-area", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true });
    await serveStore(context, store);
    await iosKeyboard(page);

    await page.goto("/#/apps");
    await page.getByTestId("apps-add").click();
    await page.getByTestId("apps-add-url").fill(APP_URL);
    await page.getByTestId("apps-add-check").click();
    await page.getByTestId("app-install-confirm").click();
    await expect(page.getByTestId("installed-app")).toBeVisible();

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
        { width: 667, height: 375, kb: 180, insets: LANDSCAPE_LEFT_NOTCH },
        { width: 568, height: 320, kb: 150, insets: LANDSCAPE_BOTH_INSETS },
        { width: 844, height: 390, kb: 190, insets: LANDSCAPE_BOTH_INSETS },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await setSafeArea(page, vp.insets);

        await page.getByTestId("installed-app-open").first().click();
        const app = page.getByTestId("mini-app");
        await expect(app).toHaveAttribute("data-place", "alone");

        if (vp.width < 768) {
          expect(await smallTargets(page, 44, "[data-testid=mini-app] button"), `targets ${language} ${vp.width}x${vp.height}`).toEqual([]);
        }

        const close = app.locator("button").first();
        const title = app.getByTestId("mini-app-title");
        const frame = app.locator("iframe");
        await expect(frame).toBeVisible();

        await expect.poll(async () => {
          const [cBox, tBox, fBox] = await Promise.all([close.boundingBox(), title.boundingBox(), frame.boundingBox()]);
          if (!cBox || !tBox || !fBox) return false;
          return (
            cBox.y >= vp.insets.top - 0.5 &&
            cBox.x >= vp.insets.left - 0.5 &&
            cBox.x + cBox.width <= vp.width - vp.insets.right + 0.5 &&
            tBox.x >= vp.insets.left - 0.5 &&
            tBox.x + tBox.width <= vp.width - vp.insets.right + 0.5 &&
            fBox.x >= vp.insets.left - 0.5 &&
            fBox.x + fBox.width <= vp.width - vp.insets.right + 0.5 &&
            Math.abs(fBox.y + fBox.height - (vp.height - vp.insets.bottom)) <= 1
          );
        }, { message: `rest bounds ${language} ${vp.width}x${vp.height}`, timeout: 3000 }).toBe(true);

        // With the keyboard up, the frame ends flush at the keyboard top (no extra home-bar padding above the keyboard).
        await frame.focus();
        await keyboard(page, vp.kb);
        await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
        const visible = vp.height - vp.kb;
        await expect.poll(async () => {
          const fBox = await frame.boundingBox();
          return !!fBox && Math.abs(fBox.y + fBox.height - visible) <= 1;
        }, { message: `kb bounds ${language} ${vp.width}x${vp.height}`, timeout: 3000 }).toBe(true);

        await keyboard(page, 0);
        await close.click();
        await expect(app).toHaveCount(0);
      }
    }
  },
);
