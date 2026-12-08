import type { Page } from "@playwright/test";
import { createWallet, expect, test, useFakeProviders, type Peer } from "../support/fixtures";
import { mockMainnetMints } from "../support/mint";
import { pointAt, stillness } from "../support/still";
import { swipe } from "../support/swipe";

/**
 * The wallet cards are decks, one per network: real money (Mainnet) and test money (Testnet) never share one, and
 * the page shows one at a time under its tab (Mainnet | Testnet), like two wallets apart. With a mouse a deck is a
 * stack, each card in its own place, and the one the pointer rests on comes up; on a touch screen it is a snapping
 * track and the card at rest in the centre is the chosen one. Either way the chosen card's panel shows below, and the
 * arrows under the deck and the keyboard move along it.
 *
 * A new profile has no wallet: each test makes five cards first, none of which reaches a real service: Cashu on
 * both networks (the Mainnet mints answered by the suite's own mint), the Lightning that comes with each, and a fake
 * Testnet Bitcoin wallet (in memory).
 */

/** The Testnet deck's order, the one these tests move along. */
const CARDS = ["cashu-testnet", "lightning-testnet", "bitcoin-testnet"] as const;
/** The Mainnet deck, under its own tab. */
const MAINNET = ["cashu-mainnet", "lightning-mainnet"] as const;
type Card = (typeof CARDS)[number] | (typeof MAINNET)[number];
const PANELS: Record<string, string> = { cashu: "wallet-balance", lightning: "wallet-balance", bitcoin: "bitcoin-wallet" };

/**
 * The five wallets, made with New. Testnet Cashu is made last, so the page opens on the Testnet tab (the one shown
 * last) and its deck's first card, as a profile that has just made its wallets and comes back to them does.
 */
async function wallets(peer: Peer): Promise<Page> {
  await mockMainnetMints(peer.context);
  await useFakeProviders(peer);
  await peer.page.goto("/#/wallet");
  await createWallet(peer, "bitcoin", "testnet", { provider: "fake-onchain", fill: async (form) => {
    await form.getByLabel("Access token").fill("token");
    await form.getByTestId("provider-save").click();
  } });
  await createWallet(peer, "cashu", "mainnet");
  await createWallet(peer, "cashu", "testnet");
  // Back to the chat list: each test opens the Wallets page afresh, its decks at rest.
  await peer.page.goto("/#/");
  await expect(peer.page.getByTitle("New Chat")).toBeVisible();
  return peer.page;
}

const tab = (page: Page, network: "mainnet" | "testnet") => page.getByTestId(`wallet-network-${network}`);
/** The deck on the page: the chosen tab's (`network` says which that must be). */
const deck = (page: Page, network: "mainnet" | "testnet" = "testnet") => page.getByTestId("wallet-network-panel").and(page.locator(`[data-network=${network}]`)).locator(".wallet-deck");
const card = (page: Page, id: string) => page.getByTestId(`wallet-card-${id}`);
const chosen = async (page: Page, id: Card) => {
  const network = id.split("-")[1] as "mainnet" | "testnet";
  await expect(tab(page, network)).toHaveAttribute("aria-selected", "true");
  await expect(card(page, id)).toHaveAttribute("aria-selected", "true");
  for (const other of network === "mainnet" ? MAINNET : CARDS) if (other !== id) await expect(card(page, other)).toHaveAttribute("aria-selected", "false");
  // The other network's cards are not on the page.
  for (const other of network === "mainnet" ? CARDS : MAINNET) await expect(card(page, other)).toHaveCount(0);
  await expect(page.getByTestId("wallet-panel")).toHaveAttribute("aria-labelledby", `wallet-tab-${id.replace("-", ":")}`);
  await expect(page.getByTestId("wallet-panel").getByTestId(PANELS[id.split("-")[0]])).toBeVisible();
};
/** How far the card's centre is from its track's centre, in pixels. */
const offCentre = (page: Page, id: string) => page.evaluate((id) => {
  const el = document.querySelector(`[data-testid=wallet-card-${id}]`)!;
  const track = el.closest(".wallet-deck-track")!.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  return Math.abs(r.left + r.width / 2 - (track.left + track.width / 2));
}, id);

