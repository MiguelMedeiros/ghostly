import { createLink } from "@ghostly/core";
import type { Page } from "@playwright/test";
import { chat, expect, say, test, type Peer } from "../support/fixtures";

/**
 * Search inside a chat: a long 1:1 history seeded into storage (2,000 messages, one far up with an accent, a file), then
 * a group. Ctrl/Cmd+F or the ⋮ opens it, the count says where it is, and ↑ ↓ (Enter, Shift+Enter) scroll to each match
 * and mark it, even one far above what a long chat draws first.
 */

const COUNT = 2000;
const bar = (page: Page) => page.getByTestId("chat-search");
const field = (page: Page) => page.getByTestId("chat-search-input");
const count = (page: Page) => page.getByTestId("chat-search-count");
const row = (page: Page, id: string) => page.locator(`.chat-wallpaper [data-message-id="${id}"]`);
const rowOf = (page: Page, text: string) => page.locator(".chat-wallpaper [data-message-row]")
  .filter({ has: page.getByTestId("message-text").filter({ hasText: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) }).last();

/** A chat of `COUNT` texts ("Message 0" on), with "Um Café amanhã?" and a file "Relatório Final.pdf" far up, opened. */
async function seedChat(p: Peer) {
  const mine = createLink().mine;
  await p.page.evaluate(({ mine, count }) => {
    const id = crypto.randomUUID().replaceAll("-", "");
    const start = Date.now() - 86_400_000 * 3;
    const messages: object[] = Array.from({ length: count }, (_, i) => ({
      id: `m${i}`, sender: i % 2 ? "peer" : "me", timestamp: start + i * 60_000, delivery: i % 2 ? undefined : "delivered", text: `Message ${i}`,
    }));
    messages.splice(100, 0, { id: "cafe", sender: "peer", timestamp: start + 100 * 60_000 - 2, text: "Um Café amanhã?" });
    messages.splice(50, 0, { id: "doc", sender: "peer", timestamp: start + 50 * 60_000 - 1, text: "📎 Relatório Final.pdf",
      file: { id: "doc-file", name: "Relatório Final.pdf", size: 2048, mime: "application/pdf" } });
    localStorage.setItem(`ghostly_${id}`, JSON.stringify({ id, mySeedB64: mine.seedB64, peerPubKeyB64: mine.peerPubKeyZ32, encKeyB64: mine.encKeyB64, messages, createdAt: start }));
    localStorage.setItem(`ghostly_join_${id}`, "true");
    window.dispatchEvent(new Event("session-updated"));
    location.hash = `/chat/${id}`;
  }, { mine, count: COUNT });
  await expect(row(p.page, `m${COUNT - 1}`)).toBeInViewport();
}

test("search a long chat: case and accents, a file's name, next and previous land on the message", { tag: ["@feature:chat.search"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("search-alice");
  const page = alice.page;
  await seedChat(alice);

  // Ctrl/Cmd+F in the chat opens it, its field focused.
  await chat(alice).click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+f");
  await expect(field(page)).toBeFocused();

  // Far above what the chat drew first: found, scrolled to and marked.
  await page.keyboard.type("CAFE");
  await expect(count(page)).toHaveText("1 of 1");
  await expect(row(page, "cafe")).toBeInViewport();
  await expect(row(page, "cafe").locator("[data-search-match]")).toHaveText("Café");

  await field(page).fill("relatorio final");
  await expect(count(page)).toHaveText("1 of 1");
  await expect(row(page, "doc")).toBeInViewport();
  await expect(row(page, "doc").locator("[data-search-match]")).toHaveText("Relatório Final");

  // "Message 19", "Message 190" to "199", "Message 1900" to "1999": the newest first.
  await field(page).fill("message 19");
  await expect(count(page)).toHaveText("1 of 111");
  await expect(rowOf(page, "Message 1999")).toBeInViewport();
  await field(page).press("Enter");
  await expect(count(page)).toHaveText("2 of 111");
  await expect(rowOf(page, "Message 1998")).toBeInViewport();
  await field(page).press("Shift+Enter");
  await field(page).press("Shift+Enter");
  // Newer than the newest: round to the oldest.
  await expect(count(page)).toHaveText("111 of 111");
  await expect(rowOf(page, "Message 19")).toBeInViewport();
  await page.getByTestId("chat-search-newer").click();
  await expect(count(page)).toHaveText("110 of 111");
  await expect(rowOf(page, "Message 190")).toBeInViewport();
  await page.getByTestId("chat-search-older").click();
  await expect(rowOf(page, "Message 19")).toBeInViewport();

  await field(page).fill("nothing like this");
  await expect(count(page)).toHaveText("No results");

  // Escape closes it, and the marks go with it.
  await field(page).press("Escape");
  await expect(bar(page)).toHaveCount(0);
  await expect(page.locator("[data-search-match]")).toHaveCount(0);
});

test("Alt+Enter in the search puts the keyboard's focus on the message found, far up a long chat too", { tag: ["@feature:chat.search"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("search-goto-alice");
  const page = alice.page;
  await seedChat(alice);
  await chat(alice).click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("CAFE");
  await expect(count(page)).toHaveText("1 of 1");

  // Enter and Shift+Enter keep the focus in the field: Alt+Enter is the way to the message, the search left open.
  await field(page).press("Alt+Enter");
  await expect(row(page, "cafe")).toBeFocused();
  await expect(row(page, "cafe")).toBeInViewport();
  await expect(bar(page)).toBeVisible();
  // Tab goes on into its buttons, and the row is a stop no more.
  await page.keyboard.press("Tab");
  await expect.poll(() => row(page, "cafe").evaluate((el) => el !== document.activeElement && el.contains(document.activeElement))).toBe(true);
  await expect(row(page, "cafe")).not.toHaveAttribute("tabindex");

  // Nothing found: the focus stays in the field.
  await field(page).fill("nothing like this");
  await expect(count(page)).toHaveText("No results");
  await field(page).press("Alt+Enter");
  await expect(field(page)).toBeFocused();
});

test("↑ keeps the keyboard's focus when the search's last match goes, and the keys go on from there",{ tag: ["@feature:chat.search"] }, async ({ peer }) => {
  test.setTimeout(2 * 60_000);
  const alice = await peer("search-focus-alice");
  const page = alice.page;
  const mine = createLink().mine;
  const id = await page.evaluate(({ mine }) => {
    const id = crypto.randomUUID().replaceAll("-", "");
    const start = Date.now() - 3_600_000;
    const messages = [
      { id: "a", sender: "me", timestamp: start, delivery: "delivered", text: "hello there" },
      { id: "b", sender: "peer", timestamp: start + 60_000, text: "the only banana" },
      { id: "c", sender: "me", timestamp: start + 120_000, delivery: "delivered", text: "bye" },
    ];
    localStorage.setItem(`ghostly_${id}`, JSON.stringify({ id, mySeedB64: mine.seedB64, peerPubKeyB64: mine.peerPubKeyZ32, encKeyB64: mine.encKeyB64, messages, createdAt: start }));
    localStorage.setItem(`ghostly_join_${id}`, "true");
    window.dispatchEvent(new Event("session-updated"));
    location.hash = `/chat/${id}`;
    return id;
  }, { mine });
  await expect(row(page, "c")).toBeVisible();
  await chat(alice).click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+f");
  await field(page).fill("banana");
  await expect(count(page)).toHaveText("1 of 1");
  // The field, ⓘ, then ↑.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const older = page.getByTestId("chat-search-older");
  await expect(older).toBeFocused();

  // The contact deletes it for everyone: its row leaves this side's storage. Disabled under the focus, ↑ dropped it to
  // the page.
  await page.evaluate((id) => {
    const session = JSON.parse(localStorage.getItem(`ghostly_${id}`)!);
    session.messages = session.messages.filter((m: { id: string }) => m.id !== "b");
    localStorage.setItem(`ghostly_${id}`, JSON.stringify(session));
    window.dispatchEvent(new Event("session-updated"));
  }, id);
  await expect(count(page)).toHaveText("No results");
  await expect(older).toBeFocused();
  await expect(older).toHaveAttribute("aria-disabled", "true");
  // On past ↓ (off, out of the Tab order) to ✕, which puts the search away.
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("chat-search-close")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
});

test("search a group from its ⋮",{ tag: ["@feature:groups.search"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("search-group-alice");
  const page = alice.page;
  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  await page.getByTestId("new-group-name").fill("Search night");
  await page.getByTestId("new-group-create").click();
  await page.getByTestId("group-share-dialog").getByTestId("group-share-done").click();
  const group = page.getByTestId("group-chat");
  for (const text of ["Pão de queijo?", "pizza first", "then PÃO again", "done"]) {
    await say(alice, text);
    await expect(rowOf(page, text)).toBeVisible();
  }

  await page.getByTestId("group-options").click();
  await page.getByTestId("chat-search-open").click();
  await field(page).fill("pao");
  await expect(count(page)).toHaveText("1 of 2");
  await expect(rowOf(page, "then PÃO again")).toBeInViewport();
  await expect(rowOf(page, "then PÃO again").locator("[data-search-match]")).toHaveText("PÃO");
  await page.getByTestId("chat-search-older").click();
  await expect(count(page)).toHaveText("2 of 2");
  await expect(rowOf(page, "Pão de queijo?")).toBeInViewport();
  await expect(group.locator("[data-search-match]")).toHaveText(["Pão", "PÃO"]);
});

test("a Portuguese profile finds a voice message by \"voz\", though its file is named in English", { tag: ["@feature:chat.search"] }, async ({ peer }) => {
  test.setTimeout(2 * 60_000);
  const alice = await peer("search-voice-alice");
  const page = alice.page;
  const mine = createLink().mine;
  await page.evaluate(({ mine }) => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "pt" }));
    const id = crypto.randomUUID().replaceAll("-", "");
    const start = Date.now() - 3_600_000;
    const messages = [
      { id: "voice", sender: "peer", timestamp: start, text: "🎤 Voice message (0:04)",
        file: { id: "voice-file", name: "Voice message 2026-10-05 10-00-00.webm", size: 4096, mime: "audio/webm", voice: { duration: 4000, peaks: [10, 80, 160, 80, 10] } } },
      ...Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, sender: i % 2 ? "peer" : "me", timestamp: start + (i + 1) * 60_000, text: `Mensagem ${i}` })),
    ];
    localStorage.setItem(`ghostly_${id}`, JSON.stringify({ id, mySeedB64: mine.seedB64, peerPubKeyB64: mine.peerPubKeyZ32, encKeyB64: mine.encKeyB64, messages, createdAt: start }));
    localStorage.setItem(`ghostly_join_${id}`, "true");
    location.hash = `/chat/${id}`;
  }, { mine });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", /^pt/);
  await expect(row(page, "m39")).toBeInViewport();

  await chat(alice).click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+f");
  await field(page).fill("voz");
  await expect(count(page)).toHaveText("1 de 1");
  await expect(row(page, "voice")).toBeInViewport();
  // English always: the same message by its English words.
  await field(page).fill("voice message");
  await expect(count(page)).toHaveText("1 de 1");
});

