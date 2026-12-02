import type { Page } from "@playwright/test";
import { pasteInvite } from "../support/clipboard";
import { expect, test } from "../support/fixtures";
import { HeadlessBot } from "../support/headless";
import { smallTargets } from "../support/touchTargets";

const UPRIGHT_INSETS = { top: 47, bottom: 34, left: 0, right: 0 };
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
  "on a phone upright and on its side, the Tasks and Usage panels keep 44 px targets and stay clear of the notch and home bar",
  { tag: ["@feature:app.mobile-layout", "@feature:chat.status-cards", "@feature:chat.status-cards.usage"] },
  async ({ peer, relay }) => {
    test.setTimeout(5 * 60_000);
    const relayUrl = await relay.listen();
    const bot = new HeadlessBot();
    try {
      await bot.start(relayUrl, "Coordinator");
      const person = await peer("status-phone", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true });
      const { page } = person;

      const invite = await bot.run("invite", "create", "--label", "phone");
      await page.getByRole("button", { name: "Join chat", exact: true }).first().click();
      await pasteInvite(page, invite.invite as string);
      await bot.run("chat", "wait", invite.chat as string, "--until", "live", "--timeout", "120");
      await expect(page.getByTestId("connection-options")).toHaveAccessibleName(/Connected · /, { timeout: 90_000 });
      const chatHash = new URL(page.url()).hash;

      const resets = new Date(Date.now() + 3 * 3_600_000).toISOString();
      const week = new Date(Date.now() + 3 * 86_400_000).toISOString();
      await bot.run("task", "send", invite.chat as string, "--id", "t1", "--title", "Fix phone safe area", "--progress", "45", "--wait", "sent");
      await bot.run("task", "send", invite.chat as string, "--id", "t2", "--title", "Shipped header fix", "--status", "done", "--progress", "100", "--wait", "sent");
      await bot.run("usage", "send", invite.chat as string, "--label", "Claude Max", "--account", "work", "--left", "14", "--window", "5 h", "--resets", resets,
        "--also", `7d=41@${week}`, "--wait", "sent");
      await expect(page.getByTestId("chat-usage-open")).toBeVisible({ timeout: 60_000 });

      for (const language of ["en", "ar"] as const) {
        await page.evaluate((lang) => {
          const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
          localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
        }, language);
        await page.goto(`/${chatHash}`);
        await page.reload();
        await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
        await expect(page.getByTestId("chat-usage-open")).toBeVisible({ timeout: 30_000 });

        for (const vp of [
          { width: 375, height: 667, insets: UPRIGHT_INSETS },
          { width: 667, height: 375, insets: LANDSCAPE_INSETS },
          { width: 844, height: 390, insets: LANDSCAPE_INSETS },
        ]) {
          await page.setViewportSize({ width: vp.width, height: vp.height });
          await setSafeArea(page, vp.insets);

          // Usage panel: 44 px targets on phones, and all controls clear of the notch and home bar.
          await page.getByTestId("chat-usage-open").click();
          const usagePanel = page.getByTestId("chat-usage-panel");
          await expect(usagePanel).toBeVisible();
          await usagePanel.getByTestId("chat-usage-info").click();
          await expect(usagePanel.getByTestId("chat-usage-info-text")).toBeVisible();
          if (vp.width < 768) {
            expect(await smallTargets(page, 44, "[data-testid=chat-usage-panel] button"), `usage targets ${language} ${vp.width}x${vp.height}`).toEqual([]);
          }
          for (const id of ["chat-usage-info", "chat-usage-close", "usage-details"]) {
            const box = (await usagePanel.getByTestId(id).boundingBox())!;
            expect(box.x, `usage ${id} left ${language} ${vp.width}`).toBeGreaterThanOrEqual(vp.insets.left - 0.5);
            expect(box.x + box.width, `usage ${id} right ${language} ${vp.width}`).toBeLessThanOrEqual(vp.width - vp.insets.right + 0.5);
          }
          const usageBox = (await usagePanel.boundingBox())!;
          expect(usageBox.y + usageBox.height, `usage bottom ${language} ${vp.width}`).toBeLessThanOrEqual(vp.height + 0.5);
          if (vp.width >= 768) {
            expect(usageBox.y + usageBox.height, `usage popover above home bar ${language}`).toBeLessThanOrEqual(vp.height - vp.insets.bottom + 0.5);
          }
          await page.keyboard.press("Escape");
          await expect(usagePanel).toHaveCount(0);

          // Tasks panel: header button (when directly shown) & panel buttons >= 44 px, and content clear of side insets.
          if (await page.getByTestId("chat-tasks").isVisible()) {
            if (vp.width < 768) {
              expect(await smallTargets(page, 44, "[data-testid=chat-tasks]"), `chat-tasks header target ${language} ${vp.width}`).toEqual([]);
            }
            await page.getByTestId("chat-tasks").click();
          } else {
            await page.getByTestId("chat-options").filter({ visible: true }).click();
            await page.getByTestId("chat-tasks").click();
          }
          const tasksPanel = page.getByTestId("chat-tasks-panel");
          await expect(tasksPanel).toBeVisible();
          await tasksPanel.getByTestId("chat-tasks-finished-toggle").click();
          await expect(tasksPanel.getByTestId("chat-tasks-finished-toggle")).toHaveAttribute("aria-expanded", "true");
          if (vp.width < 768) {
            expect(await smallTargets(page, 44, "[data-testid=chat-tasks-panel] button"), `tasks targets ${language} ${vp.width}x${vp.height}`).toEqual([]);
          }
          for (const id of ["chat-tasks-summary", "chat-tasks-info", "chat-tasks-close"]) {
            const box = (await tasksPanel.getByTestId(id).boundingBox())!;
            expect(box.x, `tasks ${id} left ${language} ${vp.width}`).toBeGreaterThanOrEqual(vp.insets.left - 0.5);
            expect(box.x + box.width, `tasks ${id} right ${language} ${vp.width}`).toBeLessThanOrEqual(vp.width - vp.insets.right + 0.5);
          }
          await page.keyboard.press("Escape");
          await expect(tasksPanel).toHaveCount(0);
        }
      }
    } finally {
      await bot.stop();
    }
  },
);
