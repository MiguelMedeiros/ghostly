import type { Locator, Page } from "@playwright/test";
import { expect, test, type Peer } from "../support/fixtures";
import { injectNostrSigner } from "../support/nostrSigner";
import { closeIdentities, openIdentities, shareIdentity, theirFace, turnMine, turnTheirs } from "../support/identities";
import { choose } from "../support/select";
import { pair } from "../support/paired";
import { composerRow } from "../support/composer";
import { INTERFACE_NOTES, NOTE, heard, listen } from "../support/sounds";

const chatId = (peer: Peer) => peer.page.evaluate(() => location.hash);
const go = (peer: Peer, hash: string) => peer.page.evaluate(h => { location.hash = h; }, hash);
/** A share's ID card in the timeline: the button, and the card's face in it (the deck's, `data-status`). */
const cardOf = (share: Locator) => share.getByTestId("identity-share-card");
const faceOf = (share: Locator) => cardOf(share).locator("[data-deck=face]");
/** How far the card's face is moved from its place: "none" at rest, a matrix while a mouse or the keys are on it. */
const moved = (share: Locator) => faceOf(share).evaluate(el => getComputedStyle(el).transform);

/**
 * The composer's + → Identity, beside Payment: the profile's identities as ID cards, step for step as a payment is made. With none
 * yet, the blank card adds one there, without leaving the chat. "Use …" turns the chosen card over, as a payment card
 * turns; its back shares it, the picker closes, and both chats show the share as that same ID card in the timeline,
 * who shared it under it: verified once the contact's app checked it, lifting under a mouse, a button to the
 * identity's details, still there after a reload. Turned over again, Stop sharing: a line in both chats, the card in
 * both says it is no longer shared, and the contact sees it is. Shared again while the contact's chat is closed, the
 * new card is in the timeline when it opens.
 */
