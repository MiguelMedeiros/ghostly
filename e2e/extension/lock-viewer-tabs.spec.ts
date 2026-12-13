import { startAtlas } from "../../apps/extension/test/atlas.mjs";
import { composerRow } from "../support/composer";
import { expect, test } from "../support/extension";
import { pair } from "../support/paired";

// covers: services.open

/**
 * The extension's tabs each lock on their own (a tab left behind locks without locking the one in use), and one peer
 * serves a contact's app tab for all of them. A second Ghostly tab that opened locked closed the contact's app tab the
 * first one, unlocked and in use, had opened. It stays now; Lock Now, which locks every tab, still closes it.
 */
test("a second Ghostly tab that starts locked leaves open the contact's app the unlocked tab opened", { tag: ["@client:extension", "@feature:services.open", "@feature:settings.lock.now"] }, async ({ extensionPeer }) => {
  test.setTimeout(8 * 60_000);
  const atlas = await startAtlas();
  try {
    const [a, b] = await Promise.all([extensionPeer("lock-viewer-a"), extensionPeer("lock-viewer-b")]);
    await pair(a, b);

    await a.page.getByTestId("account-services").click();
    await a.page.getByTestId("add-service").click();
    await a.page.getByTestId("service-name").fill("Atlas");
    await a.page.getByTestId("service-target").fill(`localhost:${atlas.port}`);
    await a.page.getByTestId("service-save").click();
    await expect(a.page.getByTestId("service-item")).toBeVisible();
    await a.page.goBack();
    await (await composerRow(a.page, "composer-services")).click();
    const toggle = a.page.getByTestId("chat-services").getByTestId("chat-service-toggle");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await a.page.getByRole("button", { name: "Done" }).click();

    // B sets a lock password: this tab stays unlocked.
    const chatUrl = b.page.url();
    await b.page.getByTestId("account-settings").click();
    await b.page.getByRole("switch", { name: "Lock Screen" }).click();
    const passwords = b.page.getByTestId("settings-password-form").locator("input[type=password]");
    await passwords.nth(0).fill("spooky");
    await passwords.nth(1).fill("spooky");
    await b.page.getByRole("button", { name: "Set password" }).click();
    await expect(b.page.getByText("Password set successfully")).toBeVisible();
    await b.page.goto(chatUrl);

    const open = b.page.getByTestId("open-service").filter({ hasText: "Atlas" });
    await expect(open).toBeVisible({ timeout: 120_000 });
    const viewerPromise = b.context.waitForEvent("page");
    await open.click();
    const viewer = await viewerPromise;
    await viewer.waitForSelector("body[data-ready='1']", { timeout: 150_000 });

    // A second Ghostly tab (the toolbar icon, a notification): it starts locked, as it should.
    const second = await b.context.newPage();
    await second.goto(chatUrl);
    await expect(second.getByText("Ghostly is locked")).toBeVisible({ timeout: 30_000 });
    // The closer is asked as the page locks: give it time to have closed the app's tab, as it did before.
    await second.waitForTimeout(5_000);
    expect(viewer.isClosed(), "the contact's app tab the unlocked tab opened").toBe(false);
    await expect(b.page.getByText("Ghostly is locked")).toHaveCount(0);

    // Lock Now locks every tab: the app's tab closes.
    await b.page.getByTestId("account-settings").click();
    await b.page.getByRole("button", { name: "Lock Now" }).click();
    await expect(b.page.getByText("Ghostly is locked")).toBeVisible();
    await expect.poll(() => viewer.isClosed(), { timeout: 15_000 }).toBe(true);
  } finally {
    await atlas.close?.();
  }
});
