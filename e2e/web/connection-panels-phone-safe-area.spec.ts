import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";
import { pair } from "../support/paired";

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

async function outsideSafeArea(panel: Locator, insets: { top: number; bottom: number; left: number; right: number }): Promise<string[]> {
  await expect(panel).toBeVisible();
  return panel.evaluate((root, ins) => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const box = root.getBoundingClientRect();
    const out: string[] = [];
    if (box.top < ins.top - 0.5) out.push(`top=${box.top.toFixed(1)} < ${ins.top}`);
    if (box.bottom > h - ins.bottom + 0.5) out.push(`bottom=${box.bottom.toFixed(1)} > ${h - ins.bottom}`);
    if (box.left < ins.left - 0.5) out.push(`left=${box.left.toFixed(1)} < ${ins.left}`);
    if (box.right > w - ins.right + 0.5) out.push(`right=${box.right.toFixed(1)} > ${w - ins.right}`);
    for (const el of root.querySelectorAll<HTMLElement>("button, label, summary, p, li")) {
      const b = el.getBoundingClientRect();
      if (b.width <= 1 || b.height <= 1 || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      if (b.left < ins.left - 0.5 || b.right > w - ins.right + 0.5) {
        out.push(`${el.tagName.toLowerCase()}${el.dataset.testid ? `[${el.dataset.testid}]` : ""} ${Math.round(b.left)}..${Math.round(b.right)}`);
      }
    }
    return out;
  }, insets);
}

test(
  "on a phone on its side, ChatConnection and GroupConnection popovers stay inside horizontal and bottom safe areas",
  { tag: ["@feature:app.mobile-layout", "@feature:transport.indicator", "@feature:groups.connection"] },
  async ({ peer }) => {
    const [ana, bob] = await Promise.all([
      peer("conn-phone-ana", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true }),
      peer("conn-phone-bob", { offlineMainnet: true }),
    ]);
    await pair(ana, bob);
    const page = ana.page;
    const chatUrl = page.url();

    // Create a group so GroupConnection is also measured in real Chromium.
    await page.goto("/#/");
    await page.getByTestId("sidebar-new-more").click();
    await page.getByTestId("new-group").click();
    await page.getByTestId("new-group-name").fill("Safe area crew");
    await page.getByTestId("new-group-create").click();
    await page.getByTestId("group-share-dialog").getByTestId("group-share-done").click();
    await expect(page.getByTestId("group-name")).toHaveText("Safe area crew");
    const groupUrl = page.url();

    for (const language of ["en", "ar"] as const) {
      await page.evaluate((lang) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
      }, language);
      await page.goto(chatUrl);
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      for (const vp of [
        { width: 568, height: 320 },
        { width: 667, height: 375 },
      ]) {
        const at = `${language} ${vp.width}x${vp.height}`;
        await page.setViewportSize(vp);
        await setSafeArea(page, LANDSCAPE_INSETS);

        // 1:1 chat connection panel
        await page.goto(chatUrl);
        await page.getByTestId("connection-options").click();
        if ((await page.getByTestId("connection-menu").getAttribute("open")) === null) await page.getByTestId("connection-options").click();
        const chatPanel = page.locator("[data-testid=connection-menu] > [role=dialog]");
        expect(await outsideSafeArea(chatPanel, LANDSCAPE_INSETS), `chat connection ${at}`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(chatPanel).toBeHidden();

        // Group connection panel
        await page.goto(groupUrl);
        await page.getByTestId("group-connection-options").click();
        const groupPanel = page.locator("#root [role=dialog]").first();
        expect(await outsideSafeArea(groupPanel, LANDSCAPE_INSETS), `group connection ${at}`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(groupPanel).toHaveCount(0);
      }
    }
  },
);

