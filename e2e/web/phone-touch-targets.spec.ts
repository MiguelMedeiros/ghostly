import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { APP_URL, STORE_URL, serveStore, testStore } from "../support/appStore";
import { copiedBy } from "../support/clipboard";
import { composerRow } from "../support/composer";
import { chat, connect, expect, link, openProfilePage, say, test, type Peer } from "../support/fixtures";
import { pair } from "../support/paired";
import { smallTargets } from "../support/touchTargets";

/**
 * On a phone every control a thumb presses is at least 44 × 44 px where a tap lands, as the chat headers, the bottom
 * tabs and the chat rows are: the main screens at 375 px wide, measured control by control. The chat list's New, its
 * arrow and Join were 40 px tall (the arrow 24 px wide), a file's Accept, Decline, Pause, Resume and Cancel 20-24 px.
 */
test("on a phone every button, link and control on the main screens is a 44 px target", { tag: ["@feature:app.mobile-layout", "@feature:files.large.offer", "@feature:groups.community.create"] }, async ({ peer }, testInfo) => {
  test.setTimeout(5 * 60_000);
  const phone = { width: 375, height: 667 };
  const alice = await peer("alice", { mobile: true, viewport: phone });
  const { page } = alice;
  // Each control once, on the first screen it was seen: a message's ⋮ is on every screen of the chat.
  const small = new Map<string, string>();
  const measure = async (screen: string) => {
    for (const target of await smallTargets(page)) if (!small.has(target.name)) small.set(target.name, `${screen}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
  };

  await measure("chat list, empty");
  const tabs = page.getByTestId("mobile-tabs");
  await tabs.getByRole("button", { name: "Wallets" }).click();
  await expect(page.getByTestId("wallet")).toBeVisible();
  // A new profile's first-run card (no setup runs under test), its inline New with it: measured once it is there.
  await expect(page.getByTestId("wallet-first").getByTestId("wallet-first-new")).toBeVisible();
  await measure("wallet");
  await tabs.getByRole("button", { name: "Apps" }).click();
  await expect(page.getByTestId("apps-page")).toBeVisible();
  await measure("apps");
  await tabs.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await measure("settings");
  await page.goto("/#/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await measure("tasks");
  await page.goto("/#/");
  await expect(tabs).toBeVisible();

  // A group of one's own: its header and its empty chat.
  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  await page.getByTestId("new-group-name").fill("Phone targets");
  await page.getByTestId("new-group-create").click();
  await page.getByTestId("group-share-dialog").getByTestId("group-share-done").click();
  await expect(page.getByTestId("group-name")).toHaveText("Phone targets");
  await measure("group chat");
  await page.screenshot({ path: testInfo.outputPath("group-chat.png") });
  await page.getByTestId("chat-back").click();

  // A 1:1 chat with a message in it and a file over the 25 MiB a receiver takes without asking, each way.
  const bob = await peer("bob");
  await link(alice, bob);
  await connect(alice, bob);
  await say(bob, "hello on a small screen");
  await expect(chat(alice).getByText("hello on a small screen")).toBeVisible();
  await measure("1:1 chat");

  const offered = testInfo.outputPath("offered.bin");
  writeFileSync(offered, Buffer.alloc(26 * 1024 * 1024, 7));
  await bob.page.getByTestId("file-input").setInputFiles(offered);
  const incoming = page.getByTestId("file-bubble").filter({ hasText: "offered.bin" });
  await expect(incoming.getByTestId("file-accept")).toBeVisible({ timeout: 60_000 });
  await incoming.scrollIntoViewIfNeeded();
  await measure("file offer (Accept, Decline)");
  await page.screenshot({ path: testInfo.outputPath("file-offer.png") });
  await incoming.getByTestId("file-decline").click();

  const sent = testInfo.outputPath("sent.bin");
  writeFileSync(sent, Buffer.alloc(60 * 1024 * 1024, 7));
  await page.getByTestId("file-input").setInputFiles(sent);
  const outgoing = page.getByTestId("file-bubble").filter({ hasText: "sent.bin" });
  await expect(outgoing.getByTestId("file-cancel")).toBeVisible({ timeout: 60_000 });
  await outgoing.scrollIntoViewIfNeeded();
  await measure("file waiting for the contact (Cancel)");
  await bob.page.getByTestId("file-bubble").filter({ hasText: "sent.bin" }).getByTestId("file-accept").click({ timeout: 60_000 });
  await outgoing.getByTestId("file-pause").click({ timeout: 60_000 });
  await expect(outgoing.getByTestId("file-resume")).toBeVisible();
  await outgoing.scrollIntoViewIfNeeded();
  await measure("paused file (Resume, Cancel)");
  await page.screenshot({ path: testInfo.outputPath("paused-file.png") });
  await outgoing.getByTestId("file-cancel").click();

  await page.getByTestId("chat-back").click();
  await expect(tabs).toBeVisible();
  await measure("chat list");
  // With their words still, beside the logo.
  await expect(page.getByTestId("sidebar-new-chat")).toContainText("New");
  await expect(page.getByTestId("sidebar-new-chat").locator(".sidebar-action-label")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("chat-list-375.png") });

  // The narrowest phone: New, its arrow and Join, as tall and as wide, still fit beside the logo.
  await page.setViewportSize({ width: 320, height: 568 });
  await measure("chat list at 320 px");
  await page.screenshot({ path: testInfo.outputPath("chat-list-320.png") });
  const logo = (await page.getByTestId("app-brand").boundingBox())!;
  const actions = (await page.getByTestId("sidebar-chat-actions").boundingBox())!;
  expect(logo.x + logo.width + 8, "8 px between the logo and New").toBeLessThanOrEqual(actions.x);
  expect(actions.x + actions.width, "Join ends inside the screen").toBeLessThanOrEqual(320);

  expect([...small.values()], "controls under 44 × 44 px on a phone").toEqual([]);
});

/** The app in `language` (the setting a reload reads), back on the screen that was open. */
const speak = async ({ page }: Peer, language: string, dir: "ltr" | "rtl") => {
  await page.evaluate((language) => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
  }, language);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", dir);
};

/**
 * Controls inside a group member's messages and over the composer, which none of the screens above shows: the member's
 * name over their run took taps on 22 px of height and their picture beside it on 24 × 24, a contact's picture link's
 * Show picture on 20 px, a place's Show map and Open on 19 px. Bob writes a run of three (a line, a picture link, a
 * place), read by Alice on a 375 px phone. The picture has 40 px across
 * on a phone (10 px to the screen's side, 6 px to the bubble, whose long press it must not take): measured to that.
 */
test("on a phone a group member's name and picture, Show picture and a place's links are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:groups.member-colors", "@feature:chat.link-preview.render"] }, async ({ peer }, testInfo) => {
  test.setTimeout(6 * 60_000);
  const [alice, bob] = await Promise.all([peer("bubble-targets-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("bubble-targets-bob")]);
  await openProfilePage(bob.page);
  await bob.page.getByTestId("account-nickname").fill("Bob");
  await expect(bob.page.getByTestId("account-nickname")).toHaveValue("Bob");
  await bob.page.goBack();
  const { page } = alice;
  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  await page.getByTestId("new-group-name").fill("Bubble targets");
  await page.getByTestId("new-group-kind-mesh").click();
  await page.getByTestId("new-group-create").click();
  const share = page.getByTestId("group-share-dialog");
  await expect(share.getByTestId("group-link-url")).toHaveValue(/#\/join\/group1\//);
  const url = await share.getByTestId("group-link-url").inputValue();
  await share.getByTestId("group-share-done").click();
  await bob.page.goto(url);
  await expect(bob.page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 120_000 });
  await expect(page.getByTestId("group-members")).toContainText("1 of 1 reachable", { timeout: 150_000 });

  // One run of Bob's: his name over the first, his picture beside the last (the place).
  const list = page.locator("[data-message-list]");
  for (const text of ["Lunch here?", "https://cdn.example.com/photos/table.png", "geo:38.6936,-9.2057"]) {
    await say(bob, text);
    await expect(list.locator("[data-message-row][data-sender=peer]").filter({ hasText: text.startsWith("geo:") ? "38.69" : text.startsWith("https:") ? "cdn.example.com" : text })).toBeVisible({ timeout: 60_000 });
  }
  await expect(list.getByTestId("image-reveal")).toBeVisible();
  await expect(list.getByTestId("location-show-map")).toBeVisible();
  await expect(list.getByTestId("sender-avatar")).toHaveCount(1);
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity));

  const small: string[] = [];
  const measure = async (place: string, control: Locator, min = 44) => {
    await control.evaluate((el) => { el.scrollIntoView({ block: "center" }); el.setAttribute("data-measured", ""); });
    for (const target of await smallTargets(page, min, "[data-measured]")) small.push(`${place}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
    await control.evaluate((el) => el.removeAttribute("data-measured"));
  };
  await measure("the member's name", list.getByTestId("message-nick-open"));
  await measure("the member's picture", list.getByTestId("sender-avatar"), 40);
  await measure("Show picture", list.getByTestId("image-reveal"));
  await measure("Show map", list.getByTestId("location-show-map"));
  await measure("Open in maps", list.getByTestId("location-open"));
  // The picture's area stops at the bubble: a tap 1 px inside the bubble's edge, level with the picture, is the bubble's.
  const edge = await list.getByTestId("sender-avatar").evaluate((avatar) => {
    const row = avatar.closest("[data-message-row]")!, bubble = row.querySelector("[data-message-bubble]")!.getBoundingClientRect(), box = avatar.getBoundingClientRect();
    const hit = document.elementFromPoint(bubble.left + 1, box.top + box.height / 2);
    return !!hit && !avatar.contains(hit) && hit !== avatar;
  });
  expect(edge, "the bubble's edge beside the picture is the bubble's").toBe(true);
  await page.screenshot({ path: testInfo.outputPath("group-bubble-targets.png") });

  expect(small, "controls inside a member's bubbles under 44 × 44 px on a phone (the picture 40)").toEqual([]);
});

/**
 * A phone on its side (874 × 402) is 768 px wide or more, as a tablet is: two panes, and the chat list's header is the
 * desktop's. Its logo, New, New's arrow, Join and the fold toggle took taps on 40 px there (the arrow 24 px wide), the
 * phone's 44 px rules being for a screen under 768 px only. In English and in Arabic (New's arrow then on the left).
 */
test("on a phone on its side the chat list's logo, New, its arrow, Join and fold toggle are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  const alice = await peer("side-list-header", { mobile: true, viewport: { width: 874, height: 402 } });
  const { page } = alice;
  const small: string[] = [];
  for (const [language, dir] of [["en", "ltr"], ["ar", "rtl"]] as const) {
    if (language !== "en") await speak(alice, language, dir);
    await expect(page.getByTestId("chat-list-toggle")).toBeVisible();
    const header = page.locator(".sidebar-header");
    for (const target of await smallTargets(page, 44, ".sidebar-header a[href], .sidebar-header button")) small.push(`${language}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
    expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth), `${language}: the header's controls fit in it`).toBeLessThanOrEqual(0);
    await page.screenshot({ path: testInfo.outputPath(`list-header-874-${language}.png`) });
  }
  expect(small, "the chat list header's controls under 44 × 44 px on a phone on its side").toEqual([]);
});

/**
 * The narrowest phone (320 × 568): the composer's + and smiley were 36 px wide, to leave the message more room, and the
 * chat's Back 36 px, to leave the name more. They are 44 px targets as everywhere else, and the message field is still
 * wide enough to write in, in English and in Arabic.
 */
test("on a 320 px phone the chat's Back and the composer's + and smiley are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  test.setTimeout(3 * 60_000);
  const [alice, bob] = await Promise.all([peer("narrow-chat-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("narrow-chat-bob")]);
  await pair(alice, bob);
  const { page } = alice;
  await page.setViewportSize({ width: 320, height: 568 });
  const small: string[] = [];
  for (const [language, dir] of [["en", "ltr"], ["ar", "rtl"]] as const) {
    await speak(alice, language, dir);
    const field = page.locator(".composer-textarea");
    await expect(field).toBeVisible();
    // The chat's rows slide in after the reload: measured where they come to rest.
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity));
    for (const target of await smallTargets(page)) small.push(`${language}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
    await page.screenshot({ path: testInfo.outputPath(`chat-320-${language}.png`) });
    const width = (await field.boundingBox())!.width;
    testInfo.annotations.push({ type: "message field", description: `${language}: ${width} px wide at 320 px` });
    expect(width, `${language}: the message field keeps room to write in`).toBeGreaterThanOrEqual(150);
  }
  expect(small, "controls under 44 × 44 px on a 320 px phone").toEqual([]);
});

/**
 * A group's link turned off, on a phone: the admin's Turn on the link, in the Share dialog and in the members panel, was
 * 36 px tall, while Share, Copy, New link and Turn off beside it are 44 px targets.
 */
test("on a phone a group link's Turn on is a 44 px target", { tag: ["@feature:app.mobile-layout", "@feature:groups.link.share"] }, async ({ peer }, testInfo) => {
  test.setTimeout(3 * 60_000);
  const { page } = await peer("link-off-targets", { mobile: true, viewport: { width: 375, height: 667 } });
  const small: string[] = [];
  const measure = async (screen: string) => {
    for (const target of await smallTargets(page)) small.push(`${screen}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
  };
  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  await page.getByTestId("new-group-name").fill("Link off");
  await page.getByTestId("new-group-create").click();
  const share = page.getByTestId("group-share-dialog");
  await measure("Share dialog, link on");
  await share.getByTestId("group-link-disable").click();
  await page.getByTestId("group-link-ask-confirm").click();
  await expect(share.getByTestId("group-link")).toHaveAttribute("data-state", "off");
  await expect(share.getByTestId("group-link-enable")).toBeVisible();
  await measure("Share dialog, link off");
  await page.screenshot({ path: testInfo.outputPath("share-link-off.png") });
  await share.getByTestId("group-share-done").click();
  await page.getByTestId("group-members").click();
  const members = page.getByTestId("group-members-dialog");
  await expect(members.getByTestId("group-link-enable")).toBeVisible();
  await measure("members panel, link off");
  await page.screenshot({ path: testInfo.outputPath("members-link-off.png") });
  expect(small, "controls under 44 × 44 px on a phone").toEqual([]);
});

/**
 * A system line long enough to wrap (the contact's "joined the chat", in Japanese at 375 px: "<key> がチャットに参加しました")
 * took the row's whole width, which put its ⋮ against the screen's edge: the edge cut where a tap lands on it to 33 px
 * wide. A system row keeps the room the ⋮'s hit area takes, on both sides: in Arabic the ⋮ is on the left.
 */
test.describe("on a phone a system line that wraps", () => {
  /**
   * The contact's joined line (not mine) wraps, and its ⋮ is inside the screen and a 44 px target where a tap lands. How
   * wide the line is depends on the machine's fonts (GitHub's runner has no Japanese one and draws narrower boxes): the
   * screen narrows 20 px at a time, down to 280, until the line takes two lines.
   */
  const checkJoined = async ({ page }: Peer, mine: string, language: string) => {
    const line = page.getByTestId("join-line").filter({ hasNotText: mine });
    await expect(line).toHaveCount(1, { timeout: 30_000 });
    const row = page.locator("[data-message-row]").filter({ has: line });
    const options = row.getByTestId("message-options");
    const { width: start, height } = page.viewportSize()!;
    let vw = start;
    for (;;) {
      await row.scrollIntoViewIfNeeded();
      // Two lines of text: otherwise the line has room to spare and this proves nothing.
      if ((await line.boundingBox())!.height > 36) break;
      expect(vw - 20, `${language}: the contact's joined line wraps from ${start} down to 280 px`).toBeGreaterThanOrEqual(280);
      vw -= 20;
      await page.setViewportSize({ width: vw, height });
    }
    const label = `${language} at ${vw} px`;
    const box = (await options.boundingBox())!;
    expect(box.x, `${label}: the ⋮ starts inside the screen`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${label}: the ⋮ ends inside the screen`).toBeLessThanOrEqual(vw);
    const small = (await smallTargets(page)).filter((target) => target.name.includes("message-options"));
    expect(small.map((t) => `${t.name} ${t.width}×${t.height} (${t.stops})`), `${label}: a system line's ⋮ under 44 × 44 px`).toEqual([]);
  };

  test("keeps its ⋮ a 44 px target inside the screen, in Japanese and in Arabic", { tag: ["@feature:app.mobile-layout", "@feature:app.i18n", "@feature:chat.paired.join-notice"] }, async ({ peer }, testInfo) => {
    test.setTimeout(3 * 60_000);
    const alice = await peer("alice", { mobile: true, viewport: { width: 375, height: 667 } });
    const bob = await peer("bob");
    await link(alice, bob);
    await connect(alice, bob);

    await speak(alice, "ja", "ltr");
    await checkJoined(alice, "あなたがチャットに参加しました", "ja");
    await alice.page.screenshot({ path: testInfo.outputPath("joined-ja-375.png") });

    // Arabic's line is shorter: it wraps on the narrowest phone, with the ⋮ at the left edge.
    await alice.page.setViewportSize({ width: 320, height: 568 });
    await speak(alice, "ar", "rtl");
    await checkJoined(alice, "انضممت إلى المحادثة", "ar");
    await alice.page.screenshot({ path: testInfo.outputPath("joined-ar-320.png") });

    await speak(alice, "en", "ltr");
    await alice.page.screenshot({ path: testInfo.outputPath("joined-en-320.png") });
  });
});

/**
 * What a message's ⋮ opens shows only once it is chosen, so the screens above never reach it: the Delete question's
 * Cancel and Delete were 40 px tall, the reply and edit bars' × 36 px wide, the pinned message 42 px tall, the details'
 * × 28 px and its Copy as JSON 26 px tall, the select bar's Cancel 34 px and its Forward 41 px tall, the Forward dialog's
 * Cancel and Send 41 px tall. The details' copy values stay 24 px tall rows in a dense list, so only its × and Copy as
 * JSON are measured there. In the bubble itself, a long key's Show all and Copy and a code block's Copy were 20 px tall
 * (Copy 26 px wide); a spoiler and a written time sit inside a sentence, as a link in text does, and are left out.
 */
test("on a phone a message's Delete question, reply and edit bars, pin, details, select bar and Forward are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:chat.paired.delete-message", "@feature:chat.replies", "@feature:chat.edit", "@feature:chat.pins", "@feature:chat.paired.message-details", "@feature:chat.forward", "@feature:chat.link-preview.compose"] }, async ({ peer }, testInfo) => {
  test.setTimeout(4 * 60_000);
  const alice = await peer("alice", { mobile: true, viewport: { width: 375, height: 667 } });
  const bob = await peer("bob");
  await link(alice, bob);
  await connect(alice, bob);
  await say(bob, "theirs on a small screen");
  await say(alice, "mine on a small screen");
  await expect(chat(alice).getByText("theirs on a small screen")).toBeVisible();
  const { page } = alice;
  const small: string[] = [];
  const measure = async (state: string, controls?: string) => {
    for (const target of await smallTargets(page, 44, controls)) small.push(`${state}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
    await page.screenshot({ path: testInfo.outputPath(`${state.replace(/\W+/g, "-")}.png`) });
  };
  const choose = async (text: string, item: string) => {
    await chat(alice).locator("[data-message-row]").filter({ hasText: text }).last().getByTestId("message-options").click();
    await page.getByTestId("message-menu").getByTestId(item).click();
  };

  await choose("theirs on a small screen", "message-delete");
  await expect(page.getByTestId("message-delete-confirm")).toBeVisible();
  await measure("Delete question", "[data-testid=message-delete-menu] button");
  await page.keyboard.press("Escape");

  await choose("theirs on a small screen", "message-reply");
  await expect(page.getByTestId("composer-reply")).toBeVisible();
  await measure("reply bar", "[data-testid=composer-reply-cancel]");
  await page.getByTestId("composer-reply-cancel").click();

  await choose("mine on a small screen", "message-edit");
  await expect(page.getByTestId("composer-edit")).toBeVisible();
  await measure("edit bar", "[data-testid=composer-edit-cancel]");
  await page.getByTestId("composer-edit-cancel").click();

  await choose("theirs on a small screen", "message-pin");
  await expect(page.getByTestId("pinned-bar")).toBeVisible();
  await measure("pinned bar", "[data-testid=pinned-bar] button");

  await choose("theirs on a small screen", "message-details");
  await expect(page.getByTestId("message-details")).toHaveAttribute("data-loaded", "yes");
  await measure("details", "[data-testid=message-details-close], [data-testid=message-details-copy-all]");
  await page.getByTestId("message-details-close").click();
  await expect(page.getByTestId("message-details")).toHaveCount(0);

  await choose("theirs on a small screen", "message-select-start");
  await expect(page.getByTestId("select-forward")).toBeEnabled();
  await measure("select bar", "[data-testid=select-bar] button");

  await page.getByTestId("select-forward").click();
  await page.getByTestId("forward-target").first().click();
  await expect(page.getByTestId("forward-send")).toBeEnabled();
  await measure("Forward dialog", "[data-testid=forward-dialog] button");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // In the message itself: a long key's Show all and Copy, a code block's Copy (20 px tall, Copy 26 px wide). The key has
  // a line under it: on a message's last line the time beside its end stays on top of Copy's lower edge (a message of
  // mine has its delivery mark there, a control of its own).
  await say(bob, `key ${"Zm9vYmFy".repeat(16)}\nfrom the Mac`);
  await say(bob, "```js\nconst a = 1;\n```");
  await expect(chat(alice).getByTestId("rich-codeblock")).toBeVisible();
  await measure("long key and code block", "[data-testid=rich-blob-toggle], [data-testid=rich-blob-copy], [data-testid=rich-codeblock-copy]");

  // A link typed in the composer: its preview's × was 36 px across. The page is answered here (no public network).
  await page.route("https://news.example.org/**", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", headers: { "access-control-allow-origin": "*" }, body: "<!doctype html><html><head><meta property=\"og:title\" content=\"A story\"></head><body></body></html>" }));
  await page.locator("textarea").fill("look https://news.example.org/story");
  await expect(page.getByTestId("composer-link-preview")).toBeVisible();
  await measure("composer link preview", "[data-testid=link-preview-remove]");

  expect(small, "a message's controls under 44 × 44 px on a phone").toEqual([]);
});

/**
 * A key's line right above a code block, in one message: on a phone the code block's Copy took a tap 46 px tall,
 * centred on it, which reached 10 px above the block and over the lower part of the key's Copy and Show all (and, at
 * Huge text, of a link at the end of the line above). A tap 4 px above the bottom of the key's Copy copied the code.
 * The code block's hit area starts at the block's top edge and grows down. In the contact's message and in one of mine,
 * in English, in Arabic and at Huge text: every point of the key's Copy is that Copy, none of Show all is the code
 * block's, a tap near the bottom of the key's Copy copies the key, and the code block's Copy is a 44 px target that
 * takes no tap above its block.
 */
test.describe("on a phone a code block right under a key's line", () => {
  /** The points of `control`'s box, on a 2 px grid, where a tap lands on something else: `x,y → what` (from its corner). */
  const taken = (control: Locator) => control.evaluate((el) => {
    const box = el.getBoundingClientRect(), out: string[] = [];
    for (let y = box.top + 0.5; y < box.bottom; y += 2) {
      for (let x = box.left + 0.5; x < box.right; x += 2) {
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === el || el.contains(hit))) continue;
        const name = !hit ? "nothing" : hit instanceof HTMLElement && hit.dataset.testid ? hit.dataset.testid : hit.tagName.toLowerCase();
        out.push(`${Math.floor(x - box.left)},${Math.floor(y - box.top)} → ${name}`);
      }
    }
    return out;
  });

  /** The points over the 14 px above `block`, across its Copy and 12 px past each side, where a tap lands on that Copy. */
  const aboveTakenByCopy = (block: Locator) => block.evaluate((el) => {
    const copy = el.querySelector("[data-testid=rich-codeblock-copy]")!;
    const top = el.getBoundingClientRect().top, box = copy.getBoundingClientRect(), out: string[] = [];
    for (let y = top - 14; y < top; y += 1) {
      for (let x = box.left - 12; x <= box.right + 12; x += 2) {
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === copy || copy.contains(hit))) out.push(`${Math.floor(x - box.left)},${Math.floor(y - top)}`);
      }
    }
    return out;
  });

  test("leaves the key's Copy all of its box, and a tap near its bottom copies the key", { tag: ["@feature:app.mobile-layout", "@feature:chat.rich.code", "@feature:chat.rich.blob", "@feature:app.i18n", "@feature:settings.text-size"] }, async ({ peer }, testInfo) => {
    test.setTimeout(4 * 60_000);
    const [alice, bob] = await Promise.all([peer("code-under-key-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("code-under-key-bob")]);
    await pair(alice, bob);
    const { page } = alice;
    // 96 characters of base64: one line with its Show all and Copy, the code block on the very next line.
    const messages = [
      { whose: "theirs", key: "Zm9vYmFy".repeat(12), code: "const b = 2;", from: bob },
      { whose: "mine", key: "cXV4cXV1".repeat(12), code: "const c = 3;", from: alice },
    ] as const;
    for (const { key, code, from } of messages) await say(from, `key ${key}\n\`\`\`js\n${code}\n\`\`\``);
    const problems: string[] = [];

    const check = async (place: string) => {
      // The chat's rows slide in after a reload: measured where they come to rest.
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity));
      for (const { whose, key, code } of messages) {
        const label = `${place}, ${whose}`;
        const bubble = chat(alice).locator("[data-message-bubble]").filter({ hasText: code }).last();
        const block = bubble.getByTestId("rich-codeblock"), copy = bubble.getByTestId("rich-blob-copy");
        await expect(block).toBeVisible();
        await expect(copy).toBeVisible();
        await bubble.evaluate((el) => el.scrollIntoView({ block: "center" }));

        for (const point of await taken(copy)) problems.push(`${label}: the key's Copy at ${point}`);
        // Show all's own edge beside Copy is Copy's (its 46 px hit area, sideways): only the code block's points count.
        for (const point of await taken(bubble.getByTestId("rich-blob-toggle"))) if (point.endsWith("rich-codeblock-copy")) problems.push(`${label}: the key's Show all at ${point}`);
        for (const point of await aboveTakenByCopy(block)) problems.push(`${label}: the code block's Copy takes a tap above its block at ${point}`);
        const codeCopy = block.getByTestId("rich-codeblock-copy");
        await codeCopy.evaluate((el) => el.setAttribute("data-measured", ""));
        for (const target of await smallTargets(page, 44, "[data-measured]")) problems.push(`${label}: the code block's ${target.name} ${target.width}×${target.height} (${target.stops})`);
        await codeCopy.evaluate((el) => el.removeAttribute("data-measured"));
        await page.screenshot({ path: testInfo.outputPath(`code-under-key-${place.replace(/\W+/g, "-")}-${whose}.png`) });

        // A thumb near the bottom of the key's Copy: the key, not the code.
        const box = (await copy.boundingBox())!;
        const copied = await copiedBy(page, () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 3));
        if (copied !== key) problems.push(`${label}: a tap 3 px above the bottom of the key's Copy copied ${JSON.stringify(copied.slice(0, 24))}`);
      }
    };

    await check("English");
    await speak(alice, "ar", "rtl");
    await check("Arabic");
    await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "en", textSize: "huge" }));
    });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--chat-text-scale"))).toBe("1.5");
    await check("English at Huge text");

    expect(problems, "taps the code block's Copy takes from the key's line above it, or short of 44 px").toEqual([]);
  });
});