/** Where a card sits in the stack, whatever card is on top: the face's place, before its lift and shrink. */
const place = (page: Page, id: string) => card(page, id).evaluate((el) => (el as HTMLElement).offsetLeft + (el.querySelector(".wallet-deck-face") as HTMLElement).offsetLeft);
/** The buttons' strips of one deck, left to right: they tile the stack, with no gap and no overlap. */
const strips = (page: Page, ids: readonly string[] = CARDS) => page.evaluate((ids) => ids.map((id) => { const r = document.querySelector(`[data-testid=wallet-card-${id}]`)!.getBoundingClientRect(); return { left: r.left, right: r.right }; }), [...ids]);
const tiled = (s: { left: number; right: number }[]) => s.every((strip, i) => strip.right > strip.left && (i === 0 || Math.abs(strip.left - s[i - 1].right) <= 1));

test("with a mouse the cards are a stack: resting on one brings it up, and its panel follows", { tag: ["@feature:wallet.deck"] }, async ({ peer }) => {
  const page = await wallets(await peer("alice", { viewport: { width: 1280, height: 900 } }));
  await page.goto("/#/wallet");
  await expect(deck(page)).toHaveAttribute("data-mode", "stack");
  const tabs = page.getByRole("tablist", { name: "Testnet wallets" }).getByRole("tab");
  await expect(tabs).toHaveCount(CARDS.length);
  await chosen(page, "cashu-testnet");
  expect(tiled(await strips(page))).toBe(true);
  const before = await Promise.all(CARDS.map((id) => place(page, id)));

  // The pointer rests on the middle card's strip: it comes up, and nothing moves sideways.
  await card(page, "lightning-testnet").hover();
  await chosen(page, "lightning-testnet");
  expect(await Promise.all(CARDS.map((id) => place(page, id)))).toEqual(before);
  expect(tiled(await strips(page))).toBe(true);
  // The card that came up is under the pointer, so resting there keeps it: the stack does not flicker.
  await page.waitForTimeout(400);
  await chosen(page, "lightning-testnet");

  // Passing over the stack flips through it, a card at a time, to the one the pointer stops on.
  const box = (await card(page, "bitcoin-testnet").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
  await chosen(page, "bitcoin-testnet");
  await page.mouse.move(10, 10);

  await card(page, "lightning-testnet").click();
  await chosen(page, "lightning-testnet");
  // Only the chosen card is in the tab order; the others are reached with the arrows.
  await expect(card(page, "lightning-testnet")).toHaveAttribute("tabindex", "0");
  await expect(card(page, "cashu-testnet")).toHaveAttribute("tabindex", "-1");

  // A card moving under a still pointer is not the pointer moving: the keys win.
  await card(page, "lightning-testnet").focus();
  await page.keyboard.press("ArrowRight");
  await chosen(page, "bitcoin-testnet");
  await expect(card(page, "bitcoin-testnet")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await chosen(page, "cashu-testnet");
  await page.keyboard.press("End");
  await chosen(page, "bitcoin-testnet");
  await page.keyboard.press("Home");
  await chosen(page, "cashu-testnet");
  await expect(card(page, "cashu-testnet")).toBeFocused();

  // The arrows under the deck, going round at the ends.
  await page.getByTestId("wallet-deck-testnet-prev").click();
  await chosen(page, "bitcoin-testnet");
  await page.getByTestId("wallet-deck-testnet-next").click();
  await chosen(page, "cashu-testnet");
  await page.getByTestId("wallet-deck-testnet-next").click();
  await chosen(page, "lightning-testnet");

  // The chosen card is lifted; the ones after it show their trailing edge, with their mark there.
  await expect(card(page, "bitcoin-testnet").locator(".wallet-deck-card-glyph-end")).toBeVisible();
  await expect(card(page, "cashu-testnet").locator(".wallet-deck-card-glyph-end")).toBeHidden();
  // The chosen card comes back after a reload.
  await card(page, "bitcoin-testnet").click();
  await page.reload();
  await chosen(page, "bitcoin-testnet");
});

// A short window too: there the panel's amount is below the fold, and a focus on it pulled the page down to it (WebKit).
for (const height of [900, 560]) test(`the pointer passing over the cards moves neither the page nor the focus; a click puts the focus in the amount, where it is (${height} px high)`, { tag: ["@feature:wallet.deck"] }, async ({ peer }) => {
  const page = await wallets(await peer("alice", { viewport: { width: 1280, height } }));
  await page.goto("/#/wallet");
  await expect(deck(page)).toHaveAttribute("data-mode", "stack");
  await chosen(page, "cashu-testnet");
  // The page opens with the focus on itself, as every page a route change opens on a wide screen, not in the amount
  // below the deck.
  const still = await stillness(page);
  expect(still.focus).toBe("main");

  // Over each card, back and forth: each comes up with its panel (Cashu's and Lightning's with an amount), and
  // nothing scrolls or takes the focus.
  for (const id of ["lightning-testnet", "bitcoin-testnet", "cashu-testnet", "lightning-testnet", "bitcoin-testnet", "cashu-testnet"] as const) {
    await pointAt(card(page, id));
    await chosen(page, id);
    expect(await stillness(page), `over ${id}`).toEqual(still);
  }

  // A click on the card under the pointer chooses it: its amount takes the focus, and the page stays where it is.
  const at = await pointAt(card(page, "lightning-testnet"));
  await page.mouse.click(at.x, at.y);
  await chosen(page, "lightning-testnet");
  await expect(page.getByTestId("wallet-receive-amount")).toBeFocused();
  expect((await stillness(page)).scroll).toEqual(still.scroll);
});

test("real money and test money are two tabs, one deck at a time: the arrows move between them, New follows, and the tab is kept", { tag: ["@feature:wallet.deck", "@feature:wallet.instances.sections"] }, async ({ peer }) => {
  const page = await wallets(await peer("alice", { viewport: { width: 1280, height: 900 } }));
  await page.goto("/#/wallet");
  // The tab shown last (Testnet, where the last wallet was made), its deck alone.
  await chosen(page, "cashu-testnet");
  const tabs = page.getByRole("tablist", { name: "Networks" });
  await expect(tabs.getByRole("tab")).toHaveText([/Real money\s*Mainnet\s*· 2/, /Test money\s*Testnet\s*· 3/]);
  await expect(tab(page, "mainnet").getByTestId("wallet-network-mainnet-tag")).toHaveAttribute("data-network", "mainnet");
  await expect(page.getByTestId("wallet-network-about")).toHaveText("Test coins, worth nothing: for trying things out.");
  await expect(page.locator(".wallet-deck")).toHaveCount(1);
  await expect(page.getByTestId("wallet-panel-network")).toHaveText("Test money");

  // The keyboard: the arrow moves to Mainnet and takes the focus; its deck and its first card's panel follow.
  await tab(page, "testnet").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(tab(page, "mainnet")).toBeFocused();
  await chosen(page, "cashu-mainnet");
  await expect(page.getByTestId("wallet-network-about")).toHaveText("Money you own: spend it with care.");
  await expect(page.getByTestId("wallet-panel-network")).toHaveText("Real money");
  // Tab goes to the tab's total, then into its deck, where the keys move along the cards.
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("wallet-total-bitcoin")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(card(page, "cashu-mainnet")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await chosen(page, "lightning-mainnet");

  // New opens on the tab's network, and can still switch.
  await page.getByTestId("wallet-add").click();
  const dialog = page.getByTestId("new-wallet");
  await expect(dialog.getByTestId("new-wallet-network")).toHaveAttribute("data-network", "mainnet");
  await dialog.getByTestId("new-wallet-network-testnet").click();
  await expect(dialog.getByTestId("new-wallet-network")).toHaveAttribute("data-network", "testnet");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // A click back on Testnet: its deck on the card it showed last. The tab is a view: the Mainnet one is kept for later.
  await tab(page, "testnet").click();
  await chosen(page, "cashu-testnet");
  await tab(page, "mainnet").click();
  await chosen(page, "lightning-mainnet");
  // Kept on this device: a reload opens on Mainnet.
  await page.reload();
  await expect(tab(page, "mainnet")).toHaveAttribute("aria-selected", "true");
  await expect(deck(page, "mainnet").getByRole("tab")).toHaveCount(MAINNET.length);
});

/** The keyboard focus's ring around a card's face, and the page behind it: their contrast (WCAG's formula). */
const ringContrast = (page: Page, id: string) => card(page, id).evaluate((el) => {
  const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 4).map(Number);
  const lum = ([r, g, b]: number[]) => [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const face = el.querySelector<HTMLElement>("[data-deck=face]")!;
  const ring = getComputedStyle(face);
  let behind = el.parentElement, bg = [0, 0, 0, 0];
  while (behind && (bg = rgb(getComputedStyle(behind).backgroundColor)).length === 4 && bg[3] === 0) behind = behind.parentElement;
  const [a, b] = [lum(rgb(ring.outlineColor)), lum(behind ? bg : rgb(getComputedStyle(document.body).backgroundColor))];
  return ring.outlineStyle === "none" ? 0 : (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
});

test("a card with the keyboard focus is ringed in a colour that shows on the page, in the light and the dark theme", { tag: ["@feature:wallet.deck", "@feature:app.keyboard", "@feature:app.theme"] }, async ({ peer }) => {
  const alice = await peer("alice", { viewport: { width: 1280, height: 900 } });
  await mockMainnetMints(alice.context);
  await createWallet(alice, "cashu", "mainnet");
  const page = alice.page;
  for (const scheme of ["light", "dark"] as const) {
    await page.evaluate((scheme) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, colorScheme: scheme, theme: scheme }));
    }, scheme);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    await chosen(page, "cashu-mainnet");
    // From its tab, with the keys: the way a keyboard reaches the deck, past the tab's total.
    await tab(page, "mainnet").focus();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("wallet-total-bitcoin")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(card(page, "cashu-mainnet")).toBeFocused();
    // 3:1, what WCAG asks of a focus indicator against what is next to it. A white ring all but vanished on a light page.
    expect(await ringContrast(page, "cashu-mainnet"), scheme).toBeGreaterThanOrEqual(3);
  }
});

