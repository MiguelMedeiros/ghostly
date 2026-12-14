import { chat, connect, expect, link, say, test } from "../support/fixtures";
import { smallTargets } from "../support/touchTargets";

/**
 * A touch screen 768 px or wider: a phone on its side, a tablet on its side and upright. A control drawn smaller than a
 * thumb gets its 44 px where a tap lands from `.tap-target`, which grew it only under 768 px: here a message's details ✕
 * took taps on 28 × 28 px, its Copy as JSON 26 px tall, a long key's Show all and Copy and a code block's Copy 20 px.
 */
for (const screen of [{ name: "a phone on its side", width: 874, height: 402 }, { name: "a tablet on its side", width: 1024, height: 768 }, { name: "a tablet upright", width: 820, height: 1180 }]) {
  test(`on ${screen.name} a message's details ✕ and Copy as JSON, a long key's Show all and Copy and a code block's Copy are 44 px targets`, { tag: ["@feature:app.mobile-layout", "@feature:chat.paired.message-details", "@feature:chat.rich.code", "@feature:chat.rich.blob"] }, async ({ peer }, testInfo) => {
    test.setTimeout(3 * 60_000);
    const alice = await peer(`wide-touch-alice-${screen.width}`, { mobile: true, viewport: { width: screen.width, height: screen.height } });
    const bob = await peer(`wide-touch-bob-${screen.width}`);
    await link(alice, bob);
    await connect(alice, bob);
    await say(bob, "a message to look into");
    const { page } = alice;
    await expect(chat(alice).getByText("a message to look into")).toBeVisible();
    const small: string[] = [];
    const measure = async (state: string, controls: string) => {
      for (const target of await smallTargets(page, 44, controls)) small.push(`${state}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
      await page.screenshot({ path: testInfo.outputPath(`${state.replace(/\W+/g, "-")}.png`) });
    };

    await chat(alice).locator("[data-message-row]").filter({ hasText: "a message to look into" }).last().getByTestId("message-options").click();
    await page.getByTestId("message-menu").getByTestId("message-details").click();
    const panel = page.getByTestId("message-details");
    await expect(panel).toHaveAttribute("data-loaded", "yes");
    // Its slide in over (it stays in getAnimations(), filled).
    await panel.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
    await measure("details", "[data-testid=message-details-close], [data-testid=message-details-copy-all]");
    await page.getByTestId("message-details-close").click();
    await expect(panel).toHaveCount(0);

    // The key has a line under it, as on a phone: the time at a message's last line keeps a tap of its own.
    await say(bob, `key ${"Zm9vYmFy".repeat(16)}\nfrom the Mac`);
    await say(bob, "```js\nconst a = 1;\n```");
    await expect(chat(alice).getByTestId("rich-codeblock")).toBeVisible();
    await measure("long key and code block", "[data-testid=rich-blob-toggle], [data-testid=rich-blob-copy], [data-testid=rich-codeblock-copy]");

    expect(small, `a message's controls under 44 × 44 px on ${screen.name}`).toEqual([]);
  });
}