test.describe("the voice recorder on a phone", () => {
  /**
   * The hands-free recorder's bar shows only while it records, so the screens above never reach it: its bin, Pause /
   * Resume and the preview's Play were 36 × 36 px, the Discard question's Keep and Discard 34 px tall. Chromium's fake
   * microphone (the web project's launch flags) records; the mic is started from the keyboard, which always records
   * hands-free (a tap of a finger on it only shows how it works).
   */
  test("its bin, Pause, Resume, the preview's Play and the Discard question's Keep and Discard are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:files.voice.record"] }, async ({ peer }, testInfo) => {
    test.setTimeout(3 * 60_000);
    const [alice, bob] = await Promise.all([peer("voice-phone-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("voice-phone-bob")]);
    await pair(alice, bob);
    const { page } = alice;
    const bar = page.getByTestId("voice-bar");
    const small = new Map<string, string>();
    const measure = async (screen: string) => {
      for (const target of await smallTargets(page)) if (!small.has(target.name)) small.set(target.name, `${screen}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
    };

    const mic = page.getByTestId("voice-record");
    await expect(mic).not.toHaveAttribute("aria-disabled");
    await mic.focus();
    await page.keyboard.press("Enter");
    await expect(bar).toHaveAttribute("data-mode", "locked");
    await expect(bar).toHaveAttribute("data-phase", "recording");
    await expect(page.getByTestId("voice-delete")).toBeVisible();
    // Past the 3 s after which Esc asks before it throws the recording away.
    await page.waitForTimeout(4_000);
    await measure("recording (bin, Pause)");
    await page.screenshot({ path: testInfo.outputPath("voice-recording.png") });

    await page.getByTestId("voice-pause").click();
    await expect(bar).toHaveAttribute("data-phase", "paused");
    await expect(page.getByTestId("voice-preview")).toBeVisible();
    await measure("paused (bin, preview Play, Resume)");
    await page.screenshot({ path: testInfo.outputPath("voice-paused.png") });

    await page.getByTestId("voice-pause").click();
    await expect(bar).toHaveAttribute("data-phase", "recording");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("voice-confirm")).toBeVisible();
    await measure("Discard? (Keep, Discard)");
    await page.screenshot({ path: testInfo.outputPath("voice-discard-question.png") });
    for (const id of ["voice-confirm-keep", "voice-confirm-discard"]) {
      const box = (await page.getByTestId(id).boundingBox())!;
      expect(box.height, `${id} drawn as before, inside the bar`).toBeLessThan(44);
    }
    await page.getByTestId("voice-confirm-discard").click();
    await expect(bar).toHaveCount(0);

    expect([...small.values()], "controls under 44 × 44 px on a phone").toEqual([]);
  });
});

test.describe("a voice message on a phone", () => {
  /** Ghostly's own Offline switch, on the Services page, then back to the chat (large-files.spec.ts). */
  const setOnline = async ({ page }: Peer, online: boolean) => {
    await page.getByTestId("account-services").click();
    const toggle = page.getByTestId("online-toggle");
    if ((await toggle.getAttribute("aria-checked")) !== String(online)) await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", String(online));
    await page.goBack();
    await expect(page.getByPlaceholder("Message…")).toBeVisible();
  };

  /** Drops what a page sends its contacts over WebRTC, until it restarts (large-files.spec.ts holds them instead). */
  const dropSends = ({ page }: Peer) => page.evaluate(() => {
    RTCDataChannel.prototype.send = () => {};
  });

  /**
   * The speed pill shows only while a note plays or waits mid-way, and a sent note's round Resend only once it stopped
   * on its way, so the screens above reach neither: the pill took taps on 42 × 26 px, the Resend on 37 × 36. Bob's note
   * is played and paused. Alice's is offered while nothing she sends reaches Bob, Bob goes offline and her app restarts
   * with it unsent: stuck since the start, it offers Send again.
   */
  test("the speed pill and a sent note's Resend are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:files.voice.play", "@feature:files.large.resend"] }, async ({ peer }, testInfo) => {
    test.setTimeout(4 * 60_000);
    const [alice, bob] = await Promise.all([peer("voice-note-phone-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("voice-note-phone-bob")]);
    await pair(alice, bob);
    const { page } = alice;
    const small = new Map<string, string>();
    const measure = async (screen: string) => {
      for (const target of await smallTargets(page)) if (!small.has(target.name)) small.set(target.name, `${screen}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
    };
    /** Hands-free from the keyboard (the recorder's test above), sent after `ms`. */
    const record = async (who: Peer, ms: number) => {
      const mic = who.page.getByTestId("voice-record");
      await expect(mic).not.toHaveAttribute("aria-disabled");
      await mic.focus();
      await who.page.keyboard.press("Enter");
      await expect(who.page.getByTestId("voice-bar")).toHaveAttribute("data-phase", "recording");
      await who.page.waitForTimeout(ms);
      await who.page.getByTestId("voice-send").click();
      await expect(who.page.getByTestId("voice-bar")).toHaveCount(0);
    };

    await record(bob, 4_000);
    const received = chat(alice).getByTestId("voice-bubble").last();
    await expect(received.getByTestId("voice-play")).toBeEnabled({ timeout: 30_000 });
    await received.getByTestId("voice-play").click();
    await expect(received).toHaveAttribute("data-state", "playing");
    await received.getByTestId("voice-play").click();
    await expect(received).toHaveAttribute("data-state", "paused");
    await expect(received.getByTestId("voice-speed")).toBeVisible();
    // In the middle of the list (or at its bottom, if it is short), as the audio file's below.
    await received.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await measure("a received note paused mid-way (Play, speed)");
    await page.screenshot({ path: testInfo.outputPath("voice-note-paused.png") });

    await dropSends(alice);
    await record(alice, 2_000);
    const sent = chat(alice).getByTestId("voice-bubble").last();
    await expect(sent).toHaveAttribute("data-voice-sender", "me");
    await setOnline(bob, false);
    await page.reload();
    const resend = sent.locator("[data-testid=voice-resend], [data-testid=voice-retry]");
    await expect(resend).toBeVisible({ timeout: 30_000 });
    await sent.scrollIntoViewIfNeeded();
    await measure("a sent note stuck on its way (Resend)");
    await page.screenshot({ path: testInfo.outputPath("voice-note-resend.png") });

    expect([...small.values()], "controls under 44 × 44 px on a phone").toEqual([]);
  });
});

/**
 * An audio file (not a voice note) in the chat, which none of the screens above shows: its Play took taps on 36 × 36 px
 * and its Save on 32 × 32, beside a voice note's Play on 44; its seek bar, a range input no button selector finds, on
 * 12 px tall. Bob's file is played and paused, so the speed pill shows too.
 */
test("on a phone a received audio file's Play, seek bar, speed pill and Save are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:files.audio.play"] }, async ({ peer }, testInfo) => {
  test.setTimeout(3 * 60_000);
  const [alice, bob] = await Promise.all([peer("audio-phone-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("audio-phone-bob")]);
  await pair(alice, bob);
  const { page } = alice;

  await bob.page.getByTestId("file-input").setInputFiles(fileURLToPath(new URL("../support/audio-fixtures/ghost-tune.mp3", import.meta.url)));
  const received = chat(alice).getByTestId("audio-bubble").last();
  await expect(received.getByTestId("audio-play")).toBeEnabled({ timeout: 30_000 });
  await received.getByTestId("audio-play").click();
  await expect(received).toHaveAttribute("data-state", "playing");
  await received.getByTestId("audio-play").click();
  await expect(received).toHaveAttribute("data-state", "paused");
  await expect(received.getByTestId("voice-speed")).toBeVisible();
  await expect(received.getByTestId("audio-save")).toBeVisible();
  // In the middle of the list (or at its bottom, if it is short). A click on a bubble still sliding in is retried with
  // the button scrolled to the list's bottom edge: the bubble is in view then, so scrollIntoViewIfNeeded left it there,
  // and the pill's touch area reaching below it was measured cut by the composer.
  await received.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: testInfo.outputPath("audio-file-paused.png") });

  const small = (await smallTargets(page, 44, "button, a[href], [role=button], input[type=range]")).filter((target) => /audio-|voice-speed/.test(target.name)).map((target) => `${target.name} ${target.width}×${target.height} (${target.stops})`);
  expect(small, "an audio file's controls under 44 × 44 px on a phone").toEqual([]);
});

/** A video in the chat, which no screen above shows either: its round Save in the corner took taps on 32 × 32 px. */
test("on a phone a received video's Play and Save are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:files.video.play"] }, async ({ peer }, testInfo) => {
  test.setTimeout(3 * 60_000);
  const [alice, bob] = await Promise.all([peer("video-phone-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("video-phone-bob")]);
  await pair(alice, bob);
  const { page } = alice;

  await bob.page.getByTestId("file-input").setInputFiles(fileURLToPath(new URL("../support/video-fixtures/ghosts-h264.mp4", import.meta.url)));
  const received = chat(alice).getByTestId("video-bubble").last();
  await expect(received.getByTestId("video-save")).toBeVisible({ timeout: 30_000 });
  await received.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("video-received.png") });

  const small = (await smallTargets(page)).filter((target) => /video-/.test(target.name)).map((target) => `${target.name} ${target.width}×${target.height} (${target.stops})`);
  expect(small, "a video's controls under 44 × 44 px on a phone").toEqual([]);
});