test("on a phone the cards are a snapping track: a swipe chooses the card that comes to rest in the centre", { tag: ["@feature:wallet.deck"] }, async ({ peer }) => {
  const alice = await peer("alice", { mobile: true });
  const { page, context } = alice;
  await wallets(alice);
  await page.goto("/#/wallet");
  await expect(deck(page)).toHaveAttribute("data-mode", "track");
  await chosen(page, "cashu-testnet");
  expect(await offCentre(page, "cashu-testnet")).toBeLessThan(3);
  await expect(deck(page).locator(".wallet-deck-marks span[data-on=true]")).toHaveCount(1);
  // The two tabs share one row inside the phone's width.
  const [mainnet, testnet] = await Promise.all([tab(page, "mainnet").boundingBox(), tab(page, "testnet").boundingBox()]);
  expect(Math.abs(mainnet!.y - testnet!.y)).toBeLessThan(1);
  expect(testnet!.x + testnet!.width).toBeLessThanOrEqual(page.viewportSize()!.width);

  // A finger drags the track to the left, past half a card, and lets go: the next card settles in the centre and
  // becomes the chosen one.
  await swipe(context, deck(page).locator(".wallet-deck-track"), -0.6);
  await chosen(page, "lightning-testnet");
  await expect.poll(() => offCentre(page, "lightning-testnet")).toBeLessThan(3);

  // Tapping a card at the side brings it to the centre and chooses it.
  await card(page, "bitcoin-testnet").click();
  await chosen(page, "bitcoin-testnet");
  await expect.poll(() => offCentre(page, "bitcoin-testnet")).toBeLessThan(3);

  // The arrows move along the track too.
  await page.getByTestId("wallet-deck-testnet-prev").click();
  await chosen(page, "lightning-testnet");
  await expect.poll(() => offCentre(page, "lightning-testnet")).toBeLessThan(3);

  // The keyboard works on the track too.
  await card(page, "lightning-testnet").focus();
  await page.keyboard.press("Home");
  await chosen(page, "cashu-testnet");
  await expect.poll(() => offCentre(page, "cashu-testnet")).toBeLessThan(3);
  await page.keyboard.press("End");
  await chosen(page, "bitcoin-testnet");
  await expect.poll(() => offCentre(page, "bitcoin-testnet")).toBeLessThan(3);
  // Two keys faster than the track scrolls: the end of the first, cut off on its way, does not choose its card.
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => offCentre(page, "cashu-testnet")).toBeLessThan(3);
  await chosen(page, "cashu-testnet");

  // A tap on the Mainnet tab brings its track, on its first card.
  await tab(page, "mainnet").click();
  await chosen(page, "cashu-mainnet");
  await expect(deck(page, "mainnet")).toHaveAttribute("data-mode", "track");
  // Nothing scrolls sideways but the tracks themselves.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.evaluate(() => { const body = document.querySelector("[data-page-body]")!; return body.scrollWidth <= body.clientWidth + 1; })).toBe(true);
});