for (const language of ["en", "ar"] as const) {
  test(
    `on a two-pane landscape phone (${language}) with the keyboard up, ChatConnection and GroupConnection stay above the keyboard with 44px touch controls`,
    { tag: ["@feature:app.mobile-layout", "@feature:app.responsive", "@feature:transport.indicator", "@feature:groups.connection"] },
    async ({ peer }) => {
      const shots = process.env.PR_SCREENSHOT_DIR;
      const tag = process.env.PR_SCREENSHOT_TAG ?? "shot";
      const [ana, bob] = await Promise.all([
        peer(`conn-wide-ana-${language}`, { mobile: true, viewport: { width: 390, height: 844 }, offlineMainnet: true }),
        peer(`conn-wide-bob-${language}`, { offlineMainnet: true }),
      ]);
      await pair(ana, bob);
      const page = ana.page;
      const chatUrl = page.url();

      await page.goto("/#/");
      await page.getByTestId("sidebar-new-more").click();
      await page.getByTestId("new-group").click();
      await page.getByTestId("new-group-name").fill("Wide landscape crew");
      await page.getByTestId("new-group-create").click();
      await page.getByTestId("group-share-dialog").getByTestId("group-share-done").click();
      await expect(page.getByTestId("group-name")).toHaveText("Wide landscape crew");
      const groupUrl = page.url();

      if (language !== "en") {
        await page.evaluate((lang) => {
          const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
          localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
        }, language);
      }
      await iosKeyboard(page);
      await page.setViewportSize({ width: 844, height: 390 });
      await page.goto(chatUrl);
      await page.reload();
      await setSafeArea(page, LANDSCAPE_INSETS);
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      // 1. ChatConnection on 844×390 with 200px keyboard up (190px visible).
      const composer = page.locator(".composer-textarea");
      await composer.focus();
      await keyboard(page, 200);
      await page.getByTestId("connection-options").click();
      if ((await page.getByTestId("connection-menu").getAttribute("open")) === null) await page.getByTestId("connection-options").click();
      const chatPanel = page.locator("[data-testid=connection-menu] > [role=dialog]");
      await expect(chatPanel).toBeVisible();
      await page.waitForTimeout(100);

      if (shots) {
        await page.screenshot({ path: join(shots, `${tag}-chat-conn-${language}.png`), animations: "disabled" });
      }

      if (shots && tag === "before") {
        await keyboard(page, 0);
        await page.goto(groupUrl);
        await page.locator(".composer-textarea").focus();
        await keyboard(page, 200);
        await page.getByTestId("group-connection-options").click();
        await expect(page.locator("[data-testid=group-connection] > [role=dialog]")).toBeVisible();
        await page.waitForTimeout(100);
        await page.screenshot({ path: join(shots, `${tag}-group-conn-${language}.png`), animations: "disabled" });
        await page.goto(chatUrl);
        await page.locator(".composer-textarea").focus();
        await keyboard(page, 200);
        await page.getByTestId("connection-options").click();
        if ((await page.getByTestId("connection-menu").getAttribute("open")) === null) await page.getByTestId("connection-options").click();
        await expect(chatPanel).toBeVisible();
      }

      await expect.poll(async () => {
        const b = (await chatPanel.boundingBox())!;
        return b.y >= LANDSCAPE_INSETS.top - 0.5 && b.y + b.height <= 190.5;
      }).toBe(true);

      const detailsSummary = chatPanel.getByTestId("connection-details-summary");
      await detailsSummary.scrollIntoViewIfNeeded();
      const detailsBox = (await detailsSummary.boundingBox())!;
      expect(detailsBox.width).toBeGreaterThanOrEqual(43.5);
      expect(detailsBox.height).toBeGreaterThanOrEqual(43.5);
      await detailsSummary.click();
      const keyYou = chatPanel.getByTestId("connection-key-you");
      await keyYou.scrollIntoViewIfNeeded();
      const keyBox = (await keyYou.boundingBox())!;
      expect(keyBox.height).toBeGreaterThanOrEqual(43.5);

      await keyboard(page, 0);
      await page.keyboard.press("Escape");

      // 2. GroupConnection on 844×390 with 200px keyboard up (190px visible) and 44×44 trigger target.
      await page.goto(groupUrl);
      const groupTrigger = page.getByTestId("group-connection-options");
      await expect(groupTrigger).toBeVisible();
      const groupTriggerBox = (await groupTrigger.boundingBox())!;
      expect(groupTriggerBox.width).toBeGreaterThanOrEqual(43.5);
      expect(groupTriggerBox.height).toBeGreaterThanOrEqual(43.5);

      await page.locator(".composer-textarea").focus();
      await keyboard(page, 200);
      await groupTrigger.click();
      const groupPanel = page.locator("[data-testid=group-connection] > [role=dialog]");
      await expect(groupPanel).toBeVisible();
      await page.waitForTimeout(100);

      if (shots && tag !== "before") {
        await page.screenshot({ path: join(shots, `${tag}-group-conn-${language}.png`), animations: "disabled" });
      }

      await expect.poll(async () => {
        const b = (await groupPanel.boundingBox())!;
        return b.y >= LANDSCAPE_INSETS.top - 0.5 && b.y + b.height <= 190.5;
      }).toBe(true);
    },
  );
}
