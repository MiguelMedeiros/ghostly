import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard } from "../support/keyboard";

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

async function expectWithinSafeArea(dialog: Locator, width: number, height: number) {
  await expect.poll(async () => {
    const box = await dialog.boundingBox();
    if (!box) return false;
    return (
      box.y >= LANDSCAPE_INSETS.top - 0.5 &&
      box.y + box.height <= height - LANDSCAPE_INSETS.bottom + 0.5 &&
      box.x >= LANDSCAPE_INSETS.left - 0.5 &&
      box.x + box.width <= width - LANDSCAPE_INSETS.right + 0.5
    );
  }).toBe(true);
}

for (const language of ["en", "ar"] as const) {
  test(
    `on a two-pane landscape phone (${language}), AddIdentityDialog and LinkQrDialog clear all safe areas and keep 44px touch targets`,
    { tag: ["@feature:app.mobile-layout", "@feature:app.responsive", "@feature:proofs.picker", "@feature:invite.qr.show"] },
    async ({ peer }) => {
      const shots = process.env.PR_SCREENSHOT_DIR;
      const tag = process.env.PR_SCREENSHOT_TAG ?? "shot";
      const ana = await peer(`identity-qr-safe-${language}`, {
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
      await page.goto("/#/identities");
      await page.reload();
      await setSafeArea(page, LANDSCAPE_INSETS);
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      // 1. AddIdentityDialog on 844x390 clears all 4 safe areas and keeps 44px touch targets.
      await page.getByTestId("identities-new").click();
      const addDialog = page.getByTestId("add-identity");
      await expect(addDialog).toBeVisible();
      await expectWithinSafeArea(addDialog, 844, 390);

      if (shots) {
        await page.screenshot({ path: join(shots, `${tag}-add-identity-${language}.png`), animations: "disabled" });
      }

      const closeBtn = addDialog.locator("button").first();
      const closeBox = (await closeBtn.boundingBox())!;
      expect(closeBox.width).toBeGreaterThanOrEqual(43.5);
      expect(closeBox.height).toBeGreaterThanOrEqual(43.5);

      await addDialog.getByTestId("add-identity-domain").click();
      const subjectInput = addDialog.getByTestId("add-identity-subject");
      await subjectInput.scrollIntoViewIfNeeded();
      const subjectBox = (await subjectInput.boundingBox())!;
      expect(subjectBox.height).toBeGreaterThanOrEqual(43.5);

      const startBtn = addDialog.getByTestId("add-identity-start");
      await startBtn.scrollIntoViewIfNeeded();
      const startBox = (await startBtn.boundingBox())!;
      expect(startBox.height).toBeGreaterThanOrEqual(43.5);

      await closeBtn.click();
      await expect(addDialog).toBeHidden();

      // 2. LinkQrDialog on 844x390 clears all 4 safe areas and keeps 44px URL field and buttons.
      await page.getByTestId("sidebar-new-chat").first().click();
      await page.getByTestId("chat-options").click();
      if (!(await page.getByTestId("chat-invite-qr").isVisible())) {
        await page.getByTestId("chat-more-open").click();
      }
      await page.getByTestId("chat-invite-qr").click();

      const qrDialog = page.getByTestId("link-qr");
      await expect(qrDialog).toBeVisible();
      await expectWithinSafeArea(qrDialog, 844, 390);

      const qrUrl = qrDialog.getByTestId("link-qr-url");
      await qrUrl.scrollIntoViewIfNeeded();
      const qrUrlBox = (await qrUrl.boundingBox())!;
      expect(qrUrlBox.height).toBeGreaterThanOrEqual(43.5);
    },
  );
}