test("a desktop column squeezed by the chat list keeps the stack, and every card can still be reached", { tag: ["@feature:wallet.deck", "@feature:app.sidebar-resize"] }, async ({ peer }) => {
  const page = await wallets(await peer("alice", { viewport: { width: 1100, height: 900 } }));
  await page.goto("/#/wallet");
  const handle = (await page.getByTestId("sidebar-resize").boundingBox())!;
  await page.mouse.move(handle.x + 1, handle.y + 100);
  await page.mouse.down();
  await page.mouse.move(1090, handle.y + 100, { steps: 5 });
  await page.mouse.up();
  await expect(deck(page)).toHaveAttribute("data-mode", "stack");
  const column = (await page.getByTestId("wallet").boundingBox())!;
  // Still a stack of readable cards (deck/Deck.tsx STACK_MIN_CARD); narrower, it is a track (responsive.spec.ts).
  expect((await card(page, "cashu-testnet").locator(".wallet-deck-face").boundingBox())!.width).toBeGreaterThanOrEqual(210);
  const narrow = await strips(page);
  expect(tiled(narrow)).toBe(true);
  // The whole stack is inside the column.
  expect(narrow[0].left).toBeGreaterThanOrEqual(column.x - 1);
  expect(narrow[narrow.length - 1].right).toBeLessThanOrEqual(column.x + column.width + 1);
  for (const id of ["bitcoin-testnet", "cashu-testnet", "lightning-testnet"] as const) {
    await card(page, id).hover();
    await chosen(page, id);
  }
});

