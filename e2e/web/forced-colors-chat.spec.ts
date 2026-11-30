import { writeFileSync } from "node:fs";
import type { Locator } from "@playwright/test";
import { chat, connect, expect, link, say, test } from "../support/fixtures";
import { keepsAnEdge } from "../support/forcedColors";
import { pair } from "../support/paired";

/**
 * Forced colors (Windows Contrast themes) replace a bubble's background with the page's, and that background was all
 * that drew it: the chat's wallpaper pattern ran under the words, and the bubble's tail kept the theme's colour on its
 * own. There a bubble keeps an edge in the theme's text colour, the wallpaper is plain and the tail is not drawn. Settings'
 * Text size preview draws its two messages the same way.
 */

/** A bubble's edge and tail, and the wallpaper's picture behind it. */
const drawn = (bubble: Locator) => bubble.evaluate((node) => {
  const style = getComputedStyle(node);
  const tail = node.querySelector(':scope > span:has(> svg path[class*="-bg"])');
  return {
    outline: style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth),
    outlineColor: style.outlineColor,
    tail: !!tail && getComputedStyle(tail).display !== "none",
    wallpaper: getComputedStyle(node.closest(".chat-wallpaper")!).backgroundImage,
  };
});

test("forced colors draw a message's bubble with an edge, on a plain wallpaper and without its tail", { tag: ["@feature:app.accessibility", "@feature:app.theme.bubbles"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("fc-chat-alice"), peer("fc-chat-bob")]);
  await pair(alice, bob);
  await say(bob, "see you at noon");
  await say(alice, "see you there");
  const theirs = chat(alice).locator("[data-message-bubble]").filter({ hasText: "see you at noon" });
  const mine = chat(alice).locator("[data-message-bubble]").filter({ hasText: "see you there" });
  await expect(theirs).toBeVisible();
  await expect(mine).toBeVisible();
  // No animation between two reads: a bubble read while it still grows in is not where it stays.
  await alice.page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  // The first pairing's scene sits above the messages and goes 1.8 s after the chat went live (CELEBRATE_MS). Going
  // between the first box and the last, it moved the bubble up by its height, which is the scene, not forced colors.
  await expect(alice.page.getByTestId("pairing-scene")).toHaveCount(0);

  // Normal colours: the bubble is its background, with its tail, on the patterned wallpaper; no edge.
  const before = await drawn(mine);
  expect(before.outline, "no edge in normal colours").toBe(0);
  expect(before.tail, "the tail in normal colours").toBe(true);
  expect(before.wallpaper).toContain("url(");
  const box = await mine.boundingBox();

  for (const scheme of ["dark", "light"] as const) {
    await alice.page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
    for (const [name, bubble] of [["mine", mine], ["theirs", theirs]] as const) {
      const look = await drawn(bubble);
      expect.soft(look.outline, `${name} (${scheme}): an edge`).toBeGreaterThanOrEqual(1);
      expect.soft(look.outlineColor, `${name} (${scheme}): an edge that shows`).not.toBe("rgba(0, 0, 0, 0)");
      expect.soft(look.tail, `${name} (${scheme}): no tail`).toBe(false);
      expect.soft(look.wallpaper, `${name} (${scheme}): a plain wallpaper`).toBe("none");
    }
    // Nothing moves.
    expect(await mine.boundingBox()).toEqual(box);
  }
});

/** The contrast (WCAG 2) of a found word's ink against its mark as drawn, over what is behind it. */
const markLook = (mark: Locator) => mark.evaluate((node) => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  type RGBA = [number, number, number, number];
  const parse = (css: string): RGBA => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0,0,0,0)";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top: RGBA, below: RGBA): RGBA => [0, 1, 2].map((i) => top[i] * top[3] + below[i] * (1 - top[3])).concat(1) as RGBA;
  const luminance = ([r, g, b]: RGBA) => {
    const channel = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  // What is behind it: every background from the page down to the mark's own, each over the one below.
  const chain: Element[] = [];
  for (let at: Element | null = node; at; at = at.parentElement) chain.unshift(at);
  const back = chain.reduce<RGBA>((below, at) => over(parse(getComputedStyle(at).backgroundColor), below), [255, 255, 255, 1]);
  const [hi, lo] = [luminance(parse(getComputedStyle(node).color)), luminance(back)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
});

