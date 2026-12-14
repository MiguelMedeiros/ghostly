import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { composerRow } from "../support/composer";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";
import { pair } from "../support/paired";

// covers: app.mobile-layout, app.responsive, payments.chat.cards, proofs.composer

const CUTOUTS = { top: 24, bottom: 21, left: 47, right: 62 };

async function setSafeArea(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: CUTOUTS });
}

async function boxOf(locator: Locator) {
  const box = (await locator.boundingBox())!;
  return { top: box.y, bottom: box.y + box.height, left: box.x, right: box.x + box.width, width: box.width, height: box.height };
}

for (const language of ["en", "ar"] as const) {
  test(`landscape phone two panes wide (${language}): payment and identity composer sheets stay clear of top cutout and keyboard with 44px controls`, { tag: ["@feature:app.mobile-layout", "@feature:app.responsive", "@feature:payments.chat.cards", "@feature:proofs.composer"] }, async ({ peer }) => {
    const shots = process.env.PR_SCREENSHOT_DIR;
    const tag = process.env.PR_SCREENSHOT_TAG ?? "shot";

    const [ana, bob] = await Promise.all([
      peer(`sheet-ana-${language}`, { mobile: true, viewport: { width: 390, height: 844 }, offlineMainnet: true }),
      peer(`sheet-bob-${language}`, { offlineMainnet: true }),
    ]);

    for (const p of [ana, bob]) {
      await p.page.goto("/#/wallet");
      await p.page.getByTestId("wallet-add").click();
      await p.page.getByTestId("new-wallet-type-cashu").click();
      await expect(p.page.getByTestId("new-wallet")).toHaveCount(0);
      await p.page.goto("/#/");
    }

    await pair(ana, bob);
    const page = ana.page;
    const chatUrl = page.url();

    if (language !== "en") {
      await page.evaluate((code) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: code }));
      }, language);
      await page.reload();
    }
    await iosKeyboard(page);
    await setSafeArea(page);
    await page.goto(chatUrl);
    if (language === "ar") await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

    // Turn phone on its side: 874×402 (>= 768px two-pane layout on modern iPhones).
    await page.setViewportSize({ width: 874, height: 402 });
    await setSafeArea(page);
    await keyboard(page, 0);

    // 1. PaymentComposer at rest and after flipping a card with a 200px keyboard up (202px visible).
    await (await composerRow(page, "payment-button")).click();
    const paySheet = page.getByTestId("payment-composer");
    await expect(paySheet).toBeVisible();

    const useBtn = paySheet.getByTestId("payment-use");
    await expect(useBtn).toBeEnabled({ timeout: 15_000 });
    const payAtRest = await boxOf(paySheet);

    const modePayBox = await boxOf(paySheet.getByTestId("payment-mode-pay"));
    const modeAcceptBox = await boxOf(paySheet.getByTestId("payment-mode-accept"));

    await useBtn.click();
    const amount = paySheet.getByTestId("payment-amount");
    await expect(amount).toBeFocused();
    await keyboard(page, 200);
    await page.waitForTimeout(200);

    if (shots) {
      await page.screenshot({ path: join(shots, `${tag}-payment-landscape-${language}.png`), animations: "disabled" });
    }

    // Also capture ComposerIdentities screenshot if requested before asserting RED failures!
    if (shots && tag === "before") {
      await keyboard(page, 0);
      await page.keyboard.press("Escape");
      if (await paySheet.isVisible()) await page.keyboard.press("Escape");
      await (await composerRow(page, "composer-identities-button")).click();
      await expect(page.getByTestId("composer-identities")).toBeVisible();
      await keyboard(page, 200);
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(shots, `${tag}-identities-landscape-${language}.png`), animations: "disabled" });
    }

    expect(payAtRest.top).toBeGreaterThanOrEqual(CUTOUTS.top - 0.5);
    expect(payAtRest.bottom).toBeLessThanOrEqual(402 - CUTOUTS.bottom + 0.5);
    expect(modePayBox.height).toBeGreaterThanOrEqual(43.5);
    expect(modeAcceptBox.height).toBeGreaterThanOrEqual(43.5);

    await expect.poll(async () => {
      const b = await boxOf(paySheet);
      return b.top >= CUTOUTS.top - 0.5 && b.bottom <= 202.5;
    }).toBe(true);

    await expect.poll(async () => {
      const sheetBox = await boxOf(paySheet);
      const amountBox = await boxOf(amount);
      return amountBox.top >= sheetBox.top - 0.5 && amountBox.bottom <= sheetBox.bottom + 0.5;
    }).toBe(true);

    await paySheet.evaluate((el) => { el.scrollTop = 0; });
    const turnBack = paySheet.getByTestId("payment-change-card");
    const turnBackBox = await boxOf(turnBack);
    expect(turnBackBox.height).toBeGreaterThanOrEqual(43.5);
    expect(turnBackBox.top).toBeGreaterThanOrEqual(CUTOUTS.top - 0.5);

    await keyboard(page, 0);
    await page.keyboard.press("Escape");
    if (await paySheet.isVisible()) await page.keyboard.press("Escape");
    await expect(paySheet).toHaveCount(0);

    // 2. ComposerIdentityPicker with 200px keyboard / shortcut bar up.
    await (await composerRow(page, "composer-identities-button")).click();
    const idSheet = page.getByTestId("composer-identities");
    await expect(idSheet).toBeVisible();
    await keyboard(page, 200);
    await page.waitForTimeout(150);

    if (shots && tag !== "before") {
      await page.screenshot({ path: join(shots, `${tag}-identities-landscape-${language}.png`), animations: "disabled" });
    }

    await expect.poll(async () => {
      const b = await boxOf(idSheet);
      return b.top >= CUTOUTS.top - 0.5 && b.bottom <= 202.5;
    }).toBe(true);

    const prevArrow = await boxOf(idSheet.getByTestId("composer-identity-deck-prev"));
    const nextArrow = await boxOf(idSheet.getByTestId("composer-identity-deck-next"));
    expect(prevArrow.width).toBeGreaterThanOrEqual(43.5);
    expect(prevArrow.height).toBeGreaterThanOrEqual(43.5);
    expect(nextArrow.width).toBeGreaterThanOrEqual(43.5);
    expect(nextArrow.height).toBeGreaterThanOrEqual(43.5);
  });
}
