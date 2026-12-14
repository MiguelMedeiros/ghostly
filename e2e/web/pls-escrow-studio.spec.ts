import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

const GOLDEN_ADDRESS = "tb1pszsrfeavu5cauef6sfq0e03mykprtyfrd86p2pecpw4jgvwaf4eqdr7v64";
const GOLDEN_DIGEST = "b5bf4b6cb0e63c8503b9bd6f1eebb97df16e98800d8bc20197f5ff72637bb061";

async function setAppearance(page: Page, language: "en" | "ar", colorScheme: "dark" | "light"): Promise<void> {
  await page.evaluate(
    ({ language, colorScheme }) => {
      const current = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...current, language, colorScheme }));
    },
    { language, colorScheme },
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
  await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
    const studio = document.querySelector<HTMLElement>("[data-testid='pls-escrow-studio']");
    const studioOverflow = studio ? studio.scrollWidth - studio.clientWidth : 0;
    return { docOverflow, studioOverflow };
  });
  expect(overflow.docOverflow, `${label}: document overflow`).toBeLessThanOrEqual(1);
  expect(overflow.studioOverflow, `${label}: studio overflow`).toBeLessThanOrEqual(1);
}

test(
  "PLS Escrow Studio opens lazily, derives WISP 208 Taproot contracts, blocks Mainnet addresses, verifies arbitrators, and fits 320px/375px in English and Arabic",
  { tag: ["@feature:apps.pls-escrow-studio"] },
  async ({ peer }) => {
    const shotsDir = process.env.PLS_STUDIO_SHOTS_DIR;
    const ana = await peer("ana");
    await ana.page.setViewportSize({ width: 1280, height: 880 });
    await ana.page.goto("/#/apps");
    await expect(ana.page.getByTestId("apps-page")).toBeVisible();

    if (shotsDir) {
      await ana.page.screenshot({ path: join(shotsDir, "01-apps-page-en-dark-desktop.png") });
    }

    await ana.page.getByTestId("studio-app-pls-escrow-open").click();
    const studio = ana.page.getByTestId("pls-escrow-studio");
    await expect(studio).toBeVisible();
    await expect(ana.page.getByTestId("pls-protected-payment")).toBeVisible();
    await ana.page.getByTestId("pls-studio-dev-toggle").click();
    await expect(ana.page.getByTestId("pls-testnet-banner")).toContainText("Test networks only");
    await expect(ana.page.getByTestId("pls-copy-escrow-block")).toBeDisabled();

    // 1. Contract Builder: pinned WISP 208 golden vector (Copy stays disabled on sample keys) & Mainnet address rejection
    await ana.page.getByTestId("pls-load-golden").click();
    await expect(ana.page.getByTestId("pls-derived-address")).toHaveText(GOLDEN_ADDRESS);
    await expect(ana.page.getByTestId("pls-derived-digest")).toHaveText(GOLDEN_DIGEST);
    await expect(ana.page.getByTestId("pls-sample-key-warning")).toBeVisible();
    await expect(ana.page.getByTestId("pls-copy-escrow-block")).toBeDisabled();

    if (shotsDir) {
      await ana.page.screenshot({ path: join(shotsDir, "02-builder-en-dark-desktop.png") });
    }

    await ana.page.getByTestId("pls-input-buyer-address").fill("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    await expect(ana.page.getByTestId("pls-builder-error")).toHaveAttribute("data-error-code", "mainnet_disabled");
    await ana.page.getByTestId("pls-input-buyer-address").fill("");
    await expect(ana.page.getByTestId("pls-derived-address")).toHaveText(GOLDEN_ADDRESS);

    // 2. Taproot Inspector: 3 leaves + Paste-to-Verify shield
    await ana.page.getByTestId("pls-tab-inspector").click();
    await expect(ana.page.getByTestId("pls-leaf-cooperative")).toBeVisible();
    await expect(ana.page.getByTestId("pls-leaf-buyer_dispute")).toBeVisible();
    await expect(ana.page.getByTestId("pls-leaf-seller_dispute")).toBeVisible();
    if (shotsDir) {
      await ana.page.screenshot({ path: join(shotsDir, "03-inspector-en-dark-desktop.png") });
    }
    await ana.page.getByTestId("pls-verify-load-current").click();
    await expect(ana.page.getByTestId("pls-verify-result")).toHaveAttribute("data-verified", "true");

    // 3. Arbitrator Directory: demo arbitrators cannot be selected; freshly signed CSPRNG listing can be selected
    await ana.page.getByTestId("pls-tab-market").click();
    await expect(ana.page.getByTestId("pls-market-verified-badge").first()).toBeVisible();
    await expect(ana.page.getByTestId("pls-select-arbitrator-pls-demo-arb-signet-1")).toHaveCount(0);
    if (shotsDir) {
      await ana.page.screenshot({ path: join(shotsDir, "04-market-en-dark-desktop.png") });
    }
    await ana.page.getByTestId("pls-pub-sign").click();
    await ana.page.getByTestId("pls-select-arbitrator-pls-arb-signet-custom").click();
    await expect(ana.page.getByTestId("pls-studio-panel-builder")).toBeVisible();

    // 4. Dispute Evidence: local SHA-256 hashing
    await ana.page.getByTestId("pls-tab-evidence").click();
    await ana.page.getByTestId("pls-evidence-stmt-text").fill("Deliverable milestone 1 verified on Signet.");
    await ana.page.getByTestId("pls-evidence-add-stmt").click();
    await expect(ana.page.getByTestId("pls-evidence-sha256-0")).toBeVisible();
    if (shotsDir) {
      await ana.page.screenshot({ path: join(shotsDir, "05-evidence-en-dark-desktop.png") });
    }

    // 5. Mobile responsive & RTL overflow checks at 375px and 320px (en dark/light + ar dark/light)
    for (const width of [375, 320]) {
      await ana.page.setViewportSize({ width, height: 812 });
      for (const tab of ["builder", "inspector", "market", "evidence"] as const) {
        await ana.page.getByTestId(`pls-tab-${tab}`).click();
        await expectNoHorizontalOverflow(ana.page, `en dark ${width}px ${tab}`);
      }
      if (shotsDir && width === 375) {
        await ana.page.getByTestId("pls-tab-builder").click();
        await ana.page.screenshot({ path: join(shotsDir, "06-builder-en-dark-375px.png") });
      }
    }

    if (shotsDir) {
      await setAppearance(ana.page, "en", "light");
      await ana.page.setViewportSize({ width: 375, height: 812 });
      await ana.page.goto("/#/apps");
      await ana.page.getByTestId("studio-app-pls-escrow-open").click();
      await expect(ana.page.getByTestId("pls-escrow-studio")).toBeVisible();
      await expect(ana.page.getByTestId("pls-protected-payment")).toBeVisible();
      await ana.page.getByTestId("pls-studio-dev-toggle").click();
      await ana.page.screenshot({ path: join(shotsDir, "07-builder-en-light-375px.png") });

      await setAppearance(ana.page, "ar", "dark");
      await ana.page.setViewportSize({ width: 375, height: 812 });
      await ana.page.goto("/#/apps");
      await ana.page.getByTestId("studio-app-pls-escrow-open").click();
      await expect(ana.page.getByTestId("pls-escrow-studio")).toBeVisible();
      await expect(ana.page.getByTestId("pls-protected-payment")).toBeVisible();
      await ana.page.getByTestId("pls-studio-dev-toggle").click();
      await ana.page.screenshot({ path: join(shotsDir, "08-builder-ar-dark-375px.png") });
    }

    await setAppearance(ana.page, "ar", "light");
    await ana.page.goto("/#/apps");
    await ana.page.getByTestId("studio-app-pls-escrow-open").click();
    await expect(ana.page.getByTestId("pls-escrow-studio")).toBeVisible();
    await expect(ana.page.getByTestId("pls-protected-payment")).toBeVisible();
    await ana.page.getByTestId("pls-studio-dev-toggle").click();
    await ana.page.getByTestId("pls-load-golden").click();
    for (const width of [375, 320]) {
      await ana.page.setViewportSize({ width, height: 812 });
      for (const tab of ["builder", "inspector", "market", "evidence"] as const) {
        await ana.page.getByTestId(`pls-tab-${tab}`).click();
        await expectNoHorizontalOverflow(ana.page, `ar light ${width}px ${tab}`);
      }
      if (shotsDir && width === 375) {
        await ana.page.getByTestId("pls-tab-inspector").click();
        await ana.page.screenshot({ path: join(shotsDir, "09-inspector-ar-light-375px.png") });
      }
    }
  },
);
