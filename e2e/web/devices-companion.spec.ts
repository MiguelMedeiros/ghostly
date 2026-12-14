import { chat, connect, expect, link, say, test, type Peer } from "../support/fixtures";

/**
 * Companion peer pairing and encrypted catch-up sync (WISP 07, companion-sync/1).
 * Two browser contexts act as two active companion-enabled peers of the person, and a third is a contact in a live
 * WebRTC 1:1 chat. Both peers stay active simultaneously (neither enters Standby), scopes sync across the authenticated
 * companion channel, and a message sent over live WebRTC while one peer was offline (with the contact closed before
 * reconnect) catches up exclusively over companion-sync/1. Revoking the peer closes the channel and removes it at once.
 */

async function setOnline(p: Peer, online: boolean): Promise<void> {
  await p.page.goto("/#/services");
  const toggle = p.page.getByTestId("online-toggle");
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-checked")) !== String(online)) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", String(online));
}

test("pairs a companion peer over companion-sync/1, stays active on both sides, catches up missed 1:1 messages exclusively over companion-sync/1, and revokes", { tag: ["@feature:devices.companion.app"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const [app, companion, contact] = await Promise.all([
    peer("app", { localStun: true }),
    peer("companion", { localStun: true }),
    peer("contact", { localStun: true }),
  ]);
  // Each step of the companion link goes to the console, so a trace of a peer that stays disconnected after going online
  // again names the one that stalled (a dial in its backoff, an offer never read, a handshake that never came).
  for (const p of [app, companion]) {
    await p.context.addInitScript(() => { (globalThis as { __ghostlyLinkTrace?: boolean }).__ghostlyLinkTrace = true; });
    await p.page.evaluate(() => { (globalThis as { __ghostlyLinkTrace?: boolean }).__ghostlyLinkTrace = true; });
  }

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
  await app.page.getByTestId("companion-pair-confirm-submit").click();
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
  await companion.page.getByTestId("companion-pair-confirm-submit").click();

  // Both peers connect over companion-sync/1 while remaining active (neither switches to Standby).
  await expect(app.page.getByTestId("companion-peer-status")).toHaveAttribute("data-connected", "true", { timeout: 45_000 });
  await expect(companion.page.getByTestId("companion-peer-status")).toHaveAttribute("data-connected", "true", { timeout: 45_000 });
  await expect(app.page.getByTestId("device-standby")).toHaveCount(0);
  await expect(companion.page.getByTestId("device-standby")).toHaveCount(0);

  // Establish a live Peer-to-Peer WebRTC 1:1 chat between app and contact.
  await app.page.goto("/#/");
  await link(app, contact);
  await connect(app, contact);

  const sharedSession = await app.page.evaluate(() => {
    const id = location.hash.replace(/^#\/chat\//, "").split("?")[0]!;
    const raw = localStorage.getItem(`ghostly_${id}`);
    if (!raw) throw new Error(`Missing session ghostly_${id}`);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      id,
      emptyJson: JSON.stringify({ ...parsed, messages: [], lastSyncAt: 0 }),
    };
  });

  // Take companion offline, give it the empty 1:1 chat key material, send a live WebRTC message from contact to app,
  // and close contact completely so companion-sync/1 from app is the ONLY path that can deliver the message.
  await setOnline(companion, false);
  await companion.page.evaluate(({ id, emptyJson }) => {
    localStorage.setItem(`ghostly_${id}`, emptyJson);
    window.dispatchEvent(new Event("session-updated"));
  }, sharedSession);

  await say(contact, "missed while offline");
  await expect(chat(app).getByText("missed while offline")).toBeVisible({ timeout: 30_000 });
  await contact.context.close();

  // Offline peer comes back online and catches up exclusively over companion-sync/1.
  await setOnline(companion, true);
  await companion.page.goto("/#/profile");
  await expect(companion.page.getByTestId("companion-peer-status")).toHaveAttribute("data-connected", "true", { timeout: 45_000 });
  await companion.page.getByTestId("companion-sync-peer").click();
  await expect(companion.page.getByTestId("companion-sync-done")).toBeVisible({ timeout: 20_000 });
  await expect(companion.page.getByTestId("companion-peer-cursors")).toHaveText(/Changes to send: 0 · Synced: [1-9]\d*/);

  await companion.page.goto(`/#/chat/${sharedSession.id}`);
  await expect(chat(companion).getByText("missed while offline")).toBeVisible({ timeout: 30_000 });

  // Revoking the companion closes the channel and removes the peer immediately.
  await app.page.goto("/#/profile");
  await app.page.getByTestId("companion-revoke").click();
  await app.page.getByTestId("companion-revoke-confirm").click();
  await expect(app.page.getByTestId("companion-peer-row")).toHaveCount(0);
});