/**
 * An audio file and a video this device can't play: the Download at the end of the red line took taps on one line of
 * text, about 16 px, and only as wide as the word (下载 about 24 px, تنزيل 30). Alice's browser says it plays neither
 * (canPlayType), in English, Arabic and Chinese.
 */
test("on a phone the Download after \"can't play\" under an audio file and a video is a 44 px target", { tag: ["@feature:app.mobile-layout", "@feature:files.audio.play", "@feature:files.video.play", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  test.setTimeout(4 * 60_000);
  const [alice, bob] = await Promise.all([peer("cant-play-phone-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("cant-play-phone-bob")]);
  await alice.page.addInitScript(() => { HTMLMediaElement.prototype.canPlayType = () => ""; });
  await alice.page.reload();
  await pair(alice, bob);
  const { page } = alice;

  await bob.page.getByTestId("file-input").setInputFiles(fileURLToPath(new URL("../support/audio-fixtures/ghost-tune.mp3", import.meta.url)));
  await expect(chat(alice).getByTestId("audio-download")).toBeVisible({ timeout: 30_000 });
  await bob.page.getByTestId("file-input").setInputFiles(fileURLToPath(new URL("../support/video-fixtures/ghosts-h264.mp4", import.meta.url)));
  await expect(chat(alice).getByTestId("video-download")).toBeVisible({ timeout: 30_000 });

  const small: string[] = [];
  for (const [language, dir] of [["en", "ltr"], ["ar", "rtl"], ["zh", "ltr"]] as const) {
    if (language !== "en") await speak(alice, language, dir);
    for (const id of ["audio-download", "video-download"]) {
      const download = chat(alice).getByTestId(id).last();
      await expect(download).toBeVisible({ timeout: 30_000 });
      await download.evaluate((el) => { el.scrollIntoView({ block: "center" }); el.setAttribute("data-measured", ""); });
      for (const target of await smallTargets(page, 44, "[data-measured]")) small.push(`${language}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      await download.evaluate((el) => el.removeAttribute("data-measured"));
      await page.screenshot({ path: testInfo.outputPath(`${id}-${language}.png`) });
    }
  }
  expect(small, "Download after \"can't play\" under 44 × 44 px on a phone").toEqual([]);
});

/**
 * Settings' on/off switches, in every section and on the Profile page, on a phone: 48 × 24 px drawn, and a tap landed on
 * 64 × 40 px of it, short of the 44 the rest of the app gives a thumb.
 */
test("on a phone every on/off switch in Settings and Profile is a 44 px target", { tag: ["@feature:app.mobile-layout", "@feature:settings.sections"] }, async ({ peer }) => {
  const { page } = await peer("switches", { mobile: true, viewport: { width: 375, height: 667 } });
  const small: string[] = [];
  let switches = 0;
  for (const place of ["settings/profile", "settings/appearance", "settings/notifications", "settings/media", "settings/privacy", "settings/network", "settings/storage", "settings/about", "profile"]) {
    await page.goto(`/#/${place}`);
    await expect(page.locator("header.page-header").first()).toBeVisible();
    // Each switch in view in turn: where a tap lands is measured on screen only.
    for (const toggle of await page.getByRole("switch").all()) {
      if (!(await toggle.isVisible())) continue;
      await toggle.scrollIntoViewIfNeeded();
      await toggle.evaluate((el) => el.setAttribute("data-measured", ""));
      for (const target of await smallTargets(page, 44, "[data-measured]")) small.push(`${place}: ${target.name} ${target.width}×${target.height}`);
      await toggle.evaluate((el) => el.removeAttribute("data-measured"));
      switches++;
    }
  }
  expect(switches, "switches seen").toBeGreaterThan(10);
  expect(small, "switches under 44 × 44 px on a phone").toEqual([]);
});

/**
 * Send files (files pasted, dropped or shared into a chat) only opens on a paste, so the walk above never reaches it:
 * each file's × was 28 × 28 px and Cancel / Send 40 px tall. A picture and three files pasted into a chat, measured
 * upright and on its side; the × of two tiles side by side must not reach over each other either.
 */
test.describe("on a phone, Send files", () => {
  /** A picture and `others` more files, pasted into the message field at once. */
  const pasteFiles = (page: Page, others: number) => page.evaluate(async (others) => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 1200;
    canvas.getContext("2d")!.fillRect(0, 0, 900, 1200);
    const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!), "image/png"));
    const data = new DataTransfer();
    data.items.add(new File([blob], "IMG_0042.png", { type: "image/png" }));
    for (let i = 1; i <= others; i++) data.items.add(new File([new Uint8Array(100 * i)], `notes-${i}.txt`, { type: "text/plain" }));
    document.querySelector("textarea")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, others);

  /** Where a tap lands on each × of the sheet, as a box 44 px wide grown around it would be: their overlaps, in px². */
  const removersOverlap = (page: Page) => page.getByTestId("attachment-list").evaluate((list) => {
    const boxes = [...list.querySelectorAll<HTMLElement>("button[aria-label^='Remove ']")].map((button) => {
      const box = button.getBoundingClientRect(), [cx, cy] = [box.left + box.width / 2, box.top + box.height / 2];
      return { left: cx - 22, right: cx + 22, top: cy - 22, bottom: cy + 22 };
    });
    let worst = 0;
    for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
      worst = Math.max(worst, Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)));
    }
    return Math.round(worst);
  });

  for (const screen of [{ name: "upright", width: 375, height: 667 }, { name: "on its side", width: 667, height: 375 }]) {
    test(`${screen.name} (${screen.width} × ${screen.height}): each file's ×, Cancel and Send are 44 px targets`, { tag: ["@feature:app.mobile-layout", "@feature:app.composer.paste-files"] }, async ({ peer }, testInfo) => {
      const { page } = await peer("send-files-targets", { mobile: true, viewport: { width: screen.width, height: screen.height } });
      await page.getByTestId("sidebar-new-chat").filter({ visible: true }).first().click();
      await expect(page.locator("textarea")).toBeVisible();
      await pasteFiles(page, 3);
      const sheet = page.getByTestId("attachment-sheet");
      await expect(sheet.getByTestId("attachment-item")).toHaveCount(4);
      await expect(sheet.getByRole("img", { name: "IMG_0042.png" })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`send-files-${screen.width}x${screen.height}.png`) });

      // Each one brought into view (the list scrolls on a short screen), a tap at its centre reaching it, then measured.
      const small: string[] = [];
      const controls = [...await sheet.getByRole("button", { name: /^Remove / }).all(), sheet.getByTestId("attachment-cancel"), sheet.getByTestId("attachment-send")];
      expect(controls).toHaveLength(6);
      for (const control of controls) {
        await control.scrollIntoViewIfNeeded();
        const name = await control.evaluate((el) => `${el.tagName.toLowerCase()} "${el.dataset.testid ?? el.getAttribute("aria-label")}"`);
        const reached = await control.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return !!hit && (hit === el || el.contains(hit));
        });
        expect(reached, `a tap at the centre of ${name} reaches it`).toBe(true);
        for (const target of await smallTargets(page)) if (target.name === name) small.push(`${target.name} ${target.width}×${target.height} (${target.stops})`);
      }
      expect(await removersOverlap(page), "where a tap lands on one × reaches over another's (px²)").toBe(0);
      await sheet.getByTestId("attachment-list").evaluate((list) => list.scrollTo({ top: 0 }));
      await page.screenshot({ path: testInfo.outputPath(`send-files-${screen.width}x${screen.height}-measured.png`) });
      expect(small, `Send files' controls under 44 × 44 px, ${screen.name}`).toEqual([]);

      await sheet.getByTestId("attachment-cancel").click();
      await expect(sheet).toHaveCount(0);
    });
  }
});