test("an identity is added, shared and withdrawn from the chat's composer, and both chats show it", { tag: ["@feature:proofs.composer", "@feature:proofs.share", "@feature:proofs.withdraw", "@feature:proofs.timeline", "@feature:app.attention.cues"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("cid-alice"), peer("cid-bob")]);
  // What each would hear (e2e/support/sounds.ts): the Identities category's cues.
  await Promise.all([listen(alice), listen(bob)]);
  await injectNostrSigner(alice);
  await pair(alice, bob);
  const withBob = await chatId(alice);

  // No identity yet: the deck is the Ghostly card, chosen, then the blank card, which adds one here.
  const plus = alice.page.getByTestId("composer-more");
  const row = () => composerRow(alice.page, "composer-identities-button");
  await expect(await row()).toHaveAttribute("data-count", "0");
  await (await row()).click();
  const picker = alice.page.getByTestId("composer-identities");
  await expect(picker.getByRole("radio")).toHaveCount(2);
  await expect(picker.getByTestId("composer-identity-ghostly")).toHaveAttribute("aria-checked", "true");
  await expect(picker.getByTestId("composer-identity-use")).toHaveText(/Use Ghostly/);
  await expect(picker.getByTestId("composer-identity-add")).toContainText("Add an identity");
  await picker.getByTestId("composer-identity-add").focus();
  await alice.page.keyboard.press("End");
  await expect(picker.getByTestId("composer-identities-empty")).toContainText("No other identities yet");
  await picker.getByTestId("composer-identities-add").click();
  const add = alice.page.getByTestId("add-identity");
  await add.getByTestId("add-identity-nostr").click();
  await expect(add.getByTestId("add-identity-signer")).toHaveAttribute("data-value", "nip07");
  await add.getByTestId("add-identity-start").click();
  await expect(add).toHaveCount(0);
  expect(await chatId(alice)).toBe(withBob);
  // Added, so verified: a stamp, once.
  await expect.poll(() => heard(alice, NOTE.sealed)).toBe(1);

  // The new card comes up chosen, not shared yet: one line on what Bob would see, and "Use Nostr" in its colour.
  const nostr = picker.getByTestId("composer-identity").filter({ hasText: "Nostr" });
  await expect(nostr).toHaveAttribute("aria-checked", "true");
  await expect(nostr).toContainText("Not shared with");
  await expect(nostr.getByTestId("id-card-shared")).toHaveCount(0);
  await expect(picker.getByTestId("composer-identity-hint")).toContainText(/will see your Nostr npub1/);
  const use = picker.getByTestId("composer-identity-use");
  await expect(use).toHaveText("Use Nostr");
  await expect(picker.getByTestId("composer-identity-panel")).toHaveCount(0);

  // Use turns it over, like a payment card: the back is what Bob sees, and Share with him.
  await use.click();
  // While it turns, Share waits out of sight (a click then could reach nothing); once the card is still it fades in.
  const actions = picker.locator(".id-card-back-actions");
  await expect(actions).toHaveAttribute("data-turning", "true");
  await expect(actions).not.toHaveAttribute("data-turning");
  await expect(actions).toHaveCSS("opacity", "1");
  await expect(picker).toHaveAttribute("data-side", "back");
  await expect(picker.locator(".composer-identity-flip")).toHaveAttribute("data-flipped", "true");
  const back = picker.getByTestId("composer-identity-back");
  const status = back.getByTestId("composer-identity-status");
  const share = back.getByTestId("composer-identity-share");
  await expect(back.getByTestId("composer-identity-sees")).toContainText("Nostr");
  await expect(status).toHaveText("Not shared");
  await expect(share).toHaveText(/^Share with /);
  await expect(share).toBeFocused();

  // Share: the picker closes and the keys go back to the message. Both chats show the share as the ID card itself,
  // checking and then verified: Bob's app verified it.
  await share.click();
  await expect(picker).toHaveCount(0);
  await expect(alice.page.getByPlaceholder("Message…")).toBeFocused();
  const mine = alice.page.getByTestId("identity-share").and(alice.page.locator("[data-side=mine][data-kind=shared]"));
  await expect(mine).toHaveCount(1);
  await expect(mine.getByTestId("identity-share-text")).toHaveText("You shared this identity");
  // The picker's card, in Nostr's ink: the provider, the handle, and the share's state in its status corner.
  await expect(cardOf(mine)).toHaveClass(/id-card-nostr/);
  await expect(faceOf(mine)).toContainText("Nostr");
  await expect(faceOf(mine).getByTestId("identity-proof-subject")).toContainText("npub1");
  await expect(mine).toHaveAttribute("data-state", "verified", { timeout: 60_000 });
  await expect(faceOf(mine)).toHaveAttribute("data-status", "verified");
  // Named by the words its face shows, in their order (Label in Name); who shared it describes it.
  await expect(cardOf(mine)).toHaveAccessibleName(/^Ghostly · Identity\s*Verified\s*Nostr.*npub1/);
  await expect(cardOf(mine)).toHaveAccessibleDescription("You shared this identity");
  // At rest it is still; under the mouse it lifts, and it settles back once the mouse leaves.
  await alice.page.mouse.move(2, 2);
  await expect.poll(() => moved(mine)).toBe("none");
  await cardOf(mine).hover();
  await expect.poll(() => moved(mine)).not.toBe("none");
  await alice.page.mouse.move(2, 2);
  await expect.poll(() => moved(mine)).toBe("none");
  const theirs = bob.page.getByTestId("identity-share").and(bob.page.locator("[data-side=theirs][data-kind=shared]"));
  await expect(theirs).toHaveCount(1);
  await expect(theirs.getByTestId("identity-share-text")).toHaveText(/ shared this identity$/);
  await expect(theirs).toHaveAttribute("data-state", "verified", { timeout: 60_000 });
  await expect(cardOf(theirs)).toHaveClass(/id-card-nostr/);
  await expect(faceOf(theirs)).toContainText("Nostr");
  await expect(faceOf(theirs).getByTestId("identity-proof-subject")).toContainText("npub1");
  await expect(faceOf(theirs)).toHaveAttribute("data-status", "verified");
  await expect(cardOf(theirs)).toHaveAccessibleName(/^Ghostly · Identity\s*Verified\s*Nostr.*npub1/);
  await expect(cardOf(theirs)).toHaveAccessibleDescription(/ shared this identity$/);
  // The keys reach it too: focused, it comes up as under a mouse.
  await cardOf(theirs).focus();
  await bob.page.keyboard.press("Shift+Tab");
  await bob.page.keyboard.press("Tab");
  await expect(cardOf(theirs)).toBeFocused();
  await expect.poll(() => moved(theirs)).not.toBe("none");
  await expect(bob.page.getByTestId("chat-identity-badge").first()).toBeVisible();
  // Bob hears the card come in, once, and its check once his app verified it, unless that came within a second of the
  // card: sounds never overlap (apps/ui/src/lib/soundGate.ts), and the card's was first. Alice turned cards over and
  // moved along the deck without a sound (Interface sounds are off by default).
  await expect.poll(() => heard(bob, NOTE.shared)).toBe(1);
  expect(await heard(bob, NOTE.checked)).toBeLessThanOrEqual(1);
  const identitySounds = await heard(bob, NOTE.shared, NOTE.checked);
  expect(await heard(alice, NOTE.shared, NOTE.checked)).toBe(0);
  for (const p of [alice, bob]) expect(await heard(p, ...INTERFACE_NOTES)).toBe(0);
  // Bob's card is a button: it opens Alice's identities on that card.
  await cardOf(theirs).click();
  await expect(bob.page.getByTestId("chat-identities")).toBeVisible();
  const chosen = bob.page.getByTestId("chat-identities-received").getByTestId("chat-identity-received").and(bob.page.locator("[aria-checked=true]"));
  await expect(chosen).toContainText("Nostr");
  await expect(theirFace(bob)).toHaveAttribute("data-status", "verified");
  await closeIdentities(bob);
  // A reload keeps one card each, verified: the entries are stored, not made again.
  await bob.page.reload();
  await expect(theirs).toHaveCount(1, { timeout: 30_000 });
  await expect(theirs).toHaveAttribute("data-state", "verified");
  await expect(faceOf(theirs)).toHaveAttribute("data-status", "verified");
  await expect(faceOf(theirs).getByTestId("identity-proof-subject")).toContainText("npub1");
  // Nor are their sounds.
  expect(await heard(bob, NOTE.shared, NOTE.checked)).toBe(identitySounds);
  // Alice's card is a button too: it opens the composer's picker on that card, where hers are shared.
  await cardOf(mine).click();
  await expect(picker).toBeVisible();
  await expect(nostr).toHaveAttribute("aria-checked", "true");
  await alice.page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  // And a reload keeps hers as well.
  await alice.page.reload();
  await expect(mine).toHaveCount(1, { timeout: 30_000 });
  await expect(faceOf(mine)).toHaveAttribute("data-status", "verified");
  await expect(faceOf(mine).getByTestId("identity-proof-subject")).toContainText("npub1");
  await expect(alice.page.getByTestId("connection-options")).toHaveAccessibleName(/Connected · /, { timeout: 90_000 });

  // The + menu's Identity row says one is shared here; it opens the picker again.
  await expect(await row()).toHaveAttribute("data-count", "1");
  await expect(await row()).toContainText("1 shared in this chat");
  await (await row()).click();

  // Opened again it starts on the Ghostly card; a click on the Nostr card, wearing the seal, turns it over: it is
  // shared and verified; Stop sharing.
  await expect(picker.getByTestId("composer-identity-ghostly")).toHaveAttribute("aria-checked", "true");
  await expect(nostr.getByTestId("id-card-shared")).toBeVisible();
  await nostr.click();
  await expect(status).toHaveText("Shared · verified by your contact");
  await expect(back).toContainText("a copy they kept stays");
  await expect(share).toHaveText("Stop sharing");
  await share.click();
  await expect(picker).toHaveAttribute("data-side", "cards");
  await expect(nostr.getByTestId("id-card-shared")).toHaveCount(0);
  await expect(bob.page.getByTestId("chat-identity-ghostly-mark")).toBeVisible();
  await openIdentities(bob);
  await expect(theirFace(bob)).toHaveAttribute("data-status", "withdrawn");
  const bobsCard = await turnTheirs(bob);
  await expect(bobsCard.getByTestId("chat-identity-received-status")).toHaveText("No longer shared");
  await closeIdentities(bob);
  // Stopping is a line in both chats, after the card, and the card itself no longer looks valid in either.
  for (const share of [mine, theirs]) {
    await expect(share).toHaveAttribute("data-state", "withdrawn");
    await expect(faceOf(share)).toHaveAttribute("data-status", "withdrawn");
    await expect(faceOf(share)).toContainText("No longer shared");
  }
  await expect(alice.page.getByTestId("identity-share").and(alice.page.locator("[data-kind=stopped]")).getByTestId("identity-share-text")).toHaveText(/^You stopped sharing Nostr · npub1/);
  await expect(bob.page.getByTestId("identity-share").and(bob.page.locator("[data-kind=stopped]")).getByTestId("identity-share-text")).toHaveText(/ stopped sharing Nostr · npub1/);

  // Escape closes it and gives the focus back to the +; opened again, the keys start on the chosen card.
  await alice.page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(plus).toBeFocused();
  await expect(await row()).toHaveAttribute("data-count", "0");
  await (await row()).click();
  await expect(picker.getByTestId("composer-identity-ghostly")).toBeFocused();
  await alice.page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);

  // Shared again while Bob's chat is closed: the chat list says so, and the new card is there when he opens it,
  // after the one that stopped, which stays as it was.
  const withAlice = await chatId(bob);
  await go(bob, "#/");
  await expect(bob.page.getByPlaceholder("Message…")).toHaveCount(0);
  await shareIdentity(alice, "Nostr");
  await expect(mine).toHaveCount(2);
  await expect(mine.first()).toHaveAttribute("data-state", "withdrawn");
  await expect(mine.last()).toHaveAttribute("data-state", "verified");
  await expect(bob.page.getByTestId("sidebar").getByTestId("chat-row-note")).toHaveText("Shared an identity");
  await go(bob, withAlice);
  await expect(theirs).toHaveCount(2, { timeout: 30_000 });
  await expect(theirs.first()).toHaveAttribute("data-state", "withdrawn");
  await expect(theirs.last()).toHaveAttribute("data-state", "verified", { timeout: 60_000 });
  await expect(faceOf(theirs.last())).toHaveAttribute("data-status", "verified");

  // On a phone the cards fit the column, whole.
  for (const [p, share] of [[alice, mine], [bob, theirs]] as const) {
    await p.page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(async () => (await p.page.getByPlaceholder("Message…").boundingBox())?.width ?? 0).toBeGreaterThan(200);
    const box = (await cardOf(share.last()).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.width / box.height).toBeCloseTo(1.586, 1);
  }

  // On a phone the + menu is a sheet from the bottom; the input keeps its width.
  await alice.page.setViewportSize({ width: 390, height: 844 });
  // Read once the layout has settled at the new width.
  await expect.poll(async () => (await alice.page.getByPlaceholder("Message…").boundingBox())?.width ?? 0).toBeGreaterThan(200);
  await plus.click();
  const menu = alice.page.getByTestId("composer-menu");
  await expect(menu).toHaveAttribute("data-menu", "sheet");
  const sheetMenu = await menu.boundingBox();
  expect(sheetMenu!.x).toBeGreaterThanOrEqual(0);
  expect(sheetMenu!.x + sheetMenu!.width).toBeLessThanOrEqual(390);
  await menu.getByTestId("composer-identities-button").click();
  await expect(picker).toBeVisible();
  const sheet = await picker.boundingBox();
  expect(sheet!.x).toBeGreaterThanOrEqual(0);
  expect(sheet!.x + sheet!.width).toBeLessThanOrEqual(390);
  // The cards fit the sheet, and so does the action under them; turned over, so does its back.
  for (const part of [nostr, use]) {
    await expect(part).toBeVisible();
    const box = await part.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
  // The sheet opens on the Ghostly card; a tap on the Nostr card turns that one over.
  await nostr.click();
  await expect(share).toBeFocused();
  for (const part of [back, share]) {
    const box = await part.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
  const card = await picker.boundingBox();
  expect(card!.y).toBeGreaterThanOrEqual(0);
});

