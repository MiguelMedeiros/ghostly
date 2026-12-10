import { chat, expect, test } from "../support/fixtures";
import { engineHistory, seed } from "../support/chatPerf";

/**
 * A long 1:1 chat the engine keeps (its IndexedDB) stores only lightweight session metadata (`messages: []`) in
 * `localStorage`, scrubbing any legacy mirrored messages once hydrated, while opening whole from the engine's copy.
 */

test("a long chat the engine keeps stores zero messages in localStorage, and opens whole", { tag: ["@feature:chat.paired.storage", "@feature:chat.scroll"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const bob = await peer("storage-bob");
  // The chat, then its history in the engine's store, as if it had come over months; a reload brings it to the page.
  await seed(bob.page, [{ label: "Long chat", count: 1 }]);
  await bob.page.reload();
  await expect(bob.page.getByTestId("chat-row-name").filter({ hasText: "Long chat" })).toBeVisible();
  await engineHistory(bob.page, "Long chat", 5_000);
  await bob.page.reload();

  // Scrubbed to metadata only: zero messages in localStorage, under 1 KB total.
  const stored = () => bob.page.evaluate(() => {
    const key = Object.keys(localStorage).find(k => { try { return JSON.parse(localStorage.getItem(k)!)?.label === "Long chat"; } catch { return false; } });
    const session = key && JSON.parse(localStorage.getItem(key)!);
    return session ? { messages: session.messages.length as number, chars: localStorage.getItem(key)!.length } : null;
  });
  await expect.poll(async () => (await stored())?.messages ?? -1, { timeout: 30_000 }).toBe(0);
  const small = (await stored())!;
  expect(small.messages).toBe(0);
  expect(small.chars).toBeLessThan(1_000);

  // Opened, it is whole: its newest message, and the first one, 5,000 up, which the newest quotes.
  await bob.page.getByTestId("chat-row-name").filter({ hasText: "Long chat" }).click();
  const newest = chat(bob).locator("[data-message-id=peer_r004999ab]");
  await expect(newest).toBeInViewport();
  await newest.getByTestId("message-quote").click();
  const first = chat(bob).locator("[data-message-id=me_r000000ab]");
  await expect(first).toHaveAttribute("data-reply-flash", "");
  await expect(first).toBeInViewport();
  await expect(bob.page.getByTestId("reply-quote-note")).toHaveCount(0);
});

test("started again on a long chat, a quote of an older message never says it was deleted while the history comes in", { tag: ["@feature:chat.paired.storage", "@feature:chat.replies"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const bob = await peer("storage-quote-bob");
  await seed(bob.page, [{ label: "Long chat", count: 1 }]);
  await bob.page.reload();
  await expect(bob.page.getByTestId("chat-row-name").filter({ hasText: "Long chat" })).toBeVisible();
  await engineHistory(bob.page, "Long chat", 5_000);
  await bob.page.reload();
  await bob.page.getByTestId("chat-row-name").filter({ hasText: "Long chat" }).click();
  const quote = chat(bob).locator("[data-message-id=peer_r004999ab]").getByTestId("message-quote");
  await expect(quote).toHaveAttribute("data-state", "found");

  // Reloaded on the chat: localStorage holds metadata only until the engine's history is in. The newest quotes the
  // first, 5,000 up: every frame, what its quote says.
  await bob.page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { quoteStates: string[] }).quoteStates = seen;
    const look = () => {
      const state = document.querySelector("[data-message-id=peer_r004999ab] [data-testid=message-quote]")?.getAttribute("data-state");
      if (state) seen.push(state);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await bob.page.reload();
  await expect(quote).toHaveAttribute("data-state", "found", { timeout: 30_000 });
  const states = await bob.page.evaluate(() => (window as unknown as { quoteStates: string[] }).quoteStates);
  expect(states.length).toBeGreaterThan(0);
  expect(states.filter((s) => s === "deleted")).toHaveLength(0);
});
