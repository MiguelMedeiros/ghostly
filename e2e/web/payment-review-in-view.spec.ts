import type { Locator } from "@playwright/test";
import { chat, expect, getTestCoins, test, useTestnet, type Peer } from "../support/fixtures";
import { composerRow } from "../support/composer";
import { paymentCard } from "../support/payments";
import { pair } from "../support/paired";

// covers: payments.chat.review, app.mobile-layout

/**
 * A contact's request is the chat's last message, and Review payment is at the bottom of its bubble. The review comes in
 * above that button: the chat, at its bottom, kept the bubble's end in view and the review's title and amount went up
 * out of sight, its title holding the keys off screen. It shows from its top now. Needs the local mint (e2e/README.md).
 */
const local = () => process.env.E2E_MINT_URL?.startsWith("http://127.0.0.1:") ?? false;

test.beforeEach(() => {
  test.skip(!local(), "Requires an explicitly local fake mint (E2E_MINT_URL=http://127.0.0.1:…)");
});

/** The box of `el` against the chat's view (under its header), and whether it holds the keys. */
const placeOf = (el: Locator) => el.evaluate((node) => {
  const box = node.getBoundingClientRect(), view = document.querySelector(".chat-wallpaper")!.getBoundingClientRect();
  return { top: box.top - view.top, bottom: view.bottom - box.bottom, focused: node === document.activeElement };
});

async function requested(ana: Peer, bob: Peer, memo: string) {
  await (await composerRow(bob.page, "payment-button")).click();
  await paymentCard(bob.page, "cashu-testnet").click();
  await bob.page.getByTestId("payment-amount").fill("1234");
  await bob.page.getByTestId("payment-composer").getByPlaceholder("What for? (optional)").fill(memo);
  await bob.page.getByTestId("payment-request").click();
  const bubble = chat(ana).getByTestId("payment-bubble").filter({ hasText: memo });
  await expect(bubble.getByTestId("payment-pay")).toBeEnabled({ timeout: 30_000 });
  return bubble;
}

test("on a phone, a request's review opened with Review payment shows from its top, its title in view with the keys", { tag: ["@feature:payments.chat.review", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const [ana, bob] = await Promise.all([peer("review-view-ana", { mobile: true, viewport: { width: 375, height: 780 } }), peer("review-view-bob")]);
  for (const p of [ana, bob]) {
    // A phone has no Wallets chip in the bar: its wallets are a tab of their own.
    await p.page.goto("/#/wallet");
    await useTestnet(p);
  }
  await getTestCoins(ana);
  for (const p of [ana, bob]) await p.page.goto("/#/");
  await pair(ana, bob);
  for (let i = 0; i < 6; i++) {
    await bob.page.getByPlaceholder("Message…").fill(`a line to give the chat some height, number ${i}`);
    await bob.page.getByPlaceholder("Message…").press("Enter");
  }
  await expect(chat(ana).getByText("number 5")).toBeVisible();

  // Tapped, and then pressed from the keyboard: a press on the list counts as a hand on it, a key does not.
  for (const [memo, press] of [["Dinner, split three ways", "tap"], ["Cinema tickets for the two of us", "key"]] as const) {
    const bubble = await requested(ana, bob, memo);
    const pay = bubble.getByTestId("payment-pay");
    if (press === "tap") await pay.tap();
    else {
      await pay.focus();
      await ana.page.keyboard.press("Enter");
    }
    const review = bubble.getByTestId("payment-review");
    await expect(review).toBeVisible();
    // Laid out, and the chat settled (a scroll event, a resize): the title is under the header and the day's date.
    await expect.poll(() => placeOf(review.getByRole("heading", { name: /Review payment/ })), { message: press }).toMatchObject({ focused: true });
    await expect.poll(async () => (await placeOf(review)).top, { message: press }).toBeGreaterThanOrEqual(0);
    await ana.page.waitForTimeout(500);
    const title = await placeOf(review.getByRole("heading", { name: /Review payment/ }));
    expect(title.top, `${press}: the review's title is in the chat's view`).toBeGreaterThanOrEqual(0);
    expect(title.focused).toBe(true);
    expect((await placeOf(review.getByRole("button", { name: "Approve payment" }))).bottom, `${press}: Approve is in view too`).toBeGreaterThanOrEqual(0);
    // Cancelled, it says so until Close puts it away.
    await review.getByRole("button", { name: "Cancel" }).click();
    await review.getByRole("button", { name: "Close" }).click();
    await expect(review).toHaveCount(0);
  }
});
