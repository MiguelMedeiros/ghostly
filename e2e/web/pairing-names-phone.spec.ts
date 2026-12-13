// covers: chat.paired.pairing-progress
import { expect, test } from "../support/fixtures";

/**
 * A new chat's pairing scene on a 320 px phone. The names under the two ghosts were one line each, cut with "…": the
 * contact's "Contact · 8uruaw" lost the letters that tell two new chats apart ("Contact · 8u…"), and in Arabic all of
 * them ("جهة اتصال · …"), up to 375 px. Now a name takes a second line under its ghost and shows whole.
 */
const PHONE = { width: 320, height: 640 };

for (const language of ["en", "es", "ar"]) {
  test(`on a 320px phone, the pairing scene shows a new contact's name whole under its ghost, in ${language}`, { tag: ["@feature:chat.paired.pairing-progress", "@feature:app.mobile-layout"] }, async ({ peer }) => {
    const alice = await peer(`pairing-names-${language}`, { mobile: true, viewport: PHONE });
    const page = alice.page;
    await page.evaluate((chosen) => localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}"), language: chosen })), language);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await page.getByTestId("sidebar-new-chat").click();
    const names = page.getByTestId("pairing-scene").locator(".ps-names span");
    await expect(names).toHaveCount(2);

    for (const name of await names.all()) {
      const seen = await name.evaluate((element) => ({
        text: element.textContent ?? "",
        width: [element.scrollWidth, element.clientWidth], height: [element.scrollHeight, element.clientHeight],
        lines: Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)),
      }));
      expect.soft(seen.width[0], `"${seen.text}": its width ${seen.width}`).toBeLessThanOrEqual(seen.width[1]);
      expect.soft(seen.height[0], `"${seen.text}": its height ${seen.height}`).toBeLessThanOrEqual(seen.height[1]);
      expect.soft(seen.lines, `"${seen.text}": its lines`).toBeLessThanOrEqual(2);
    }
  });
}
