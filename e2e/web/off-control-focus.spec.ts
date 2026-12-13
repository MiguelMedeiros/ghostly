import { expect, link, test } from "../support/fixtures";

/**
 * A control that is off but keeps the keyboard focus (`aria-disabled`) shows its focus mark whole. The chat header's
 * call buttons, off while calls cannot start (here a blocked contact's), were faded to 30% and their focus ring with
 * them: about 2:1 against the header in every colour theme light, 2.5:1 dark, where WCAG 1.4.11 wants 3:1.
 */
test("an off call button shows its keyboard focus ring whole", { tag: ["@feature:app.accessibility", "@feature:chat.paired.block"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("off-focus-alice"), peer("off-focus-bob")]);
  await link(alice, bob);
  const page = bob.page;
  await page.getByTestId("chat-options").click();
  await page.getByTestId("chat-block").click();
  await page.getByRole("dialog", { name: /^Block .*\?$/ }).getByRole("button", { name: "Block", exact: true }).click();
  const call = page.getByTestId("call-audio").filter({ visible: true });
  await expect(call).toHaveAttribute("aria-disabled", "true");
  // Keyboard focus, so :focus-visible: Tab on to it.
  for (let i = 0; i < 60 && !(await call.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(call).toBeFocused();
  // What the ring is drawn at: the button's opacity times every box around it.
  const shown = () => call.evaluate((el) => {
    let opacity = 1;
    for (let at: Element | null = el; at; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
    return el.matches(":focus-visible") ? opacity : -1;
  });
  await expect.poll(shown).toBe(1);
  // Off it, it is faded again.
  await page.keyboard.press("Shift+Tab");
  await expect.poll(() => call.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThan(1);
});