/**
 * Records the switch's own animations (walletDeckMotion.ts) from now on, per card: which part of it moved. Recorded
 * as they start rather than looked for afterwards, so a busy machine that is slow to ask cannot miss a short one.
 */
const recordSwings = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { swings: Record<string, string[]>; original?: typeof Element.prototype.animate };
  w.swings = {};
  w.original ??= Element.prototype.animate;
  const original = w.original;
  Element.prototype.animate = function (this: Element, ...args: Parameters<Element["animate"]>) {
    const id = this.closest("[data-testid^=wallet-card-]")?.getAttribute("data-testid")?.replace("wallet-card-", "");
    if (id) (w.swings[id] ??= []).push((this as HTMLElement).className);
    return original.apply(this, args);
  };
});
const swings = (page: Page) => page.evaluate(() => (window as unknown as { swings: Record<string, string[]> }).swings);
/** Every face at rest: no swing left over, whatever interrupted what. */
const atRest = (page: Page) => page.evaluate(() => [...document.querySelectorAll(".wallet-deck-face")].every((face) => {
  const style = getComputedStyle(face);
  return face.getAnimations().every((a) => a instanceof CSSTransition) && ["none", "0deg"].includes(style.rotate) && ["none", "0px", "0px 0px"].includes(style.translate);
}));