/**
 * A chat's search bar on a phone: its ⓘ, ↑, ↓ and ✕ took taps on 40 × 40 px. On the narrowest phone, and in Arabic
 * (right to left, the buttons on the left), they are 44 px targets and the field keeps room for a word.
 */
test("on a phone the chat's search bar takes taps on 44 px and keeps room for the words", { tag: ["@feature:app.mobile-layout", "@feature:chat.search", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  test.setTimeout(3 * 60_000);
  const [alice, bob] = await Promise.all([peer("search-phone-alice", { mobile: true, viewport: { width: 375, height: 667 } }), peer("search-phone-bob")]);
  await link(alice, bob);
  await connect(alice, bob);
  await say(bob, "find this word");
  await expect(chat(alice).getByText("find this word")).toBeVisible();
  const { page } = alice;
  for (const [language, dir, width] of [["en", "ltr", 375], ["en", "ltr", 320], ["ar", "rtl", 320]] as const) {
    if (language === "ar") {
      await page.evaluate(() => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "ar" }));
      });
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("dir", dir);
    }
    await page.setViewportSize({ width, height: 667 });
    await page.getByTestId("chat-options").click();
    await page.getByTestId("chat-search-open").click();
    await page.getByTestId("chat-search-input").fill("word");
    await expect(page.getByTestId("chat-search-older")).toBeEnabled();
    const label = `${language} at ${width} px`;
    const small = await smallTargets(page, 44, "[data-testid=chat-search] button");
    expect(small.map((t) => `${t.name} ${t.width}×${t.height} (${t.stops})`), `${label}: search bar controls under 44 × 44 px`).toEqual([]);
    expect((await page.getByTestId("chat-search-input").boundingBox())!.width, `${label}: the search field's width`).toBeGreaterThanOrEqual(64);
    await page.screenshot({ path: testInfo.outputPath(`chat-search-${language}-${width}.png`) });
    await page.getByTestId("chat-search-close").click();
    await expect(page.getByTestId("chat-search")).toHaveCount(0);
  }
});

