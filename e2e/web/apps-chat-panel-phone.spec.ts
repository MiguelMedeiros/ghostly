import type { Page } from "@playwright/test";
import { expect, test, type Peer } from "../support/fixtures";
import { serveStore } from "../support/appStore";
import { composerRow } from "../support/composer";
import { iosKeyboard, keyboard } from "../support/keyboard";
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

async function withBuiltIns(peer: Peer): Promise<void> {
  await serveStore(peer.context, { files: new Map() });
  await peer.context.addInitScript(() => {
    try { localStorage.setItem("ghostly-test-built-in-apps", "on"); } catch { /* opaque origin */ }
  });
  await peer.page.reload();
}

test(
  "on phones upright and sideways, a chat Mini-App panel keeps its frame above the home bar and keyboard and keeps 44 px header and resume targets",
  { tag: ["@feature:app.mobile-layout", "@feature:apps.view", "@feature:apps.built-in"] },
  async ({ peer }) => {
    const [ana, bob] = await Promise.all([
      peer("ana", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true }),
      peer("bob", { offlineMainnet: true }),
    ]);
    await Promise.all([withBuiltIns(ana), withBuiltIns(bob)]);
    await pair(ana, bob);
    const page = ana.page;
    const chatUrl = page.url();

    // Install and open Chess once in English.
    await iosKeyboard(page);
    await (await composerRow(page, "composer-apps")).click();
    await page.getByTestId("chat-built-in-app-open").click();
    await page.getByTestId("app-install-confirm").click();
    const app = page.getByTestId("mini-app");
    await expect(app).toBeVisible();
    await app.getByTestId("mini-app-close").click();
    await expect(app).toBeHidden();

    for (const language of ["en", "ar"] as const) {
      await page.evaluate((lang) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
      }, language);
      await page.goto(chatUrl);
      await page.reload();
      await iosKeyboard(page);
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

      for (const vp of [
        { width: 375, height: 667, kb: 260, insets: UPRIGHT_INSETS },
        { width: 320, height: 568, kb: 220, insets: UPRIGHT_INSETS },
        { width: 667, height: 375, kb: 180, insets: LANDSCAPE_INSETS },
        { width: 568, height: 320, kb: 150, insets: LANDSCAPE_INSETS },
      ]) {
        const label = `${language} ${vp.width}x${vp.height}`;
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await setSafeArea(page, vp.insets);

        await (await composerRow(page, "composer-apps")).click();
        await page.getByTestId("chat-app-open").first().click();
        await expect(app).toBeVisible();
        const frame = app.locator("iframe");
        await expect(frame).toBeVisible();

        expect.soft(
          await smallTargets(page, 44, "[data-testid=mini-app] button, [data-testid=mini-app] summary"),
          `header targets ${label}`,
        ).toEqual([]);

        const checkBounds = async (expectedBottom: number) => {
          const deadline = Date.now() + 1500;
          let last = "";
          while (Date.now() < deadline) {
            const fBox = await frame.boundingBox();
            if (fBox) {
              last = `${Math.round(fBox.x)}..${Math.round(fBox.x + fBox.width)}, bottom=${Math.round(fBox.y + fBox.height)} (expected ${expectedBottom})`;
              if (
                fBox.x >= vp.insets.left - 0.5 &&
                fBox.x + fBox.width <= vp.width - vp.insets.right + 0.5 &&
                Math.abs(fBox.y + fBox.height - expectedBottom) <= 1
              ) return "ok";
            }
            await page.waitForTimeout(50);
          }
          return last;
        };

        expect.soft(await checkBounds(vp.height - vp.insets.bottom), `frame safe-area bounds ${label}`).toBe("ok");

        // Keyboard up: frame ends flush at keyboard top with no extra home-bar gap.
        await frame.focus();
        await keyboard(page, vp.kb);
        await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
        expect.soft(await checkBounds(vp.height - vp.kb), `frame keyboard bounds ${label}`).toBe("ok");
        await keyboard(page, 0);

        // Back to chat: the resume bar is at least 44 px tall.
        await app.getByTestId("mini-app-back").click();
        const resume = page.getByTestId("mini-app-resume");
        await expect(resume).toBeVisible();
        expect.soft(
          await smallTargets(page, 44, "[data-testid=mini-app-resume]"),
          `resume target ${label}`,
        ).toEqual([]);

        // Re-open and close cleanly for next iteration.
        await resume.click();
        await expect(app).toBeVisible();
        await app.getByTestId("mini-app-close").click();
        await expect(app).toBeHidden();
      }
    }
  },
);
