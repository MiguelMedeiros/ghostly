import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, openProfilePage, test, type Peer } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";

// covers: groups.mentions, app.mobile-layout, app.responsive

const CUTOUTS = { top: 24, bottom: 21, left: 47, right: 62 };

async function setSafeArea(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: CUTOUTS });
}

async function setName(peer: Peer, name: string): Promise<void> {
  await openProfilePage(peer.page);
  await peer.page.getByTestId("account-nickname").fill(name);
  await expect(peer.page.getByTestId("account-nickname")).toHaveValue(name);
  await peer.page.goBack();
}

async function boxOf(locator: Locator) {
  const box = (await locator.boundingBox())!;
  return { top: box.y, bottom: box.y + box.height, left: box.x, right: box.x + box.width, width: box.width, height: box.height };
}

test("landscape phone with keyboard open: group @ mention picker stays clear of the top cutout, keeps 44 px rows, and scrolls the active member into view in English and Arabic", { tag: ["@feature:groups.mentions", "@feature:app.mobile-layout", "@feature:app.responsive"] }, async ({ peer }) => {
  test.setTimeout(5 * 60_000);
  const shots = process.env.PR_SCREENSHOT_DIR;
  const tag = process.env.PR_SCREENSHOT_TAG ?? "shot";

  const [alice, bob, carol, dave] = await Promise.all([
    peer("mention-alice", { mobile: true, viewport: { width: 874, height: 402 } }),
    peer("mention-bob"),
    peer("mention-carol"),
    peer("mention-dave"),
  ]);
  await Promise.all([setName(bob, "Bob"), setName(carol, "Carol"), setName(dave, "Dave")]);

  await alice.page.getByTestId("sidebar-new-more").click();
  await alice.page.getByTestId("new-group").click();
  await alice.page.getByTestId("new-group-name").fill("Supper club");
  await alice.page.getByTestId("new-group-kind-mesh").click();
  await alice.page.getByTestId("new-group-create").click();
  const share = alice.page.getByTestId("group-share-dialog");
  const url = await share.getByTestId("group-link-url").inputValue();
  await share.getByTestId("group-share-done").click();

  await Promise.all([bob, carol, dave].map(async (m) => {
    await m.page.goto(url);
    await expect(m.page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 120_000 });
  }));
  await expect(alice.page.getByTestId("group-members")).toContainText("4", { timeout: 60_000 });

  const page = alice.page;
  const groupUrl = page.url();

  for (const language of ["en", "ar"] as const) {
    if (language !== "en") {
      await page.evaluate((code) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: code }));
      }, language);
      await page.reload();
    }
    await iosKeyboard(page);
    await page.setViewportSize({ width: 874, height: 402 });
    await setSafeArea(page);
    await page.goto(groupUrl);
    if (language === "ar") await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

    const field = page.locator("[data-composer] textarea");
    await field.click();
    await keyboard(page, 190);
    await field.fill("@");

    const picker = page.getByTestId("mention-picker");
    await expect(picker).toBeVisible();
    await expect(picker.getByTestId("mention-option")).toHaveCount(4);
    await page.waitForTimeout(150);

    if (shots) {
      await page.screenshot({ path: join(shots, `${tag}-mention-picker-874-${language}.png`), animations: "disabled" });
    }

    const firstRow = await boxOf(picker.getByTestId("mention-option").first());
    expect.soft(firstRow.height, `${language} 874x402 row height`).toBeGreaterThanOrEqual(43.5);

    const pickerBox = await boxOf(picker);
    expect.soft(pickerBox.top, `${language} 874x402 top clear of cutout`).toBeGreaterThanOrEqual(CUTOUTS.top - 0.5);
    expect.soft(pickerBox.bottom, `${language} 874x402 bottom above keyboard`).toBeLessThanOrEqual(402 - 190 + 0.5);
    expect.soft(firstRow.top, `${language} first option visible inside picker`).toBeGreaterThanOrEqual(pickerBox.top - 0.5);

    // ArrowUp wraps to @everyone at the bottom and scrolls it into view inside the capped picker.
    await page.keyboard.press("ArrowUp");
    const lastOption = picker.getByTestId("mention-option").nth(3);
    await expect(lastOption).toHaveAttribute("aria-selected", "true");
    await page.waitForTimeout(50);
    {
      const p = await boxOf(picker);
      const o = await boxOf(lastOption);
      expect.soft(o.top >= p.top - 0.5 && o.bottom <= p.bottom + 0.5, `${language} @everyone scrolled into view (${o.top.toFixed(1)}..${o.bottom.toFixed(1)} in ${p.top.toFixed(1)}..${p.bottom.toFixed(1)})`).toBe(true);
    }

    // ArrowDown wraps back to the first member and scrolls it back into view.
    await page.keyboard.press("ArrowDown");
    const firstOption = picker.getByTestId("mention-option").first();
    await expect(firstOption).toHaveAttribute("aria-selected", "true");
    await page.waitForTimeout(50);
    {
      const p = await boxOf(picker);
      const o = await boxOf(firstOption);
      expect.soft(o.top >= p.top - 0.5 && o.bottom <= p.bottom + 0.5, `${language} first member scrolled back into view (${o.top.toFixed(1)}..${o.bottom.toFixed(1)} in ${p.top.toFixed(1)}..${p.bottom.toFixed(1)})`).toBe(true);
    }

    await keyboard(page, 0);
    await field.fill("");
  }
});
