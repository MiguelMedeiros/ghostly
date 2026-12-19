import type { Locator, Page } from "@playwright/test";
import { chat, connect, expect, link, say, test, walletCard } from "../support/fixtures";
import { mockEthereum } from "../support/ethereum";
import { mockMainnetMints } from "../support/mint";
import { defaultMainnetArks } from "../support/ark-mainnet";
import { strangerInvoice } from "../support/bolt11";

/**
 * What people write reads in its own direction, whatever the app's language: an English message in the Arabic app
 * reads left to right (its full stop at its end, not before its first word), an Arabic one in the English app right
 * to left, in the bubble and in the chat list's last line. The time stays beside the last line of text.
 */
const PHONE = { width: 390, height: 844 };

async function useLanguage(page: Page, language: string): Promise<void> {
  await page.evaluate((language) => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
  }, language);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
}

const direction = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).direction);
/** Space between a message's text and its time, whichever side the time is on. */
const timeGap = (body: Locator) => body.evaluate((element) => {
  const range = document.createRange();
  range.selectNodeContents(element.querySelector('[data-testid="message-text"]')!);
  const text = range.getBoundingClientRect(), time = element.querySelector(".msg-meta")!.getBoundingClientRect();
  return Math.round(text.left >= time.right ? text.left - time.right : time.left - text.right);
});

test("on a phone: an English message reads left to right in the Arabic app, an Arabic one right to left in the English app", { tag: ["@feature:app.i18n", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("alice", { mobile: true, viewport: PHONE }), peer("bob", { mobile: true, viewport: PHONE })]);
  await link(alice, bob);
  await connect(alice, bob);
  await useLanguage(alice.page, "ar");

  // The message field reads a draft in its own direction too, as its bubble will; empty, it keeps the app's.
  const field = alice.page.locator(".composer-row textarea");
  expect(await direction(field)).toBe("rtl");
  await field.fill("👍 2");
  expect(await direction(field)).toBe("rtl");
  await field.fill("draft kept?");
  expect(await direction(field)).toBe("ltr");
  const bobField = bob.page.locator(".composer-row textarea");
  expect(await direction(bobField)).toBe("ltr");
  await bobField.fill("مرحبا يا صديقي!");
  expect(await direction(bobField)).toBe("rtl");
  await bobField.fill("");
  expect(await direction(bobField)).toBe("ltr");

  // Alice writes Arabic: right to left in Bob's English app, while his own English stays left to right.
  await field.fill("مرحبا يا صديقي!");
  expect(await direction(field)).toBe("rtl");
  await field.press("Enter");
  const arabic = chat(bob).getByTestId("message-body").filter({ hasText: "مرحبا يا صديقي!" });
  await expect(arabic).toBeVisible();
  expect(await direction(arabic)).toBe("rtl");
  expect(await direction(chat(bob).getByTestId("message-body").filter({ hasText: `hello from ${bob.name}` }))).toBe("ltr");
  // One line: the time beside the text, not under it.
  expect((await arabic.boundingBox())!.height).toBeLessThan(40);
  // With room between them: its gap went to the bubble's far side, the time touching the last letter.
  expect(await timeGap(arabic)).toBeGreaterThanOrEqual(6);

  // Bob writes English: left to right in Alice's Arabic app.
  await say(bob, "It goes on and on.");
  const english = chat(alice).getByTestId("message-body").filter({ hasText: "It goes on and on." });
  await expect(english).toBeVisible();
  expect(await direction(english)).toBe("ltr");
  expect((await english.boundingBox())!.height).toBeLessThan(40);
  expect(await timeGap(english)).toBeGreaterThanOrEqual(6);

  // The chat list's last line too.
  await alice.page.getByTestId("chat-back").click();
  const preview = alice.page.getByTestId("chat-row-preview").filter({ hasText: "It goes on and on." });
  await expect(preview).toBeVisible();
  expect(await direction(preview)).toBe("ltr");
});