/**
 * A chat's search bar on a 320 px phone once its count shows: "Nenhum resultado" beside the field and the four 44 px
 * buttons left the field 12 px wide in Portuguese (it 18, fr 27, es 28, en 50). The count goes on a line of its own under
 * the field, in every language, and the buttons keep their 44 px.
 */
test("on a 320 px phone the chat's search field keeps room for the words once the count shows, in every language", { tag: ["@feature:app.mobile-layout", "@feature:chat.search", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  test.setTimeout(4 * 60_000);
  const [alice, bob] = await Promise.all([peer("search-count-alice", { mobile: true, viewport: { width: 320, height: 640 } }), peer("search-count-bob")]);
  await link(alice, bob);
  await connect(alice, bob);
  await say(bob, "find this word");
  await expect(chat(alice).getByText("find this word")).toBeVisible();
  const { page } = alice;
  const field = page.getByTestId("chat-search-input"), count = page.getByTestId("chat-search-count");
  for (const language of ["en", "pt", "es", "fr", "it", "ar", "ja", "zh"] as const) {
    await page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await page.getByTestId("chat-options").click();
    await page.getByTestId("chat-search-open").click();
    await field.fill("zzqx nothing here");
    await expect(count).toHaveText(/\S/);
    await expect(page.getByTestId("chat-search-older")).toBeDisabled();
    // The field as drawn: Chromium 158's clientWidth of a search input leaves its padding out (116 for the same 128 px).
    const fieldBox = (await field.boundingBox())!, countBox = (await count.boundingBox())!;
    expect(fieldBox.width, `${language}: the search field's width`).toBeGreaterThanOrEqual(120);
    expect(countBox.y, `${language}: the count is under the field`).toBeGreaterThanOrEqual(fieldBox.y + fieldBox.height - 1);
    const small = await smallTargets(page, 44, "[data-testid=chat-search] button");
    expect(small.map((t) => `${t.name} ${t.width}×${t.height} (${t.stops})`), `${language}: search bar controls under 44 × 44 px`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${language}: nothing wider than the screen`).toBeLessThanOrEqual(320);
    await page.screenshot({ path: testInfo.outputPath(`chat-search-count-${language}-320.png`) });
    await page.getByTestId("chat-search-close").click();
    await expect(page.getByTestId("chat-search")).toHaveCount(0);
  }
});

/**
 * The screens a first visit opens, on a phone, control by control: every Settings section, the Profile and Services
 * pages, and the New wallet, Add identity and Join dialogs. A row's ⓘ took taps on 41 × 40 px, a dialog's Close on
 * 40 × 41, the colour swatches 32 × 32, Light / Dark / Auto and Compact / Comfortable were 32 px tall, the sound
 * previews and Network's Reset 32 × 32, Generate random name 40 × 40, About's GitHub 40 px tall, Services' Online 37.
 */
test("on a phone every control in Settings, Profile, Services and the first dialogs is a 44 px target", { tag: ["@feature:app.mobile-layout", "@feature:settings.sections"] }, async ({ peer }) => {
  test.setTimeout(5 * 60_000);
  const { page } = await peer("first-visit", { mobile: true, viewport: { width: 375, height: 667 } });
  const small: string[] = [];
  let seen = 0;
  // Each control in the middle of the screen in turn (a sheet scrolls; one cut by the screen's edge or under the tab bar
  // would read short): measured on screen.
  const measure = async (place: string, root: Locator) => {
    for (const control of await root.locator("button, a[href], [role=button]").all()) {
      if (!(await control.isVisible())) continue;
      await control.evaluate((el) => { el.scrollIntoView({ block: "center", inline: "center" }); el.setAttribute("data-measured", ""); });
      for (const target of await smallTargets(page, 44, "[data-measured]")) small.push(`${place}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      await control.evaluate((el) => el.removeAttribute("data-measured"));
      seen++;
    }
  };

  for (const place of ["settings/profile", "settings/appearance", "settings/notifications", "settings/media", "settings/privacy", "settings/network", "settings/storage", "settings/about", "profile", "services"]) {
    await page.goto(`/#/${place}`);
    await expect(page.locator("header.page-header").first()).toBeVisible();
    await measure(place, page.locator("body"));
  }

  await page.goto("/#/wallet");
  await page.getByTestId("wallet-add").click();
  await measure("new wallet", page.getByTestId("new-wallet"));
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("new-wallet")).toHaveCount(0);

  await page.goto("/#/identities");
  await page.getByTestId("identities-new").click();
  await measure("add identity", page.getByTestId("add-identity"));
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("add-identity")).toHaveCount(0);

  await page.goto("/#/");
  await page.getByRole("button", { name: "Join chat", exact: true }).click();
  const join = page.locator("dialog[open]");
  await expect(join).toBeVisible();
  await measure("join", join);

  expect(seen, "controls seen").toBeGreaterThan(80);
  expect(small, "controls under 44 × 44 px on a phone").toEqual([]);
});

