import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { composerRow } from "../support/composer";
import { expect, test } from "../support/fixtures";
import { pair } from "../support/paired";
import { testSshKey, type TestSshKey } from "../support/ssh";
import { smallTargets } from "../support/touchTargets";

/**
 * The turned card at rest. Its back's buttons are enabled once deck/Flip.tsx's timer for the turn has run, which a
 * loaded host can reach while the turn is still playing (the card edge-on clips a back button to a few px wide).
 */
async function turnedAtRest(sheet: Locator): Promise<void> {
  await sheet.locator(".deck-flip").evaluate(async (el) => {
    for (let i = 0; i < 20; i++) {
      const running = el.getAnimations({ subtree: true }).filter((a) => a.playState === "running");
      if (!running.length) return;
      await Promise.allSettled(running.map((a) => a.finished));
    }
  });
}

let keys: TestSshKey[] = [];
test.afterEach(() => {
  for (const k of keys) k.dispose();
  keys = [];
});

test(
  "on a phone, the composer's Identity sheet keeps 44 px touch targets across its card deck, Add card, Manage button, and turned card backs",
  { tag: ["@feature:app.mobile-layout", "@feature:proofs.composer"] },
  async ({ peer }) => {
    const mine = testSshKey();
    keys.push(mine);

    const [ana, bob] = await Promise.all([
      peer("comp-id-phone-ana", { mobile: true, viewport: { width: 375, height: 667 }, offlineMainnet: true }),
      peer("comp-id-phone-bob", { offlineMainnet: true }),
    ]);
    await pair(ana, bob);
    const page = ana.page;
    const chatHash = await page.evaluate(() => location.hash);

    // Add an SSH proof so Manage identities appears alongside the primary action on the composer's Identity sheet.
    await page.evaluate(() => { location.hash = "#/identities"; });
    await page.getByTestId("identities-new").click();
    const add = page.getByTestId("add-identity");
    await add.getByTestId("add-identity-ssh").click();
    await add.getByTestId("add-identity-subject").fill(mine.publicKey);
    await add.getByTestId("add-identity-start").click();
    const statement = (await add.getByTestId("add-identity-copy-1").textContent())!;
    await add.getByTestId("add-identity-paste").fill(mine.sign(statement));
    await add.getByTestId("add-identity-finish").click();
    await expect(add).toHaveCount(0);

    await page.evaluate(h => { location.hash = h; }, chatHash);
    await (await composerRow(page, "composer-identities-button")).click();
    const sheet = page.getByTestId("composer-identities");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("composer-identities-manage")).toBeVisible();

    const shotsDir = process.env.E2E_SHOTS_DIR;
    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      await page.evaluate(() =>
        Promise.all(
          document.getAnimations()
            .filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
            .map(a => a.finished.catch(() => {})),
        ),
      );
      await page.screenshot({ path: join(shotsDir, "composer-identities-phone-en.png") });
    }

    expect(await smallTargets(page, 44, "[data-testid=composer-identities] button"), "deck front buttons").toEqual([]);

    // Move to the trailing Add card and check Add another identity + Manage identities.
    const activeRadio = sheet.locator('[role=radio][tabindex="0"]');
    await activeRadio.focus();
    await page.keyboard.press("End");
    await expect(sheet.getByTestId("composer-identities-add")).toBeVisible();
    expect(await smallTargets(page, 44, "[data-testid=composer-identities] button"), "Add card buttons").toEqual([]);

    // Select and turn the SSH proof card over, wait for the turn to settle, and check back buttons.
    await page.keyboard.press("ArrowLeft");
    await sheet.getByTestId("composer-identity-use").click();
    await expect(sheet.getByTestId("composer-identity-back")).toBeVisible();
    await expect(sheet.getByTestId("composer-identity-share")).toBeEnabled();
    await turnedAtRest(sheet);
    expect(await smallTargets(page, 44, "[data-testid=composer-identity-back] button"), "SSH back buttons").toEqual([]);

    // Return to deck and turn the Ghostly card over to check Copy key + Cards button.
    await sheet.getByTestId("composer-identity-change-card").click();
    await expect(sheet).toHaveAttribute("data-side", "cards");
    await sheet.locator('[role=radio][tabindex="0"]').focus();
    await page.keyboard.press("Home");
    await sheet.getByTestId("composer-identity-use").click();
    await expect(sheet.getByTestId("composer-identity-back")).toBeVisible();
    await expect(sheet.getByTestId("composer-identity-copy-key")).toBeEnabled();
    await turnedAtRest(sheet);
    expect(await smallTargets(page, 44, "[data-testid=composer-identity-back] button"), "Ghostly back buttons").toEqual([]);
  },
);
