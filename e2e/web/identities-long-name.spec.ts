import type { Locator } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/**
 * A name in chats takes 64 characters, and one with no space in it (a long surname, a handle) breaks inside the
 * Identities page's Ghostly row on a phone, as a name with spaces wraps at them. Without a place to break, it ran
 * past the row's card to the screen's edge, cut there with no ellipsis.
 */
const LONG = "Wolfeschlegelsteinhausenbergerdorffwelchevoralternwarengewissenh";

/** How far `target` runs past `box`'s right edge, in px (0 inside it). */
const past = (target: Locator, box: Locator) => Promise.all([target.boundingBox(), box.boundingBox()]).then(([t, b]) => Math.max(0, Math.round((t!.x + t!.width) - (b!.x + b!.width))));

test("on a phone, a 64-character name with no space breaks inside the Identities page's Ghostly row", { tag: ["@feature:settings.nickname", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const { page } = await peer("identities-long-name", { mobile: true, viewport: { width: 375, height: 740 } });
  await page.goto("/#/profile");
  await page.getByTestId("account-nickname").fill(LONG);
  await expect(page.getByTestId("account-nickname")).toHaveValue(LONG);
  await page.goto("/#/identities");
  const name = page.getByTestId("identity-ghostly-name");
  await expect(name).toHaveText(LONG);
  const panel = page.getByTestId("identity-ghostly-panel");
  expect(await past(name, panel), "px past the row's card").toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "the page fits the screen").toBe(true);
});