/**
 * Share to… (something another app shared, waiting for a chat) opens only from a share, so no walk above reaches it:
 * its Cancel took taps on 76 × 40 px (56 × 40 in Arabic) in the Android app. A text and a file shared into the installed
 * web app on a phone, its picker's controls measured each in view.
 */
test("on a phone the Share to… picker's chats and Cancel are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:app.pwa.share-target"] }, async ({ peer }) => {
  test.skip(!!process.env.E2E_WEB_URL, "posts a form to the share target, which the deployed CSP refuses");
  const { page } = await peer("share-targets", { mobile: true, viewport: { width: 375, height: 667 }, serviceWorkers: "allow" });
  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  await page.getByTestId("new-group-name").fill("Shared here");
  await page.getByTestId("new-group-create").click();
  await page.getByTestId("group-share-dialog").getByTestId("group-share-done").click();
  await page.goto("/#/");
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? "")).toMatch(/\/sw\.js$/);
  // What the system does when a person shares into the installed app: a navigation that posts the manifest's form.
  await page.evaluate(() => {
    const form = Object.assign(document.createElement("form"), { method: "post", enctype: "multipart/form-data", action: "/share-target" });
    form.append(Object.assign(document.createElement("input"), { type: "hidden", name: "text", value: "Look at this" }));
    const files = Object.assign(document.createElement("input"), { type: "file", name: "files", multiple: true });
    const transfer = new DataTransfer();
    transfer.items.add(new File(["boo"], "ghost.txt", { type: "text/plain" }));
    files.files = transfer.files;
    form.append(files);
    document.body.append(form);
    form.submit();
  });
  const picker = page.getByTestId("share-picker");
  await expect(picker.getByTestId("share-files")).toHaveText("ghost.txt");
  await expect(picker.getByTestId("share-group")).toBeVisible();

  const small: string[] = [];
  const controls = await picker.locator("button, a[href], [role=button]").all();
  for (const control of controls) {
    if (!(await control.isVisible())) continue;
    await control.evaluate((el) => { el.scrollIntoView({ block: "center" }); el.setAttribute("data-measured", ""); });
    // Only a control a tap reaches is measured: the page's fade-in over it first gone.
    await expect.poll(() => control.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    })).toBe(true);
    for (const target of await smallTargets(page, 44, "[data-measured]")) small.push(`${target.name} ${target.width}×${target.height} (${target.stops})`);
    await control.evaluate((el) => el.removeAttribute("data-measured"));
  }
  expect(controls.length, "the picker's controls").toBeGreaterThanOrEqual(2);
  expect(small, "the Share to… picker's controls under 44 × 44 px on a phone").toEqual([]);
});

