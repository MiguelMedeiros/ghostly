import type { Page } from "@playwright/test";
import { createWallet, expect, getTestCoins, test } from "../support/fixtures";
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
  "on a phone upright and on its side, WalletTotals and BackupProgress sheets stay clear of safe areas and keep bottom padding",
  { tag: ["@feature:app.mobile-layout", "@feature:wallet.balance.total", "@feature:backup.progress"] },
  async ({ peer }) => {
    const person = await peer("wallet-backup-phone", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true });
    const { page } = person;

    await page.goto("/#/wallet");
    await createWallet(person, "cashu", "testnet");
    await getTestCoins(person);
    await page.goto("/#/wallet");
    await expect(page.getByTestId("wallet-total-bitcoin")).toBeVisible();

    for (const language of ["en", "ar"] as const) {
      await page.evaluate((lang) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
      }, language);
      await page.goto("/#/wallet");
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
      await expect(page.getByTestId("wallet-total-bitcoin")).toBeVisible();

      for (const vp of [
        { width: 320, height: 568, insets: UPRIGHT_INSETS },
        { width: 667, height: 375, insets: LANDSCAPE_INSETS },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await setSafeArea(page, vp.insets);
        await page.getByTestId("wallet-total-bitcoin").click();
        const breakdown = page.getByTestId("wallet-total-breakdown");
        await expect(breakdown).toBeVisible();
        await expect(breakdown).toHaveAttribute("data-side", "bottom");

        const sheetBox = (await breakdown.boundingBox())!;
        expect(sheetBox.y, `wallet sheet top ${language} ${vp.width}`).toBeGreaterThanOrEqual(vp.insets.top - 0.5);
        expect(await smallTargets(page, 44, "[data-testid=wallet-total-breakdown] button"), `wallet targets ${language} ${vp.width}`).toEqual([]);

        for (const id of ["wallet-total-close", "wallet-total-sum", "wallet-total-rows"]) {
          const box = (await breakdown.getByTestId(id).boundingBox())!;
          expect(box.x, `wallet ${id} left ${language} ${vp.width}`).toBeGreaterThanOrEqual(vp.insets.left - 0.5);
          expect(box.x + box.width, `wallet ${id} right ${language} ${vp.width}`).toBeLessThanOrEqual(vp.width - vp.insets.right + 0.5);
        }
        await page.keyboard.press("Escape");
        await expect(breakdown).toHaveCount(0);
      }
    }

    // Configure S3 through the UI and hold the backup GET route so BackupProgress stays open with Cancel visible.
    let releaseGet: (() => void) | undefined;
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, PUT, DELETE, OPTIONS",
      "access-control-allow-headers": "*",
    };
    await page.context().route("https://s3-hold.ghostly.test/**", async (route) => {
      const req = route.request();
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      const parsed = new URL(req.url());
      if (req.method() === "PUT" || req.method() === "DELETE") {
        return route.fulfill({ status: 200, headers: cors, body: "" });
      }
      if (parsed.searchParams.get("list-type") === "2") {
        const prefix = parsed.searchParams.get("prefix") ?? "";
        const key = prefix.includes("probe-") ? `${prefix}ok.txt` : `${prefix}2026-12-02T10-00-00Z.ghostly-backup`;
        return route.fulfill({
          status: 200,
          headers: { ...cors, "content-type": "application/xml" },
          body: `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Contents><Key>${key}</Key><LastModified>2026-12-02T10:00:00.000Z</LastModified><Size>4096</Size></Contents></ListBucketResult>`,
        });
      }
      if (parsed.pathname.includes("probe-")) {
        return route.fulfill({ status: 200, headers: cors, body: "ghostly storage probe" });
      }
      await new Promise<void>((resolve) => { releaseGet = resolve; });
      await route.abort("failed");
    });

    await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "en" }));
    });
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/#/profile");
    await page.reload();
    await expect(page.getByTestId("profile-page")).toBeVisible();

    const backups = page.getByTestId("profile-backups");
    await backups.getByTestId("s3-setup").click();
    await backups.getByTestId("s3-endpoint").fill("https://s3-hold.ghostly.test");
    await backups.getByTestId("s3-bucket").fill("ghostly");
    await backups.getByTestId("s3-accessKeyId").fill("key");
    await backups.getByTestId("s3-secretAccessKey").fill("secret");
    await backups.getByTestId("s3-region").fill("auto");
    await backups.getByTestId("s3-save").click();
    await expect(backups.getByTestId("s3-endpoint")).toHaveCount(0);

    const openHeldRestore = async () => {
      await backups.getByTestId("restore-open").click();
      await backups.getByRole("radio", { name: "S3" }).click();
      await backups.getByTestId("restore-list").click();
      await expect(backups.getByTestId("restore-pick")).toBeVisible();
      await backups.getByTestId("restore-passphrase").fill("correct horse battery staple");
      await backups.getByTestId("restore-go").click();
    };

    await openHeldRestore();
    const progress = page.getByTestId("backup-progress");
    await expect(progress).toBeVisible();
    const cancel = progress.getByTestId("backup-progress-cancel");
    await expect(cancel).toBeVisible();

    // Zero bottom inset (browser tab / Android without gesture bar): sheet still keeps >= 16 px bottom padding.
    await setSafeArea(page, { top: 0, bottom: 0, left: 0, right: 0 });
    expect(await progress.evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom))).toBeGreaterThanOrEqual(16);

    // Upright with 34 px home bar: Cancel stands at least 16 px above the 34 px home indicator.
    await setSafeArea(page, UPRIGHT_INSETS);
    const uprightCancel = (await cancel.boundingBox())!;
    expect(uprightCancel.y + uprightCancel.height).toBeLessThanOrEqual(667 - UPRIGHT_INSETS.bottom - 15.5);

    // Narrow landscape (667x375): sheet title and Cancel stay clear of side notches and home bar.
    await page.setViewportSize({ width: 667, height: 375 });
    await setSafeArea(page, LANDSCAPE_INSETS);
    const sheetBox = (await progress.boundingBox())!;
    expect(sheetBox.y).toBeGreaterThanOrEqual(LANDSCAPE_INSETS.top - 0.5);
    expect(sheetBox.y + sheetBox.height).toBeLessThanOrEqual(375.5);
    for (const loc of [progress.locator("h2"), cancel]) {
      const box = (await loc.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(LANDSCAPE_INSETS.left - 0.5);
      expect(box.x + box.width).toBeLessThanOrEqual(667 - LANDSCAPE_INSETS.right + 0.5);
      expect(box.y + box.height).toBeLessThanOrEqual(375 - LANDSCAPE_INSETS.bottom + 0.5);
    }

    // Wide landscape (844x390, two-pane >= 768 px): centered dialog stays inside safe-area bounds too.
    await page.setViewportSize({ width: 844, height: 390 });
    await setSafeArea(page, LANDSCAPE_INSETS);
    await expect(progress).toHaveAttribute("data-side", "center");
    const wideBox = (await progress.boundingBox())!;
    expect(wideBox.x).toBeGreaterThanOrEqual(LANDSCAPE_INSETS.left - 0.5);
    expect(wideBox.x + wideBox.width).toBeLessThanOrEqual(844 - LANDSCAPE_INSETS.right + 0.5);
    expect(wideBox.y).toBeGreaterThanOrEqual(LANDSCAPE_INSETS.top - 0.5);
    expect(wideBox.y + wideBox.height).toBeLessThanOrEqual(390 - LANDSCAPE_INSETS.bottom + 0.5);
    releaseGet?.();
    await expect(progress).toHaveCount(0);
  },
);
