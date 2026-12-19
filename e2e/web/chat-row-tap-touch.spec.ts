import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";

/**
 * A chat's row on a touch screen 768 px wide or more (a phone on its side, a tablet): a tap anywhere on it opens the chat,
 * its time at the end included. The row's Mute, Pin and Delete are a pointer's, drawn over the time on hover; there they
 * were hidden under 768 px only, so on a wider touch screen they stayed over the time, see-through, and a tap on the time
 * pinned the chat (or asked to mute or delete it) instead of opening it. A phone mutes and pins from the chat's ⋮.
 */

const rows = (page: Page) => page.getByTestId("sidebar").getByTestId("chat-row");

for (const screen of [{ name: "a phone on its side", width: 844, height: 390 }, { name: "a tablet", width: 1024, height: 768 }]) {
  test(`on ${screen.name}, a tap on a chat row's time opens the chat and pins nothing`, { tag: ["@feature:chats.list.rows", "@feature:chats.list.pin", "@feature:app.mobile-layout"] }, async ({ peer }) => {
    const { page } = await peer(`row-tap-${screen.width}`, { mobile: true, viewport: { width: screen.width, height: screen.height } });
    // Two chats, each still waiting for its contact: rows with a time at their end.
    for (let i = 0; i < 2; i++) {
      await page.goto("/#/");
      await page.getByTitle("New Chat").click();
      await expect(page.getByTestId("invite-card")).toBeVisible();
    }
    await page.goto("/#/");
    await expect(rows(page)).toHaveCount(2);
    const row = rows(page).last();
    const chat = (await row.getAttribute("data-chat"))!;
    const time = (await row.getByTestId("chat-row-time").boundingBox())!;
    await page.touchscreen.tap(time.x + time.width / 2, time.y + time.height / 2);
    await expect(page).toHaveURL(new RegExp(`#/chat/${chat}$`));
    await page.goto("/#/");
    await expect(rows(page)).toHaveCount(2);
    // No hover on a touch screen: the actions are not there to be hit.
    await expect(rows(page).first().getByTestId("chat-row-actions")).toBeHidden();
    await expect(page.getByTestId("sidebar").getByTestId("chat-row-pinned")).toHaveCount(0);
    await expect(rows(page).last()).toHaveAttribute("data-chat", chat);
  });
}