/**
 * The banner that offers a new version shows only once the server serves one, so the screens above never reach it: its
 * Later (×) took taps on 11 × 20 px and Reload on 29 px of height. At 375 and 320 px, in English and in Arabic.
 */
test("on a phone the new version banner's Reload and Later are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:app.updates.web"] }, async ({ peer }, testInfo) => {
  const alice = await peer("update-banner-targets", { mobile: true, viewport: { width: 375, height: 667 } });
  const { page } = alice;
  await page.route("**/version.json", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ version: "9.9.9", build: "newer" }) }));
  const banner = page.getByTestId("update-banner");
  const small: string[] = [];
  for (const [language, dir] of [["en", "ltr"], ["ar", "rtl"]] as const) {
    await speak(alice, language, dir);
    await expect(banner).toBeVisible();
    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 667 });
      await expect(banner.getByRole("button")).toHaveCount(2);
      for (const target of await smallTargets(page, 44, "[data-testid=update-banner] button")) small.push(`${language} at ${width} px: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      await page.screenshot({ path: testInfo.outputPath(`update-banner-${language}-${width}.png`) });
    }
  }
  expect(small, "the new version banner's controls under 44 × 44 px on a phone").toEqual([]);
});

/**
 * The composer's emoji panel, a sheet on a phone: its category icons took taps on 45 × 40 px (38 × 40 at 320 px), the
 * skin tone on 36 × 36, Emoji and GIF on 57 × 32, and at 320 px each emoji on 43 × 40. In English and in Arabic, at 375
 * and 320 px, each in turn brought into view and measured; the grid still never scrolls sideways, seven emoji to a row
 * at 320 px, and the category row keeps the one underlined in view as the grid scrolls.
 */
test("on a phone the emoji panel's categories, skin tone, Emoji / GIF switch and emoji are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:app.emoji-picker", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("emoji-targets", { mobile: true, viewport: { width: 375, height: 667 } });
  const { page } = alice;
  const small: string[] = [];
  const panel = page.getByTestId("expression-panel");
  const grid = panel.getByTestId("emoji-grid");
  const measure = async (place: string, controls: Locator[]) => {
    for (const control of controls) {
      await control.evaluate((el) => { el.scrollIntoView({ block: "nearest", inline: "center" }); el.setAttribute("data-measured", ""); });
      for (const target of await smallTargets(page, 44, "[data-measured]")) small.push(`${place}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      await control.evaluate((el) => el.removeAttribute("data-measured"));
    }
  };

  const field = page.locator("textarea");
  for (const [language, dir] of [["en", "ltr"], ["ar", "rtl"]] as const) {
    // A new chat, the first time; after that the reload comes back to it.
    await speak(alice, language, dir);
    const newChat = page.getByTestId("sidebar-new-chat").filter({ visible: true }).first();
    await expect(field.or(newChat)).toBeVisible();
    if (!(await field.isVisible())) await newChat.click();
    await expect(field).toBeVisible();
    for (const [width, height] of [[375, 667], [320, 568]]) {
      const place = `${language} at ${width} px`;
      await page.setViewportSize({ width, height });
      await page.getByTestId("composer-expressions").click();
      await expect(grid.locator("[data-emoji]").first()).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`emoji-${language}-${width}.png`) });

      const categories = await panel.locator("[data-testid^='emoji-category-']").all();
      expect(categories.length, place).toBeGreaterThanOrEqual(8);
      // The first two rows of emoji, whole in the grid's view.
      const cells = (await grid.getByTestId("emoji-section-people").locator("[data-emoji]").all()).slice(0, 14);
      await measure(place, [...categories, panel.getByTestId("emoji-skin"), panel.getByTestId("expression-tab-emoji"), panel.getByTestId("expression-tab-gif"), ...cells]);

      const layout = await grid.evaluate((box) => ({
        sideways: box.scrollWidth - box.clientWidth,
        columns: getComputedStyle(box.querySelector(".emoji-grid")!).gridTemplateColumns.split(" ").length,
      }));
      expect(layout.sideways, `${place}: the grid scrolls sideways by`).toBe(0);
      if (width === 320) expect(layout.columns, `${place}: emoji to a row`).toBe(7);

      // The last category, reached by scrolling the grid: its icon is underlined and whole in the row.
      await grid.evaluate((box) => { box.scrollTop = box.scrollHeight; });
      const last = categories[categories.length - 1];
      await expect(last).toHaveAttribute("aria-pressed", "true");
      await expect.poll(() => last.evaluate((icon) => {
        const row = icon.parentElement!.getBoundingClientRect(), box = icon.getBoundingClientRect();
        return box.left >= row.left - 0.5 && box.right <= row.right + 0.5;
      }), `${place}: the underlined category is in view`).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`emoji-${language}-${width}-last.png`) });

      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
    }
  }

  expect(small, "the emoji panel's controls under 44 × 44 px on a phone").toEqual([]);
});

/**
 * An app's or a store's own description, a few lines high until Show all, shows only when it is longer than that, so
 * no walk above reaches it: its Show all took taps on 46 × 16 px. A store and an app with a twelve-line description,
 * checked on Add, at 375 px in English and 320 px in Arabic.
 */
test("on a phone Show all under an app's or a store's description is a 44 px target", { tag: ["@feature:app.mobile-layout", "@feature:apps.page", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  const description = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a description that says what this is for.`).join("\n");
  const alice = await peer("description-targets", { mobile: true, viewport: { width: 375, height: 667 } });
  const { page } = alice;
  await serveStore(alice.context, await testStore({ description }));
  const small: string[] = [];
  for (const [language, dir, width] of [["en", "ltr", 375], ["ar", "rtl", 320]] as const) {
    await page.setViewportSize({ width, height: 667 });
    await page.goto("/#/apps");
    await speak(alice, language, dir);
    for (const [url, more] of [[STORE_URL, "apps-add-store-description-more"], [APP_URL, "app-description-more"]]) {
      await page.getByTestId("apps-add").click();
      await page.getByTestId("apps-add-url").fill(url);
      await page.getByTestId("apps-add-check").click();
      const button = page.getByTestId(more);
      await expect(button).toBeVisible();
      await button.evaluate((el) => { el.scrollIntoView({ block: "center" }); el.setAttribute("data-measured", ""); });
      for (const target of await smallTargets(page, 44, "[data-measured]")) small.push(`${language} at ${width} px: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      await page.screenshot({ path: testInfo.outputPath(`${more}-${language}-${width}.png`) });
      await page.keyboard.press("Escape");
      await expect(button).toHaveCount(0);
    }
  }
  expect(small, "Show all under a description under 44 × 44 px on a phone").toEqual([]);
});

/**
 * A phone on its side (874 × 402) or a tablet is 768 px wide or more: the buttons the Apps page, Add, a chat's Apps and
 * an app's card are made of were 44 px tall under 768 px only, so there their Open, Check, Cancel, Close and Join took
 * taps on 40-41 px. Each screen in English and in Arabic, the contact's card in English.
 */
test("on a phone on its side the Apps page's, Add's, a chat's Apps and an app card's buttons are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:apps.page", "@feature:apps.chat.card", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  test.setTimeout(4 * 60_000);
  const side = { width: 874, height: 402 };
  const store = await testStore({});
  const [alice, bob] = await Promise.all([peer("side-apps", { mobile: true, viewport: side }), peer("side-apps-bob", { mobile: true, viewport: side })]);
  await serveStore(alice.context, store);
  await serveStore(bob.context, store);
  const { page } = alice;
  const small: string[] = [];
  const measure = async (where: string, target: Page, ...buttons: Locator[]) => {
    for (const button of buttons) {
      await expect(button).toBeVisible();
      await button.evaluate((el) => { el.scrollIntoView({ block: "center" }); el.setAttribute("data-measured", ""); });
    }
    for (const found of await smallTargets(target, 44, "[data-measured]")) small.push(`${where}: ${found.name} ${found.width}×${found.height} (${found.stops})`);
    await target.screenshot({ path: testInfo.outputPath(`${where.replace(/\W+/g, "-")}.png`) });
  };

  await page.goto("/#/apps");
  await page.getByTestId("apps-add").click();
  await page.getByTestId("apps-add-url").fill(STORE_URL);
  await page.getByTestId("apps-add-check").click();
  await page.getByTestId("apps-add-store-confirm").click();
  await page.getByTestId("app-store").filter({ hasText: store.storeName }).getByTestId("app-listing-install").click();
  await page.getByTestId("app-install").getByTestId("app-install-confirm").click();
  await expect(page.getByTestId("installed-app")).toBeVisible();
  await page.goto("/#/");
  await pair(alice, bob);

  for (const [language, dir] of [["en", "ltr"], ["ar", "rtl"]] as const) {
    await page.goto("/#/apps");
    if (language !== "en") await speak(alice, language, dir);
    await measure(`${language} Apps page`, page, page.getByTestId("installed-app-open"), page.getByTestId("studio-app-pls-escrow-open"));
    await page.getByTestId("apps-add").click();
    await page.getByTestId("apps-add-url").fill(STORE_URL);
    const check = page.getByTestId("apps-add-check");
    // Cancel is the button before Check.
    await measure(`${language} Add`, page, check, check.locator("xpath=preceding-sibling::button[1]"));
    await page.keyboard.press("Escape");
    await page.goto("/#/");
    await page.getByTestId("chat-row").first().click();
    await (await composerRow(page, "composer-apps")).click();
    const sheet = page.getByTestId("chat-apps");
    await measure(`${language} chat's Apps`, page, sheet.getByTestId("chat-app-open"), sheet.getByTestId("chat-studio-pls-escrow-open"), sheet.locator("button").last());
    if (language === "en") {
      await sheet.getByTestId("chat-app-open").click();
      await expect(page.getByTestId("mini-app")).toBeVisible();
    } else await page.keyboard.press("Escape");
  }

  await bob.page.getByTestId("chat-row").first().click();
  await measure("en contact's app card", bob.page, chat(bob).getByTestId("app-card").getByTestId("app-card-install"));
  expect(small, "the Apps screens' buttons under 44 × 44 px on a phone on its side").toEqual([]);
});

