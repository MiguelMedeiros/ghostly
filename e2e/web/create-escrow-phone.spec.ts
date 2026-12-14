import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { HeadlessBot } from "../support/headless";
import { iosKeyboard, keyboard } from "../support/keyboard";
import { smallTargets } from "../support/touchTargets";

const UPRIGHT_INSETS = { top: 47, bottom: 34, left: 0, right: 0 };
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
  "on a phone upright and on its side, CreateEscrowModal stays clear of safe areas and the keyboard and keeps 44 px chip targets",
  { tag: ["@feature:app.mobile-layout", "@feature:payments.escrow.card"] },
  async ({ peer, relay }) => {
    test.setTimeout(5 * 60_000);
    const relayUrl = await relay.listen();
    const bot = new HeadlessBot();
    try {
      await bot.start(relayUrl, "GroupBot");
      const [alice, bob] = await Promise.all([
        peer("escrow-phone-alice", { mobile: true, viewport: { width: 320, height: 568 }, offlineMainnet: true }),
        peer("escrow-phone-bob", { offlineMainnet: true }),
      ]);
      const { page } = alice;
      await iosKeyboard(page);

      const created = await bot.run("group", "create", "Escrow Phone Room", "--mesh");
      const groupId = created.group as string;
      const { link } = await bot.run("group", "link", groupId) as { link: string };
      const code = link.includes("#/join/") ? link.slice(link.indexOf("#/join/") + "#/join/".length) : link;
      await page.goto(`/#/join/${code}`);
      await bob.page.goto(`/#/join/${code}`);
      await expect(page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 120_000 });
      await expect(page.getByTestId("group-members")).toContainText("2 of 2 reachable", { timeout: 120_000 });
      const groupHash = new URL(page.url()).hash;

      for (const language of ["en", "ar"] as const) {
        await page.evaluate((lang) => {
          const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
          localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
        }, language);
        await page.goto(`/${groupHash}`);
        await page.reload();
        await iosKeyboard(page);
        await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
        await expect(page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 60_000 });

        for (const vp of [
          { width: 320, height: 568, kb: 240, insets: UPRIGHT_INSETS },
          { width: 375, height: 667, kb: 260, insets: UPRIGHT_INSETS },
          { width: 667, height: 375, kb: 200, insets: LANDSCAPE_INSETS },
          { width: 844, height: 390, kb: 200, insets: LANDSCAPE_INSETS },
        ]) {
          await page.setViewportSize({ width: vp.width, height: vp.height });
          await setSafeArea(page, vp.insets);

          await page.getByTestId("composer-more").click();
          await page.getByTestId("composer-escrow").click();
          const modal = page.getByTestId("create-escrow-modal");
          await expect(modal).toBeVisible();
          await modal.getByTestId("create-escrow-mode-taproot-csv-v1").click();
          await modal.getByTestId("create-escrow-advanced-toggle").click();
          await expect(modal.getByTestId("create-escrow-advanced-panel")).toBeVisible();

          // Keyboard down: modal box stays clear of notch, status bar, side insets, and home indicator.
          const restBox = (await modal.boundingBox())!;
          expect(restBox.x, `rest left ${language} ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(vp.insets.left - 0.5);
          expect(restBox.x + restBox.width, `rest right ${language} ${vp.width}x${vp.height}`).toBeLessThanOrEqual(vp.width - vp.insets.right + 0.5);
          expect(restBox.y, `rest top ${language} ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(vp.insets.top - 0.5);
          expect(restBox.y + restBox.height, `rest bottom ${language} ${vp.width}x${vp.height}`).toBeLessThanOrEqual(vp.height - vp.insets.bottom + 0.5);

          if (vp.width < 768) {
            await modal.evaluate((el) => { el.scrollTop = 0; });
            expect(
              await smallTargets(page, 44, "[data-testid^=create-escrow-chip-], [data-testid^=create-escrow-mode-], [data-testid=create-escrow-advanced-toggle]"),
              `top targets ${language} ${vp.width}x${vp.height}`,
            ).toEqual([]);
            await modal.getByTestId("create-escrow-submit").scrollIntoViewIfNeeded();
            expect(
              await smallTargets(page, 44, "[data-testid^=create-escrow-network-], [data-testid=create-escrow-submit]"),
              `bottom targets ${language} ${vp.width}x${vp.height}`,
            ).toEqual([]);
            await modal.evaluate((el) => { el.scrollTop = 0; });
          }

          // Keyboard up: modal stays between top safe-area and keyboard, and Create Escrow scrolls into reach above keyboard.
          await modal.getByTestId("create-escrow-terms").focus();
          await keyboard(page, vp.kb);
          await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
          const visible = vp.height - vp.kb;
          await expect.poll(async () => {
            const kbBox = (await modal.boundingBox())!;
            return kbBox.y >= vp.insets.top - 0.5 && kbBox.y + kbBox.height <= visible + 0.5;
          }, { message: `kb bounds ${language} ${vp.width}x${vp.height}` }).toBe(true);
          await modal.getByTestId("create-escrow-submit").scrollIntoViewIfNeeded();
          const submitBox = (await modal.getByTestId("create-escrow-submit").boundingBox())!;
          expect(submitBox.y + submitBox.height, `submit above kb ${language} ${vp.width}x${vp.height}`).toBeLessThanOrEqual(visible + 0.5);

          await keyboard(page, 0);
          await page.keyboard.press("Escape");
          await expect(modal).toHaveCount(0);
        }
      }
    } finally {
      await bot.stop();
    }
  },
);
