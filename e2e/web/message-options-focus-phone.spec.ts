import { expect, link, say, test } from "../support/fixtures";

/**
 * A message's ⋮ with the keyboard's focus is drawn whole on a narrow window too. Under 768 px it stays faint (40%) for
 * touch, and its focus ring was faded with it: about 2.6:1 against the chat in Classic light, where WCAG 1.4.11 wants 3:1.
 * A wide window already showed it whole on focus.
 */
test("a message's ⋮ shows its keyboard focus ring whole on a narrow window", { tag: ["@feature:app.accessibility", "@feature:app.menus"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("options-focus-alice", { viewport: { width: 375, height: 667 } }), peer("options-focus-bob")]);
  await link(alice, bob);
  await say(alice, "focus on my options");
  const page = alice.page;
  // The message's own ⋮: system rows ("… joined the chat") that land later have one too.
  const options = page.locator("[data-message-row]").filter({ hasText: "focus on my options" }).getByTestId("message-options");
  await expect(options).toBeVisible();
  // Keyboard focus, so :focus-visible: Tab on to it.
  for (let i = 0; i < 60 && !(await options.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(options).toBeFocused();
  const shown = () => options.evaluate((el) => (el.matches(":focus-visible") ? Number(getComputedStyle(el).opacity) : -1));
  await expect.poll(shown).toBe(1);
  // Off it, it is faint again.
  await page.keyboard.press("Shift+Tab");
  await expect.poll(() => options.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThan(1);
});