test("changing the card swings the new one up and tucks the old one back, and quick changes all settle", { tag: ["@feature:wallet.deck"] }, async ({ peer }) => {
  const page = await wallets(await peer("alice", { viewport: { width: 1280, height: 900 } }));
  await page.goto("/#/wallet");
  await chosen(page, "cashu-testnet");
  await recordSwings(page);

  await page.getByTestId("wallet-deck-testnet-next").click();
  await chosen(page, "lightning-testnet");
  const moving = await swings(page);
  expect(moving["lightning-testnet"]).toEqual(["wallet-deck-face", "wallet-deck-card-ghost", "wallet-deck-card-sheen"]);
  expect(moving["cashu-testnet"]).toEqual(["wallet-deck-face"]);
  expect(Object.keys(moving).sort()).toEqual(["cashu-testnet", "lightning-testnet"]);
  await chosen(page, "lightning-testnet");
  await expect.poll(() => atRest(page)).toBe(true);

  // Clicking faster than a swing lasts: every one is interrupted, the last card wins and the stack comes to rest.
  for (let i = 0; i < 3; i++) await page.getByTestId("wallet-deck-testnet-next").click({ delay: 0 });
  await chosen(page, "lightning-testnet");
  await expect.poll(() => atRest(page)).toBe(true);
  expect(tiled(await strips(page))).toBe(true);
});

test("on a phone the card that settles in the centre swings too", { tag: ["@feature:wallet.deck"] }, async ({ peer }) => {
  const page = await wallets(await peer("alice", { mobile: true }));
  await page.goto("/#/wallet");
  await expect(deck(page)).toHaveAttribute("data-mode", "track");
  await chosen(page, "cashu-testnet");
  await recordSwings(page);
  await page.getByTestId("wallet-deck-testnet-next").click();
  await chosen(page, "lightning-testnet");
  expect((await swings(page))["lightning-testnet"]).toContain("wallet-deck-face");
  await expect.poll(() => offCentre(page, "lightning-testnet")).toBeLessThan(3);
  await expect.poll(() => atRest(page)).toBe(true);
});

test("with reduced motion the deck still stacks, chooses and follows, without a transition", { tag: ["@feature:wallet.deck"] }, async ({ peer }) => {
  const page = await wallets(await peer("alice", { viewport: { width: 1280, height: 900 } }));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#/wallet");
  await chosen(page, "cashu-testnet");
  await recordSwings(page);
  await card(page, "bitcoin-testnet").click();
  await chosen(page, "bitcoin-testnet");
  expect(await card(page, "bitcoin-testnet").locator(".wallet-deck-face").evaluate((el) => getComputedStyle(el).transitionDuration)).toBe("0s");
  // The keys from here on: the pointer leaves the deck, so no card coming up under it takes the choice back.
  await page.mouse.move(5, 5);
  await card(page, "bitcoin-testnet").focus();
  await page.keyboard.press("ArrowLeft");
  await chosen(page, "lightning-testnet");
  // No swing, no sheen, no ghost peeking: the deck changes at once.
  expect(await swings(page)).toEqual({});
  expect(await atRest(page)).toBe(true);
});