/*
 * A chat search marks the words it found with a faint tint of the accent. Forced colors keep the tint's 25% (of the
 * system's Mark) but draw the words in MarkText: in a dark Contrast theme, black on a dark olive, about 2:1. There the
 * mark is the system's own, MarkText on a whole Mark.
 */
test("forced colors keep a chat search's found words readable, in a dark Contrast theme too", { tag: ["@feature:app.accessibility", "@feature:chat.search"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("fc-search-alice"), peer("fc-search-bob")]);
  await pair(alice, bob);
  await say(bob, "dinner at eight?");
  await say(alice, "yes, dinner at eight");
  await expect(chat(alice).getByText("dinner at eight?")).toBeVisible();
  await alice.page.getByTestId("chat-options").click();
  await alice.page.getByTestId("chat-search-open").click();
  await alice.page.getByTestId("chat-search-input").fill("dinner");
  await expect(alice.page.getByTestId("chat-search-count")).toHaveText("1 of 2");
  const marks = chat(alice).locator("[data-search-match]");
  await expect(marks).toHaveCount(2);
  for (const scheme of ["dark", "light"] as const) {
    await alice.page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
    for (const [name, mark] of [["theirs", marks.first()], ["mine", marks.last()]] as const) {
      expect.soft(await markLook(mark), `${name} (${scheme}): the found word against its mark`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test("forced colors keep an edge on a large file offer's Accept and Decline", { tag: ["@feature:app.accessibility", "@feature:files.large.offer"] }, async ({ peer }, testInfo) => {
  test.setTimeout(150_000);
  const [alice, bob] = await Promise.all([peer("fc-offer-alice"), peer("fc-offer-bob")]);
  await link(alice, bob);
  await connect(alice, bob);

  // Over the 25 MiB a receiver takes without asking, so Bob is asked. Each answer was drawn by its fill alone.
  const path = testInfo.outputPath("photos.zip");
  writeFileSync(path, Buffer.alloc(30 * 1024 * 1024, 7));
  await alice.page.getByTestId("file-input").setInputFiles(path);
  const offer = bob.page.getByTestId("file-offer");
  await expect(offer.getByTestId("file-accept")).toBeVisible({ timeout: 60_000 });
  await bob.page.emulateMedia({ colorScheme: "dark" });
  await keepsAnEdge(bob.page, offer.getByTestId("file-accept"), "the offer's Accept");
  await keepsAnEdge(bob.page, offer.getByTestId("file-decline"), "the offer's Decline");
  await bob.page.emulateMedia({ forcedColors: "active" });
  await offer.screenshot({ path: testInfo.outputPath("forced-file-offer.png") });
});

test("forced colors draw Settings' Text size preview's messages as bubbles with an edge", { tag: ["@feature:app.accessibility", "@feature:settings.text-size"] }, async ({ peer }) => {
  const { page } = await peer("fc-preview", { mobile: true, viewport: { width: 375, height: 812 } });
  await page.getByTestId("mobile-tab-settings").click();
  await page.getByTestId("settings-open-appearance").click();
  const preview = page.getByTestId("settings-text-size-preview");
  await preview.scrollIntoViewIfNeeded();
  const bubbles = preview.locator("p");
  await expect(bubbles).toHaveCount(2);
  const edges = () => bubbles.evaluateAll((nodes) => nodes.map((node) => {
    const style = getComputedStyle(node);
    return { outline: style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth), color: style.outlineColor };
  }));
  expect((await edges()).map((edge) => edge.outline), "no edge in normal colours").toEqual([0, 0]);
  const box = await bubbles.first().boundingBox();

  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
    for (const edge of await edges()) {
      expect.soft(edge.outline, `${scheme}: an edge`).toBeGreaterThanOrEqual(1);
      expect.soft(edge.color, `${scheme}: an edge that shows`).not.toBe("rgba(0, 0, 0, 0)");
    }
    await preview.screenshot({ path: test.info().outputPath(`preview-forced-${scheme}.png`) });
    expect(await bubbles.first().boundingBox()).toEqual(box);
  }
});

/** How far a control's fill as drawn stands from the page behind it (WCAG 2 contrast): 1 when it has none. */
const fillAgainstPage = (control: Locator) => control.evaluate((node) => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  type RGBA = [number, number, number, number];
  const parse = (css: string): RGBA => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0,0,0,0)";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top: RGBA, below: RGBA): RGBA => [0, 1, 2].map((i) => top[i] * top[3] + below[i] * (1 - top[3])).concat(1) as RGBA;
  const luminance = ([r, g, b]: RGBA) => {
    const channel = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const chain: Element[] = [];
  for (let at: Element | null = node.parentElement; at; at = at.parentElement) chain.unshift(at);
  const page = chain.reduce<RGBA>((below, at) => over(parse(getComputedStyle(at).backgroundColor), below), [255, 255, 255, 1]);
  const fill = over(parse(getComputedStyle(node).backgroundColor), page);
  const [hi, lo] = [luminance(fill), luminance(page)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
});

/*
 * My reaction under a message is marked by the accent's edge and tint (`aria-pressed`), and so is the quick bar's
 * chosen emoji. Forced colors replace both with the page's colours: mine looked like the contact's. There it is filled
 * with Highlight.
 */
test("forced colors still mark my reaction, under the message and in the quick bar", { tag: ["@feature:app.accessibility", "@feature:chat.reactions"] }, async ({ peer }) => {
  const [alice, bob] = await Promise.all([peer("fc-react-alice"), peer("fc-react-bob")]);
  await pair(alice, bob);
  await say(bob, "lunch at one?");
  await say(alice, "sounds good");
  const row = (text: string) => chat(alice).locator("[data-message-row]").filter({ hasText: text }).last();
  await expect(row("lunch at one?")).toBeVisible();
  // Alice reacts to Bob's message; Bob to hers.
  for (const [p, text, emoji] of [[alice, "lunch at one?", "👍"], [bob, "sounds good", "❤️"]] as const) {
    const target = chat(p).locator("[data-message-row]").filter({ hasText: text }).last();
    await target.hover();
    await target.getByTestId("message-react-action").click();
    await p.page.locator(`[data-testid="reaction-quick"][data-emoji="${emoji}"]`).click();
  }
  const mine = row("lunch at one?").getByTestId("reaction-chip");
  const theirs = row("sounds good").getByTestId("reaction-chip");
  await expect(mine).toHaveAttribute("aria-pressed", "true");
  await expect(theirs).toHaveAttribute("aria-pressed", "false", { timeout: 30_000 });
  await alice.page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  for (const scheme of ["dark", "light"] as const) {
    await alice.page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
    expect.soft(await fillAgainstPage(mine), `my chip (${scheme}): a fill that stands out`).toBeGreaterThanOrEqual(3);
    expect.soft(await fillAgainstPage(theirs), `the contact's chip (${scheme}): no fill`).toBe(1);
    // The keyboard's focus on it (a Highlight outline, as the fill) stands off the fill, or the two are one.
    await alice.page.keyboard.press("Shift");
    await mine.focus();
    expect.soft(await mine.evaluate((el) => el.matches(":focus-visible") && parseFloat(getComputedStyle(el).outlineOffset)), `my chip (${scheme}): its focus stands off the fill`).toBeGreaterThan(0);
  }
  // The quick bar on the message I reacted to: my emoji is the chosen one.
  await row("lunch at one?").hover();
  await row("lunch at one?").getByTestId("message-react-action").click();
  const chosen = alice.page.locator('[data-testid="reaction-quick"][aria-pressed="true"]');
  await expect(chosen).toHaveAttribute("data-emoji", "👍");
  for (const scheme of ["dark", "light"] as const) {
    await alice.page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
    expect.soft(await fillAgainstPage(chosen), `the quick bar's chosen emoji (${scheme}): a fill that stands out`).toBeGreaterThanOrEqual(3);
    await chosen.hover();
    expect.soft(await fillAgainstPage(chosen), `the quick bar's chosen emoji (${scheme}), hovered: the fill stays`).toBeGreaterThanOrEqual(3);
    await alice.page.keyboard.press("Shift");
    await chosen.focus();
    expect.soft(await chosen.evaluate((el) => el.matches(":focus-visible") && parseFloat(getComputedStyle(el).outlineOffset)), `the quick bar's chosen emoji (${scheme}): its focus stands off the fill`).toBeGreaterThan(0);
  }
});