test("on a 320 px phone the title and validity of an ID card's back are whole in every language, mine and the contact's", { tag: ["@feature:proofs.composer", "@feature:proofs.deck", "@feature:app.i18n", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  const phone = { mobile: true, viewport: { width: 320, height: 640 } };
  const [alice, bob] = await Promise.all([peer("cid-narrow-alice", phone), peer("cid-narrow-bob", phone)]);
  await injectNostrSigner(alice);
  await pair(alice, bob);
  const [withBob, withAlice] = await Promise.all([chatId(alice), chatId(bob)]);
  await go(alice, "#/identities");
  await alice.page.getByTestId("identities-new").click();
  const add = alice.page.getByTestId("add-identity");
  await add.getByTestId("add-identity-nostr").click();
  await add.getByTestId("add-identity-start").click();
  await expect(add).toHaveCount(0);
  await go(alice, withBob);
  await shareIdentity(alice, "Nostr");

  /** The back's title and validity line cut to an ellipsis: wider than their box. */
  const cut = (back: Locator) => back.locator(".id-card-back-title, .id-card-back-meta").evaluateAll((all) => all.filter((t) => t.scrollWidth > t.clientWidth + 1).map((t) => t.textContent));
  for (const language of ["en", "pt", "es", "fr", "it", "zh", "ja", "ar"]) {
    for (const [p, chat] of [[alice, withBob], [bob, withAlice]] as const) {
      // A phone's Settings is a list of sections: the language is in Appearance.
      await go(p, "#/settings/appearance");
      await choose(p.page.getByTestId("settings-language"), language);
      await go(p, chat);
      await expect(p.page.getByTestId("connection-options")).toHaveAttribute("data-state", "connected");
    }
    // Mine, turned over in the composer's picker: what the contact sees.
    const mine = await turnMine(alice, "Nostr");
    await expect(mine.getByTestId("composer-identity-back").locator(".id-card-back-title")).toBeVisible();
    expect(await cut(mine.getByTestId("composer-identity-back")), `${language}: my card's back`).toEqual([]);
    await closeIdentities(alice);
    // The contact's, turned over beside the chat: how it was checked.
    await openIdentities(bob);
    const theirs = await turnTheirs(bob);
    await expect(theirs.locator(".id-card-back-title")).toBeVisible();
    expect(await cut(theirs), `${language}: the contact's card's back`).toEqual([]);
    await closeIdentities(bob);
  }
});

/** The theme as Settings sets it (as chat-lines-contrast.spec.ts does), once its colour transitions have run. */
async function theme(page: Page, scheme: string, colorTheme: string) {
  await page.evaluate(async ([scheme, colorTheme]) => {
    document.documentElement.setAttribute("data-theme", scheme);
    document.documentElement.setAttribute("data-color-theme", colorTheme);
    document.documentElement.style.colorScheme = scheme;
    await new Promise(requestAnimationFrame);
    await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {})));
  }, [scheme, colorTheme]);
}