test("the app's own reduced-motion switch stills the deck too", async ({ peer }) => {
  const page = await wallets(await peer("alice", { viewport: { width: 1280, height: 900 } }));
  await page.goto("/#/settings");
  await page.getByRole("switch", { name: "Reduce motion" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-reduce-motion", "true");
  await page.goto("/#/wallet");
  await chosen(page, "cashu-testnet");
  await recordSwings(page);
  await page.getByTestId("wallet-deck-testnet-next").click();
  await chosen(page, "lightning-testnet");
  expect(await swings(page)).toEqual({});
  expect(await card(page, "lightning-testnet").locator(".wallet-deck-face").evaluate((el) => getComputedStyle(el).transitionDuration)).toBe("0s");
});

test("on a narrow phone New wallet's money badges stay inside their cards, in every language", { tag: ["@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  // "Dinheiro de teste" never wrapped: at 320px it ran 20px past its card and off the screen.
  const { page } = await peer("alice", { mobile: true, viewport: { width: 320, height: 700 } });
  const past: string[] = [];
  for (const language of ["en", "pt", "es", "fr", "it", "ar", "ja", "zh"]) {
    await page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    for (const width of [320, 360]) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto("/#/wallet");
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
      await page.getByTestId("wallet-add").click();
      await expect(page.getByTestId("new-wallet-network")).toBeVisible();
      for (const network of ["mainnet", "testnet"]) {
        const over = await page.getByTestId(`new-wallet-network-${network}`).evaluate((card) => {
          const inner = card.getBoundingClientRect(), tag = card.querySelector(".network-tag")!.getBoundingClientRect();
          return Math.ceil(Math.max(tag.right - inner.right, inner.left - tag.left));
        });
        // The card's 12px padding, whichever side the badge starts on.
        if (over > -12) past.push(`${language} ${width}px ${network}: ${over}`);
      }
    }
  }
  expect(past).toEqual([]);
});

test("on a narrow phone the Lightning card's status reads whole, beside its mark and above its name, in every language", { tag: ["@feature:wallet.deck", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  // "Testnet Shared balance" was cut with "…" at 320px (Portuguese's "Saldo compartilhado" at 375px too): the status
  // kept to one line in 62% of the card.
  const alice = await peer("alice", { mobile: true, viewport: { width: 320, height: 700 } });
  const page = alice.page;
  // A phone has no Wallets button in a bar: the page is opened by its route.
  await page.goto("/#/wallet");
  await createWallet(alice, "cashu", "testnet");
  const cut: string[] = [];
  for (const language of ["en", "pt", "es", "fr", "it", "ar", "ja", "zh"]) {
    await page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto("/#/wallet");
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
      const face = card(page, "lightning-testnet").locator(".wallet-deck-face");
      await expect(face.getByTestId("wallet-card-network")).toBeVisible();
      const wrong = await face.evaluate((face) => {
        const status = face.querySelector<HTMLElement>(".wallet-deck-card-status")!;
        const box = (selector: string) => face.querySelector(selector)!.getBoundingClientRect();
        const s = status.getBoundingClientRect(), f = face.getBoundingClientRect(), glyph = box(".wallet-deck-card-glyph"), name = box(".wallet-deck-card-name");
        const apart = (a: DOMRect, b: DOMRect) => a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;
        return [
          status.scrollWidth > status.clientWidth || status.scrollHeight > status.clientHeight ? `cut ${status.scrollWidth}/${status.clientWidth}` : "",
          s.left < f.left || s.right > f.right ? "off the card" : "",
          apart(s, glyph) ? "" : "over the mark",
          apart(s, name) ? "" : "over the name",
        ].filter(Boolean).map((what) => `${status.textContent}: ${what}`);
      });
      cut.push(...wrong.map((what) => `${language} ${width}px ${what}`));
    }
  }
  expect(cut).toEqual([]);
});

test("on a phone on its side New wallet's kind actions stay inside their cards, in every language", { tag: ["@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  // In French Fedimint's "Rejoindre avec une invitation…" ran to 403px in a 263px card ending at 402px, its end cut.
  const { page } = await peer("alice", { mobile: true, viewport: { width: 812, height: 375 } });
  const past: string[] = [];
  for (const language of ["en", "pt", "es", "fr", "it", "ar", "ja", "zh"]) {
    await page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    for (const [width, height] of [[812, 375], [375, 812]]) {
      await page.setViewportSize({ width, height });
      await page.goto("/#/wallet");
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
      await page.getByTestId("wallet-add").click();
      await expect(page.locator(".new-wallet-kind").first()).toBeVisible();
      past.push(...await page.locator(".new-wallet-kind").evaluateAll((cards, at) => cards.map((card) => {
        const box = card.getBoundingClientRect(), pill = card.querySelector(".new-wallet-action")!.getBoundingClientRect();
        // The card's 12px padding, whichever side the pill sits on.
        const over = Math.ceil(Math.max(pill.right - box.right, box.left - pill.left));
        return over > -12 || card.scrollWidth > card.clientWidth ? `${at} ${card.getAttribute("data-testid")}: ${over}` : "";
      }).filter(Boolean), `${language} ${width}x${height}`));
    }
  }
  expect(past).toEqual([]);
});
