import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { pair } from "../support/paired";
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
  "on a phone upright and on its side, ContactIdentitiesPanel keeps 44 px targets and stays clear of horizontal and vertical safe areas",
  { tag: ["@feature:app.mobile-layout", "@feature:proofs.page"] },
  async ({ peer }) => {
    const [ana, bob] = await Promise.all([
      peer("id-phone-ana", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true }),
      peer("id-phone-bob", { offlineMainnet: true }),
    ]);
    await pair(ana, bob);
    const page = ana.page;
    const chatUrl = page.url();

    for (const language of ["en", "ar"] as const) {
      await page.evaluate((lang) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
      }, language);
      await page.goto(chatUrl);
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      for (const vp of [
        { width: 320, height: 568, insets: UPRIGHT_INSETS },
        { width: 568, height: 320, insets: LANDSCAPE_INSETS },
        { width: 667, height: 375, insets: LANDSCAPE_INSETS },
      ]) {
        const at = `${language} ${vp.width}x${vp.height}`;
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await setSafeArea(page, vp.insets);

        const headerBadges = page.getByTestId("chat-identity-badges");
        if (!(await headerBadges.isVisible())) {
          await page.getByTestId("chat-options").click();
        }
        await page.getByTestId("chat-identity-badges").click();

        const panel = page.getByTestId("chat-identities");
        await expect(panel).toBeVisible();

        expect(await smallTargets(page, 44, "[data-testid=chat-identities] button"), `front targets ${at}`).toEqual([]);

        const clipped = await panel.evaluate(async (root, [ins]) => {
          await Promise.all(
            document.getAnimations()
              .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
              .map((a) => a.finished.catch(() => {})),
          );
          const w = window.innerWidth;
          const rootBox = root.getBoundingClientRect();
          const out: string[] = [];
          if (rootBox.top < ins.top - 0.5) out.push(`root.top=${rootBox.top.toFixed(1)} < ${ins.top}`);
          for (const el of root.querySelectorAll<HTMLElement>("h2, h3, p, button")) {
            const box = el.getBoundingClientRect();
            if (box.width <= 1 || box.height <= 1 || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
            if (box.left < ins.left - 0.5 || box.right > w - ins.right + 0.5) {
              out.push(`${el.tagName.toLowerCase()}${el.dataset.testid ? `[${el.dataset.testid}]` : ""} ${Math.round(box.left)}..${Math.round(box.right)}`);
            }
          }
          return out;
        }, [vp.insets] as const);
        expect(clipped, `safe-area bounds ${at}`).toEqual([]);

        // Turn the Ghostly card over and verify Copy key and Back to cards meet 44 px.
        const cardRadio = panel.locator("[role=radio]").first();
        await cardRadio.focus();
        await page.keyboard.press("Enter");
        await expect(panel.getByTestId("chat-identity-back")).toBeVisible();
        await panel.getByTestId("chat-identity-copy-key").scrollIntoViewIfNeeded();
        expect(await smallTargets(page, 44, "[data-testid=chat-identity-back] button"), `back targets ${at}`).toEqual([]);

        await panel.getByTestId("chat-identities-close").click();
        await expect(panel).toHaveCount(0);
      }
    }
  },
);