/**
 * A line's words against the card as drawn behind them (WCAG 2 contrast), the lowest over its box: the back is a
 * gradient, which axe leaves out. Every word of its paragraph is hidden for the shot of what is behind them: a line
 * that wraps has a box over its neighbour's words too.
 */
async function contrast(line: Locator): Promise<number> {
  const ink = await line.evaluate((el) => getComputedStyle(el).color);
  const hide = (show: boolean) => line.evaluate((el, show) => {
    const paragraph = el.closest("p") ?? el;
    for (const at of [paragraph, ...paragraph.querySelectorAll<HTMLElement>("*")]) {
      if (show) at.style.removeProperty("color"); else at.style.setProperty("color", "transparent", "important");
    }
  }, show);
  await hide(false);
  const shot = (await line.screenshot({ animations: "disabled" })).toString("base64");
  await hide(true);
  return line.page().evaluate(async ([shot, ink]) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${shot}`)).blob());
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [image.width, image.height];
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = ink;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    const luminance = (r: number, g: number, b: number) => {
      const channel = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const words = luminance(r, g, b);
    let worst = Infinity;
    for (let i = 0; i < pixels.length; i += 4) {
      const [hi, lo] = [words, luminance(pixels[i], pixels[i + 1], pixels[i + 2])].sort((x, y) => y - x);
      worst = Math.min(worst, (hi + 0.05) / (lo + 0.05));
    }
    return Math.round(worst * 100) / 100;
  }, [shot, ink] as const);
}

test("the turned card's coloured lines, verified by the contact and its last days, read at 4.5:1 on the dark card in every theme", { tag: ["@feature:proofs.composer", "@feature:proofs.expiry", "@feature:app.theme"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("cid-ink-alice"), peer("cid-ink-bob")]);
  await injectNostrSigner(alice);
  await pair(alice, bob);
  const withBob = await chatId(alice);
  await go(alice, "#/identities");
  await alice.page.getByTestId("identities-new").click();
  const add = alice.page.getByTestId("add-identity");
  await add.getByTestId("add-identity-nostr").click();
  await choose(add.getByTestId("add-identity-validity"), "7");
  await add.getByTestId("add-identity-start").click();
  await expect(add).toHaveCount(0);
  await go(alice, withBob);
  await shareIdentity(alice, "Nostr");

  // Six and a half days on, it is in its last day: the back says so beside "verified by your contact".
  await alice.page.clock.setFixedTime(Date.now() + 6.5 * 86_400_000);
  const mine = await turnMine(alice, "Nostr");
  const lines = [mine.getByTestId("composer-identity-status"), mine.getByTestId("composer-identity-expiring")];
  await expect(lines[0]).toHaveText("Shared · verified by your contact");
  await expect(lines[1]).toContainText("Expires in 1 day");

  const failures: string[] = [];
  for (const colorTheme of ["classic", "cyan", "purple", "monochrome"]) {
    for (const scheme of ["dark", "light"]) {
      await theme(alice.page, scheme, colorTheme);
      for (const line of lines) {
        const ratio = await contrast(line);
        if (ratio < 4.5) failures.push(`${colorTheme} ${scheme} "${(await line.textContent())?.trim()}": ${ratio}:1 < 4.5:1`);
      }
    }
  }
  expect(failures, failures.join("\n")).toEqual([]);
});