/**
 * A chat's Connection options on a phone: its own buttons kept the desktop's 36 px (Details 53 × 36, Verify 44 × 36
 * and 40 × 36 in Arabic, Connection history 127 × 36) and the keys were 40 px tall, under the transport rows' 44 px.
 * Each one scrolled into view in the panel, Details and Connection history open, in English and in Arabic.
 */
test("on a phone the chat's Connection options, Details, keys and Connection history are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:transport.indicator", "@feature:chat.paired.verify", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  test.setTimeout(4 * 60_000);
  const alice = await peer("alice", { mobile: true, viewport: { width: 375, height: 667 } });
  const bob = await peer("bob");
  await link(alice, bob);
  await connect(alice, bob);
  const { page } = alice;
  const small: string[] = [];
  for (const [language, dir] of [["en", "ltr"], ["ar", "rtl"]] as const) {
    if (language !== "en") await speak(alice, language, dir);
    await expect(page.getByTestId("connection-options")).toHaveAttribute("data-state", "connected", { timeout: 90_000 });
    await page.getByTestId("connection-options").click();
    if ((await page.getByTestId("connection-menu").getAttribute("open")) === null) await page.getByTestId("connection-options").click();
    const panel = page.getByTestId("connection-menu").getByRole("dialog");
    await expect(panel).toBeVisible();
    await panel.getByTestId("connection-details-summary").click();
    const history = panel.getByTestId("connection-history").locator("summary");
    if (await history.count()) await history.click();
    for (const control of await panel.locator("button, summary").all()) {
      if (!(await control.isVisible())) continue;
      await control.evaluate((el) => { el.scrollIntoView({ block: "center" }); el.setAttribute("data-measured", ""); });
      for (const target of await smallTargets(page, 44, "[data-measured]")) small.push(`${language}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      await control.evaluate((el) => el.removeAttribute("data-measured"));
    }
    await page.screenshot({ path: testInfo.outputPath(`connection-options-${language}.png`) });
    await page.keyboard.press("Escape");
  }
  expect(small, "Connection options' controls under 44 × 44 px on a phone").toEqual([]);
});

/**
 * A message's reactions on a phone: its chips took a tap on about 30 × 24 px, 4 px apart and starting 6 px inside the
 * bubble, and the long press's Copy, Details and Select rows were 37 px tall where a menu's rows are 48. A message with
 * two chips (Alice's 👍, Bob's ❤️) and one with a chip of two (👍 2), at 375 and 320 px, in English and in Arabic: each
 * chip is a 44 px target, no point of a chip's box takes a tap for its neighbour, no point along the bubble's lower
 * edge for a chip, and the long press's rows are 48 px tall.
 */
test("on a phone a message's reaction chips and the long press's Copy, Details and Select are 44 px targets", { tag: ["@feature:app.mobile-layout", "@feature:chat.reactions", "@feature:app.i18n"] }, async ({ peer }, testInfo) => {
  test.setTimeout(5 * 60_000);
  const alice = await peer("chips-alice", { mobile: true, viewport: { width: 375, height: 667 } });
  const bob = await peer("chips-bob");
  await link(alice, bob);
  await connect(alice, bob);
  const { page } = alice;
  const rowOf = (p: Peer, text: string) => chat(p).locator("[data-message-row]").filter({ hasText: text }).last();
  await say(bob, "two chips under me");
  await say(bob, "a chip of two under me");
  await expect(rowOf(alice, "a chip of two under me")).toBeVisible();
  /** A finger held on the message: the pointer events a touch screen sends (message-details.spec.ts). */
  const hold = async (text: string) => {
    const row = rowOf(alice, text);
    await row.scrollIntoViewIfNeeded();
    const box = (await row.boundingBox())!;
    const at = { pointerType: "touch", button: 0, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, bubbles: true };
    await row.dispatchEvent("pointerdown", at);
    await page.waitForTimeout(700);
    await row.dispatchEvent("pointerup", at);
    await expect(page.getByTestId("reaction-bar").getByTestId("reaction-quick")).toHaveCount(6);
  };
  const bobReacts = async (text: string, emoji: string) => {
    const row = rowOf(bob, text);
    await row.hover();
    await row.getByTestId("message-react-action").click();
    await bob.page.locator(`[data-testid="reaction-bar"] [data-testid="reaction-quick"][data-emoji="${emoji}"]`).click();
  };
  for (const text of ["two chips under me", "a chip of two under me"]) {
    await hold(text);
    await page.locator('[data-testid="reaction-bar"] [data-testid="reaction-quick"][data-emoji="👍"]').click();
    await expect(page.getByTestId("reaction-bar")).toHaveCount(0);
  }
  await bobReacts("two chips under me", "❤️");
  await bobReacts("a chip of two under me", "👍");
  await expect(rowOf(alice, "two chips under me").getByTestId("reaction-chip")).toHaveCount(2);
  await expect(rowOf(alice, "a chip of two under me").getByTestId("reaction-count")).toHaveText("2");

  /** The points of each chip's box (2 px grid) where a tap lands on another chip, and of the bubble's lower 8 px on a chip. */
  const stolen = (text: string) => rowOf(alice, text).evaluate((row) => {
    const out: string[] = [];
    const owner = (x: number, y: number) => document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-testid=reaction-chip]") ?? null;
    for (const chip of row.querySelectorAll<HTMLElement>("[data-testid=reaction-chip]")) {
      const box = chip.getBoundingClientRect();
      for (let y = box.top + 0.5; y < box.bottom; y += 2) for (let x = box.left + 0.5; x < box.right; x += 2) {
        const at = owner(x, y);
        if (at && at !== chip) out.push(`${chip.dataset.emoji} at ${Math.floor(x - box.left)},${Math.floor(y - box.top)} → ${at.dataset.emoji}`);
      }
    }
    const bubble = row.querySelector("[data-message-bubble]")!.getBoundingClientRect();
    for (let y = bubble.bottom - 8 + 0.5; y < bubble.bottom; y += 1) for (let x = bubble.left + 0.5; x < bubble.right; x += 2) {
      const at = owner(x, y);
      if (at) out.push(`the bubble's ${Math.floor(bubble.bottom - y)} px from its bottom → ${at.dataset.emoji}`);
    }
    return out;
  });

  const small: string[] = [];
  for (const [language, dir] of [["en", "ltr"], ["ar", "rtl"]] as const) {
    if (language !== "en") await speak(alice, language, dir);
    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 667 });
      const where = `${language} at ${width} px`;
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity));
      for (const text of ["two chips under me", "a chip of two under me"]) {
        await rowOf(alice, text).scrollIntoViewIfNeeded();
        for (const target of await smallTargets(page, 44, "[data-testid=reaction-chip]")) small.push(`${where}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
        for (const point of await stolen(text)) small.push(`${where}, "${text}": ${point}`);
      }
      await page.screenshot({ path: testInfo.outputPath(`reaction-chips-${language}-${width}.png`) });

      await hold("two chips under me");
      const bar = page.getByTestId("reaction-bar");
      for (const target of await smallTargets(page, 44, '[data-testid="reaction-bar"] [data-testid^="reaction-bar-"]')) small.push(`${where}, the long press's bar: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      for (const row of await bar.locator('[data-testid^="reaction-bar-"]').all()) {
        const height = (await row.boundingBox())!.height;
        if (height < 47.5) small.push(`${where}, the long press's bar: ${await row.getAttribute("data-testid")} ${height} px tall, not 48`);
      }
      await expect(bar.getByTestId("reaction-bar-copy")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`long-press-bar-${language}-${width}.png`) });
      await page.keyboard.press("Escape");
      await expect(bar).toHaveCount(0);
    }
  }
  expect(small, "a message's reaction chips and long press rows on a phone").toEqual([]);
});
