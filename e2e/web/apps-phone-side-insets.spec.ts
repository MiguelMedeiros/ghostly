import type { Locator, Page } from "@playwright/test";
import { expect, test, type Peer } from "../support/fixtures";
import { pair } from "../support/paired";
import { composerRow } from "../support/composer";
import { serveStore } from "../support/appStore";

/*
 * A phone on its side, the notch or camera at one end: the Apps screens that cover the whole screen (Add, the install
 * screen, + → Apps, the which-chat picker, the app's panel in a chat) are fixed layers over the viewport, so the page's
 * own side insets (#root) do not reach them. Their words and buttons must stay clear of the notch on either side.
 */
const SIDE = { top: 24, bottom: 21, left: 47, right: 62 };

async function setSafeArea(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: SIDE });
  await expect.poll(() => page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.padding = "0 env(safe-area-inset-right) 0 env(safe-area-inset-left)";
    const s = getComputedStyle(probe);
    const out = `${s.paddingLeft},${s.paddingRight}`;
    probe.remove();
    return out;
  })).toBe(`${SIDE.left}px,${SIDE.right}px`);
}

/** Built-in apps on for this peer (Chess), as in a released build: set before the page loads. */
async function withBuiltIns(peer: Peer): Promise<void> {
  await serveStore(peer.context, { files: new Map() });
  await peer.context.addInitScript(() => { try { localStorage.setItem("ghostly-test-built-in-apps", "on"); } catch { /* opaque origin */ } });
  await peer.page.reload();
}

/** The words and controls of `layer` that reach under the notch on either side: none is the answer. */
async function underNotch(layer: Locator): Promise<string[]> {
  await expect(layer).toBeVisible();
  // Once its slide and fade have ended: a layer fading in is at opacity 0, and every part of it would be passed over.
  return layer.evaluate(async (root, [left, right]) => {
    await Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {})));
    const width = window.innerWidth;
    const out: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>("h2, p, label, input, button, a")) {
      const box = el.getBoundingClientRect();
      // A line for screen readers only (`sr-only`, 1 px) is not drawn.
      if (box.width <= 1 || box.height <= 1 || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      if (box.left < left - 0.5 || box.right > width - right + 0.5) {
        out.push(`${el.tagName.toLowerCase()}${el.dataset.testid ? `[${el.dataset.testid}]` : ""} ${Math.round(box.left)}..${Math.round(box.right)} of ${left}..${width - right}`);
      }
    }
    return out;
  }, [SIDE.left, SIDE.right] as const);
}

for (const language of ["en", "ar"] as const) {
  test(`${language}, a phone on its side: Apps' sheets and the app's panel keep clear of the notch`, { tag: ["@feature:app.mobile-layout", "@feature:apps.page", "@feature:apps.view", "@feature:apps.built-in"] }, async ({ peer }) => {
    const [ana, bob] = await Promise.all([peer("ana"), peer("bob")]);
    await Promise.all([withBuiltIns(ana), withBuiltIns(bob)]);
    await pair(ana, bob);
    const page = ana.page;
    const chatAt = page.url();
    if (language === "ar") {
      await page.evaluate(() => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "ar" }));
      });
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    }

    let installed = false;
    for (const screen of [{ width: 667, height: 375 }, { width: 568, height: 320 }]) {
      const at = `${language} ${screen.width}x${screen.height}`;
      await page.setViewportSize(screen);
      await setSafeArea(page);

      // In the chat: + → Apps, Chess's install screen from there (once), and the app's panel over the chat.
      await page.goto(chatAt);
      await (await composerRow(page, "composer-apps")).click();
      const apps = page.getByTestId("chat-apps");
      expect.soft(await underNotch(apps), `+ → Apps ${at}`).toEqual([]);
      if (!installed) {
        await apps.getByTestId("chat-built-in-app-open").click();
        const install = page.getByTestId("app-install");
        expect.soft(await underNotch(install), `install screen ${at}`).toEqual([]);
        await install.getByTestId("app-install-confirm").click();
        installed = true;
      } else {
        await apps.getByTestId("chat-app-open").first().click();
      }
      const app = page.getByTestId("mini-app");
      expect.soft(await underNotch(app), `app panel ${at}`).toEqual([]);
      await app.getByTestId("mini-app-close").click();
      await expect(app).toBeHidden();

      // On the Apps page: Add, and Open's which-chat picker.
      await page.goto("/#/apps");
      await page.getByTestId("apps-add").click();
      expect.soft(await underNotch(page.getByTestId("apps-add-dialog")), `Add ${at}`).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("apps-add-dialog")).toHaveCount(0);
      await page.getByTestId("installed-app-open").first().click();
      expect.soft(await underNotch(page.getByTestId("app-chat-picker")), `chat picker ${at}`).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("app-chat-picker")).toHaveCount(0);
      // The installed app's screen: the install screen's own layer.
      await page.getByTestId("installed-app").first().getByRole("button").first().click();
      expect.soft(await underNotch(page.getByTestId("app-details")), `details ${at}`).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("app-details")).toHaveCount(0);
    }
  });
}