test("on a 375px phone at a larger text size the search field keeps room for the words, on one line with its buttons", { tag: ["@feature:chat.search", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("search-phone-alice", { mobile: true, viewport: { width: 375, height: 667 } });
  const page = alice.page;
  await seedChat(alice);
  // The browser's text size (Android Chrome's text scaling): rem grows, the screen stays 375px.
  const cdp = await page.context().newCDPSession(page);
  for (const [language, px] of [["ar", 24], ["pt", 32]] as const) {
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
    await page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(`${px}px`);
    await page.getByTestId("chat-options").click();
    await page.getByTestId("chat-search-open").click();
    await field(page).fill("Message 19");
    await expect(count(page)).toBeVisible();

    // The buttons were 2.75rem each (88px at 32px): four of them left the field 55px ("ssage 19") and put ✕ on a
    // row of its own. They are 44px taps at any text size; the field holds what was typed.
    const input = await field(page).evaluate((el) => ({ shown: el.clientWidth, whole: el.scrollWidth }));
    expect.soft(input.whole, `${language} ${px}px field ${JSON.stringify(input)}`).toBeLessThanOrEqual(input.shown);
    const fieldBox = (await field(page).boundingBox())!;
    for (const id of ["chat-search-info", "chat-search-older", "chat-search-newer", "chat-search-close"]) {
      const box = (await page.getByTestId(id).boundingBox())!;
      expect.soft(Math.min(box.width, box.height), `${language} ${px}px ${id}`).toBeGreaterThanOrEqual(44);
      expect.soft(Math.abs(box.y + box.height / 2 - (fieldBox.y + fieldBox.height / 2)), `${language} ${px}px ${id} beside the field`).toBeLessThan(2);
    }
    await field(page).press("Escape");
    await expect(bar(page)).toHaveCount(0);
  }
});