test("in Arabic the words on a wallet card keep the app's font, so their letters stay joined", { tag: ["@feature:app.i18n", "@feature:wallet.instances.first-run"] }, async ({ peer }) => {
  // A new profile's first-run wallets (as the installed app makes them), with the mints and the Ethereum RPC answered here.
  const { page } = await peer("ar-cards", { mobile: true, beforeOpen: async (context) => {
    await mockMainnetMints(context);
    await mockEthereum(context);
    await defaultMainnetArks(context);
    await context.addInitScript(() => { try { localStorage.setItem("ghostly-test-wallet-setup", "on"); } catch { /* opaque origin */ } });
  } });
  await useLanguage(page, "ar");
  await page.getByTestId("mobile-tab-wallet").click();
  const card = walletCard(page, "cashu-mainnet");
  await expect(card).toBeVisible({ timeout: 60_000 });
  // A monospace font draws Arabic letters apart ("ج ا ه ز ة" for Ready); the amount keeps it.
  for (const part of [".wallet-deck-card-status", ".wallet-deck-card-detail"]) {
    const font = await card.locator(part).evaluate((element) => getComputedStyle(element).fontFamily);
    expect(font, part).not.toMatch(/mono/i);
  }
  expect(await card.locator(".wallet-deck-card-balance").evaluate((element) => getComputedStyle(element).fontFamily)).toMatch(/mono/i);
});

test("in Arabic a page's Back arrow points to the start edge, as it does in English", { tag: ["@feature:app.i18n"] }, async ({ peer }) => {
  const { page } = await peer("ar-back");
  const arrow = page.getByTestId("page-back").locator("svg");
  // Tailwind mirrors with the `scale` property: "-1 1" when mirrored, "none" when not.
  const mirrored = () => arrow.evaluate((element) => getComputedStyle(element).scale.startsWith("-1"));
  await page.goto("/#/settings");
  await expect(arrow).toBeVisible();
  expect(await mirrored()).toBe(false);
  // Right to left the button is at the right edge: its arrow points there, not into the page.
  await useLanguage(page, "ar");
  await expect(arrow).toBeVisible();
  expect(await mirrored()).toBe(true);
});

test("in Arabic an invoice card's amount reads ⚡, the number, then its unit, from the right", { tag: ["@feature:app.i18n", "@feature:payments.lightning.invoice-card"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("alice", { mobile: true, viewport: PHONE }), peer("bob", { mobile: true, viewport: PHONE })]);
  await link(alice, bob);
  await connect(alice, bob);
  await useLanguage(alice.page, "ar");

  await say(bob, strangerInvoice(250_000, "1 cup coffee", "lnbcrt"));
  const card = chat(alice).getByTestId("invoice-bubble").last();
  const amount = card.getByTestId("money-amount");
  await expect(amount).toHaveText("250,000");
  // One isolate around the number and "sats" took the direction of "sats": «تجريبية sats 250,000» from the right.
  const words = await amount.evaluate((element) => {
    const box = (node: Node, from = 0, to?: number) => {
      const range = document.createRange();
      range.setStart(node, from);
      range.setEnd(node, to ?? node.textContent!.length);
      const { left, right } = range.getBoundingClientRect();
      return { left, right };
    };
    // The line's text nodes, whatever wraps them: ⚡, the number, the unit.
    const walker = document.createTreeWalker(element.closest("p")!, NodeFilter.SHOW_TEXT), nodes: Node[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const [bolt, number, unit] = nodes, text = unit.textContent!, space = text.indexOf(" ");
    return { bolt: box(bolt), number: box(number), sats: box(unit, 0, space), test: box(unit, space + 1), text };
  });
  expect(words.text).toBe("sats تجريبية");
  expect(words.number.right).toBeLessThanOrEqual(words.bolt.left);
  // Apart from the number, by the unit's start margin.
  expect(words.number.left - words.sats.right).toBeGreaterThanOrEqual(2);
  expect(words.test.right).toBeLessThanOrEqual(words.sats.left);
});

test("in Arabic the Ghostly ID card's One key per chat keeps the app's font, so its letters stay joined", { tag: ["@feature:app.i18n", "@feature:proofs.ghostly-card"] }, async ({ peer }) => {
  const { page } = await peer("ar-id-card", { mobile: true });
  await useLanguage(page, "ar");
  await page.getByTestId("mobile-tab-identities").click();
  // A monospace font draws Arabic letters apart in fixed cells ("م ح ا د ث ة"); the words take the app's font.
  const subject = page.locator(".id-card-subject:visible").filter({ hasText: "مفتاح لكل محادثة" }).first();
  await expect(subject).toBeVisible();
  expect(await subject.evaluate((element) => getComputedStyle(element).fontFamily)).not.toMatch(/mono/i);
});
