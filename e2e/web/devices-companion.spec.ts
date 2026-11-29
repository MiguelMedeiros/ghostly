import { expect, say, test, type Peer } from "../support/fixtures";

/**
 * Companion peer pairing and encrypted catch-up sync (WISP 07, companion-sync/1).
 * Two browser contexts act as two active companion-enabled peers of the person, and a third is a contact in a shared
 * community group. Both peers stay active simultaneously (neither enters Standby), scopes sync across the
 * authenticated companion channel, and a message received while one peer was offline (with the sender later closed)
 * catches up when it reconnects. Revoking the peer closes the channel and removes it at once.
 */

async function setOnline(p: Peer, online: boolean): Promise<void> {
  await p.page.goto("/#/services");
  const toggle = p.page.getByTestId("online-toggle");
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-checked")) !== String(online)) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", String(online));
}

test("pairs a companion peer over companion-sync/1, stays active on both sides, catches up missed group messages after offline reconnect, and revokes", { tag: ["@feature:devices.companion.app"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const [app, companion, contact] = await Promise.all([
    peer("app", { localStun: true }),
    peer("companion", { localStun: true }),
    peer("contact", { localStun: true }),
  ]);

  // App creates a community group and both companion and contact join it.
  await app.page.getByTestId("sidebar-new-more").click();
  await app.page.getByTestId("new-group").click();
  await app.page.getByTestId("new-group-name").fill("Companion Plaza");
  await app.page.getByTestId("new-group-create").click();
  const shareDialog = app.page.getByTestId("group-share-dialog");
  const groupUrl = await shareDialog.getByTestId("group-link-url").inputValue();
  await shareDialog.getByTestId("group-share-done").click();

  await companion.page.goto(groupUrl);
  await expect(companion.page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 30_000 });
  await expect(companion.page.getByTestId("group-members")).toContainText("2 members · connected", { timeout: 30_000 });

  await contact.page.goto(groupUrl);
  await expect(contact.page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 30_000 });
  await expect(contact.page.getByTestId("group-members")).toContainText("3 members · connected", { timeout: 30_000 });

  // Pair companion and app via Profile -> Companion sync using ghostly-companion:v1:... pairing codes.
  await companion.page.goto("/#/profile");
  await companion.page.getByTestId("companion-open").click();
  await companion.page.getByTestId("companion-enable-switch").click();
  await expect(companion.page.getByTestId("companion-cli-command")).toBeVisible();
  await companion.page.getByTestId("companion-toggle-secret").click();
  const companionCode = ((await companion.page.getByTestId("companion-pairing-code").textContent()) ?? "").trim();
  expect(companionCode).toMatch(/^ghostly-companion:v1:/);

  await app.page.goto("/#/profile");
  await app.page.getByTestId("companion-open").click();
  await app.page.getByTestId("companion-input-code").fill(companionCode);
  await app.page.getByTestId("companion-input-name").fill("Home Mini");
  await app.page.getByTestId("companion-pair-submit").click();
  await expect(app.page.getByTestId("companion-peer-row")).toContainText("Home Mini");
  await app.page.getByTestId("companion-toggle-secret").click();
  const appCode = ((await app.page.getByTestId("companion-pairing-code").textContent()) ?? "").trim();
  expect(appCode).toMatch(/^ghostly-companion:v1:/);

  if (!(await companion.page.getByTestId("companion-input-code").isVisible())) {
    await companion.page.getByTestId("companion-pair-open").click();
  }
  await companion.page.getByTestId("companion-input-code").fill(appCode);
  await companion.page.getByTestId("companion-input-name").fill("Laptop");
  await companion.page.getByTestId("companion-pair-submit").click();

  // Both peers connect over companion-sync/1 while remaining active (neither switches to Standby).
  await expect(app.page.getByTestId("companion-peer-status")).toHaveAttribute("data-connected", "true", { timeout: 45_000 });
  await expect(companion.page.getByTestId("companion-peer-status")).toHaveAttribute("data-connected", "true", { timeout: 45_000 });
  await expect(app.page.getByTestId("device-standby")).toHaveCount(0);
  await expect(companion.page.getByTestId("device-standby")).toHaveCount(0);

  // Offline peer misses a group message from contact; contact then closes before the offline peer returns.
  await setOnline(companion, false);
  await say(contact, "missed while offline");
  await app.page.getByTestId("sidebar").getByText("Companion Plaza").click();
  await expect(app.page.getByTestId("group-chat").getByText("missed while offline")).toBeVisible({ timeout: 30_000 });
  await contact.context.close();

  // Offline peer comes back online and catches up over companion-sync/1.
  await setOnline(companion, true);
  await companion.page.goto("/#/profile");
  await expect(companion.page.getByTestId("companion-peer-status")).toHaveAttribute("data-connected", "true", { timeout: 45_000 });
  await companion.page.getByTestId("companion-sync-peer").click();
  await expect(companion.page.getByTestId("companion-sync-done")).toBeVisible({ timeout: 20_000 });
  await expect(companion.page.getByTestId("companion-peer-cursors")).toHaveText(/0 pending · [1-9]\d* scopes/);

  await companion.page.getByTestId("sidebar").getByText("Companion Plaza").click();
  await expect(companion.page.getByTestId("group-chat").getByText("missed while offline")).toBeVisible({ timeout: 30_000 });

  // Revoking the companion closes the channel and removes the peer immediately.
  await app.page.goto("/#/profile");
  await app.page.getByTestId("companion-revoke").click();
  await app.page.getByTestId("companion-revoke-confirm").click();
  await expect(app.page.getByTestId("companion-peer-row")).toHaveCount(0);
});
