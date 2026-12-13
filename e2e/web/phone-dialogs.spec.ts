import { createLink } from "@ghostly/core";
import type { Locator } from "@playwright/test";
import { serveStore } from "../support/appStore";
import { composerRow } from "../support/composer";
import { expect, test } from "../support/fixtures";
import { iosKeyboard, keyboard } from "../support/keyboard";
import { pair } from "../support/paired";

/**
 * Dialogs and sheets on an iPhone with the keyboard up. iOS keeps the page's height and only shortens what is
 * visible (e2e/support/keyboard.ts plays that here), so a dialog centred in the page, or a sheet standing on its
 * bottom edge, had its buttons and fields under the keyboard.
 */
const PHONE = { width: 390, height: 844 };
const KEYBOARD = 336;
const VISIBLE = PHONE.height - KEYBOARD;

async function within(locator: Locator, bottom: number) {
  await expect.poll(async () => { const box = (await locator.boundingBox())!; return box.y >= 0 && box.y + box.height <= bottom + 1; }).toBe(true);
}

test("on an iPhone: a dialog and a sheet stand above the keyboard, and back where they were once it closes", { tag: ["@feature:app.mobile-layout", "@feature:groups.create"] }, async ({ peer }) => {
  const { page } = await peer("alice", { mobile: true, viewport: PHONE });
  await iosKeyboard(page);
  await expect(page.getByTitle("New Chat")).toBeVisible();

  // New group: its name field has the focus, and Create must stay in reach while typing it.
  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  const dialog = page.getByTestId("new-group-dialog");
  await expect(page.getByTestId("new-group-name")).toBeFocused();
  await keyboard(page, KEYBOARD);
  await within(dialog, VISIBLE);
  await within(page.getByTestId("new-group-name"), VISIBLE);
  await page.getByTestId("new-group-name").fill("Ghosts");
  await page.getByTestId("new-group-create").scrollIntoViewIfNeeded();
  await within(page.getByTestId("new-group-create"), VISIBLE);
  await keyboard(page, 0);
  await expect.poll(async () => { const box = (await dialog.boundingBox())!; return box.y + box.height / 2; }).toBeGreaterThan(VISIBLE / 2 + 50);
  await page.keyboard.press("Escape");

  // A sheet (New wallet) stands on the keyboard, not on the bottom edge under it.
  await page.getByTestId("mobile-tabs").getByRole("button", { name: "Wallets" }).click();
  await page.getByTestId("wallet-add").click();
  const sheet = page.getByTestId("new-wallet");
  await expect(sheet).toBeVisible();
  await keyboard(page, KEYBOARD);
  await within(sheet, VISIBLE);
  await keyboard(page, 0);
  await expect.poll(async () => { const box = (await sheet.boundingBox())!; return Math.round(box.y + box.height); }).toBe(PHONE.height);
});

for (const screen of [{ name: "an iPhone on its side", width: 874, height: 402, keyboard: 200 }, { name: "an iPad mini on its side", width: 1133, height: 744, keyboard: 360 }]) {
  test(`${screen.name}: a dialog stands above the keyboard, its button in reach`, { tag: ["@feature:app.mobile-layout", "@feature:groups.create", "@feature:chat.forward"] }, async ({ peer }) => {
    // From 768px two panes take what the keyboard leaves, and dialogs stayed centred on the whole screen: New group's
    // Create and Forward's Send sat under the keyboard, out of reach until it was put away.
    const visible = screen.height - screen.keyboard;
    const { page } = await peer("side", { mobile: true, viewport: { width: screen.width, height: screen.height } });
    await iosKeyboard(page);
    await expect(page.getByTitle("New Chat").first()).toBeVisible();

    await page.getByTestId("sidebar-new-more").first().click();
    await page.getByTestId("new-group").click();
    await expect(page.getByTestId("new-group-name")).toBeFocused();
    await keyboard(page, screen.keyboard);
    await within(page.getByTestId("new-group-dialog"), visible);
    await within(page.getByTestId("new-group-name"), visible);
    await page.getByTestId("new-group-create").scrollIntoViewIfNeeded();
    await within(page.getByTestId("new-group-create"), visible);
    await keyboard(page, 0);
    await page.keyboard.press("Escape");

    await page.getByTitle("New Chat").first().click();
    const input = page.getByPlaceholder("Message…");
    await input.fill("to pass on");
    await input.press("Enter");
    await input.blur();
    await page.getByTestId("message-options").first().click();
    await page.getByTestId("message-forward").click();
    await expect(page.getByTestId("forward-search")).toBeFocused();
    await keyboard(page, screen.keyboard);
    await within(page.getByTestId("forward-dialog"), visible);
    await page.getByTestId("forward-send").scrollIntoViewIfNeeded();
    await within(page.getByTestId("forward-send"), visible);
    // Back in the middle of the screen once the keyboard goes.
    await keyboard(page, 0);
    await expect.poll(async () => { const box = (await page.getByTestId("forward-dialog").boundingBox())!; return box.y + box.height > visible; }).toBe(true);
  });
}

for (const phone of [{ width: 402, height: 874, keyboard: 336 }, { width: 375, height: 667, keyboard: 260 }]) {
  test(`on an iPhone ${phone.width}×${phone.height}: the lock screen's password and Unlock stand above the keyboard`, { tag: ["@feature:app.mobile-layout", "@feature:settings.lock.startup"] }, async ({ peer }) => {
    // Centred in the whole screen, the field and Unlock sat under the keyboard (an iPhone 17's Unlock 4px into it, a
    // small iPhone's field too). At start the app that keeps the visible height is not there until it is unlocked.
    const { page } = await peer("lock-phone", { mobile: true, viewport: { width: phone.width, height: phone.height } });
    await page.goto("/#/settings/privacy");
    await page.getByRole("switch", { name: "Lock Screen" }).click();
    await page.getByLabel("New password", { exact: true }).fill("phone secret");
    await page.getByLabel("Confirm password", { exact: true }).fill("phone secret");
    await page.getByRole("button", { name: "Set password" }).click();
    await expect(page.getByText("Password set successfully")).toBeVisible();

    await iosKeyboard(page);
    await expect(page.getByText("Ghostly is locked")).toBeVisible();
    const field = page.getByPlaceholder("Password");
    await field.focus();
    await keyboard(page, phone.keyboard);
    await within(field, phone.height - phone.keyboard);
    await within(page.getByRole("button", { name: "Unlock" }), phone.height - phone.keyboard);

    await field.fill("phone secret");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByText("Ghostly is locked")).toHaveCount(0);
  });
}

for (const screen of [{ name: "an iPad mini on its side", width: 1133, height: 744, keyboard: 360, bar: 66 }, { name: "an iPhone on its side", width: 874, height: 402, keyboard: 200, bar: 68 }]) {
  test(`${screen.name}: two panes, and the message field stands above the keyboard`, { tag: ["@feature:app.mobile-layout", "@feature:app.responsive"] }, async ({ peer }) => {
    // From 768px the app shows two panes, and they kept the screen's height with the keyboard up: the message field
    // was under it. In the iOS Simulator (iPad mini on its side) Safari scrolled the whole page to reach the field,
    // and left it scrolled, a blank band under the panes, once the keyboard went.
    const { page } = await peer("tablet", { mobile: true, viewport: { width: screen.width, height: screen.height } });
    await iosKeyboard(page);
    await page.getByTitle("New Chat").first().click();
    const input = page.getByPlaceholder("Message…");
    await input.focus();
    // Under 16px, iOS zooms into the field on focus and the page stays zoomed: the panes' fields are 16px on a touch screen.
    expect(await input.evaluate((field) => parseFloat(getComputedStyle(field).fontSize))).toBeGreaterThanOrEqual(16);
    await keyboard(page, screen.keyboard);
    await within(input, screen.height - screen.keyboard);
    await within(page.getByTestId("chat-options"), screen.height - screen.keyboard);
    await keyboard(page, 0);
    await expect.poll(async () => { const box = (await input.boundingBox())!; return box.y + box.height > screen.height - screen.keyboard; }).toBe(true);

    // A hardware keyboard: iOS shows only its shortcut bar (66-68px in the Simulator), too short to be taken for a
    // keyboard, and it covered the message field. While a field has the focus, it counts.
    await keyboard(page, screen.bar);
    await within(input, screen.height - screen.bar);
    await keyboard(page, 0);
    await input.blur();
    // With nothing focused, a gap that small is a toolbar sliding away: the panes keep the screen's height.
    await keyboard(page, screen.bar);
    await expect.poll(async () => { const box = (await input.boundingBox())!; return box.y + box.height > screen.height - screen.bar; }).toBe(true);
  });
}

for (const screen of [{ name: "an iPhone on its side", width: 874, height: 402, keyboard: 200 }, { name: "an iPad mini on its side", width: 1133, height: 744, keyboard: 360 }]) {
  test(`${screen.name}: a dialog that is not a <dialog> keeps its field and button above the keyboard`, { tag: ["@feature:app.mobile-layout", "@feature:apps.page", "@feature:proofs.ssh.github"] }, async ({ peer }) => {
    // From 768px no sheet rule moves these panels: centred in a layer over the whole screen, which iOS keeps under the
    // keyboard, the URL field and Check (Apps → Add), the account field and Start (Add identity) were under it.
    const visible = screen.height - screen.keyboard;
    const { page } = await peer("side-dialogs", { mobile: true, viewport: { width: screen.width, height: screen.height } });
    await iosKeyboard(page);
    await page.goto("/#/apps");
    await page.getByTestId("apps-add").click();
    const url = page.getByTestId("apps-add-url");
    await expect(url).toBeFocused();
    await keyboard(page, screen.keyboard);
    await within(url, visible);
    await page.getByTestId("apps-add-check").scrollIntoViewIfNeeded();
    await within(page.getByTestId("apps-add-check"), visible);
    await keyboard(page, 0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("apps-add-dialog")).toHaveCount(0);

    await page.goto("/#/identities");
    await page.getByTestId("identities-new").click();
    const add = page.getByTestId("add-identity");
    await add.getByTestId("add-identity-ssh-github").click();
    const subject = add.getByTestId("add-identity-subject");
    await subject.focus();
    await keyboard(page, screen.keyboard);
    await within(add, visible);
    await subject.scrollIntoViewIfNeeded();
    await within(subject, visible);
    await subject.fill("octo-cat");
    await add.getByTestId("add-identity-start").scrollIntoViewIfNeeded();
    await within(add.getByTestId("add-identity-start"), visible);

    // Keyboard down: centred in the whole screen again.
    await keyboard(page, 0);
    await expect.poll(async () => { const box = (await add.boundingBox())!; return box.y + box.height > visible; }).toBe(true);
  });
}

test("an iPhone with a hardware keyboard: the message field stays above the shortcut bar when the phone turns", { tag: ["@feature:app.mobile-layout", "@feature:app.responsive"] }, async ({ peer }) => {
  // Turned with the bar up, iOS reports the whole screen again a moment later and keeps it while the bar stays over
  // the field (iOS 26 Simulator, installed app: 402 of 402 on its side with the bar showing; r6c saw "68px short").
  const BAR = 68;
  const { page } = await peer("turning", { mobile: true, viewport: { width: 402, height: 874 } });
  await iosKeyboard(page);
  await page.getByTitle("New Chat").first().click();
  const input = page.getByPlaceholder("Message…");
  await input.focus();
  await keyboard(page, BAR);
  await within(input, 874 - BAR);

  await page.setViewportSize({ width: 874, height: 402 });
  await keyboard(page, 0);
  await within(input, 402 - BAR);
  await page.setViewportSize({ width: 402, height: 874 });
  await within(input, 874 - BAR);

  // Done: the field loses the focus and the bar goes.
  await input.blur();
  await expect.poll(async () => { const box = (await input.boundingBox())!; return box.y + box.height > 874 - BAR; }).toBe(true);
});

test("on an iPhone: a message's quick bar opened while typing puts the keyboard down", { tag: ["@feature:app.mobile-layout", "@feature:chat.reactions", "@feature:app.menus"] }, async ({ peer }) => {
  const { page } = await peer("hold-typing", { mobile: true, viewport: PHONE });
  await iosKeyboard(page);
  // iOS moves no focus to a button from a timer (the long press): the quick bar's first reaction took none, and the
  // message field kept it, the keyboard up over the bar's rows and the keys going into the field behind it (iOS 26
  // Simulator). Chromium would move it, so the page plays iOS here.
  await page.evaluate(() => { HTMLButtonElement.prototype.focus = () => {}; });
  await page.getByTitle("New Chat").first().click();
  const input = page.getByPlaceholder("Message…");
  await input.fill("hold me while typing");
  await input.press("Enter");
  await expect(input).toBeFocused();
  await keyboard(page, KEYBOARD);

  const row = page.locator(".chat-wallpaper [data-message-row]").filter({ hasText: "hold me while typing" }).last();
  // The text shows at once in a row of its own (useChat's sending row), which takes no reaction; the engine's row takes
  // its place once it has stored it. A press on the first is lost with it: pressed once the row that takes one is there.
  await expect(row.getByTestId("message-react-action")).toBeAttached();
  const box = (await row.boundingBox())!;
  const at = { pointerType: "touch", button: 0, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, bubbles: true };
  await row.dispatchEvent("pointerdown", at);
  // Held until the bar is up, as a finger is.
  await expect(page.getByTestId("reaction-bar")).toBeVisible();
  await row.dispatchEvent("pointerup", at);
  await expect(page.getByTestId("reaction-bar")).toBeVisible();
  await expect(input).not.toBeFocused();
});

test("an iPhone on its side with the keyboard up: the floating card is never over the field it is about", { tag: ["@feature:app.mobile-layout", "@feature:settings.lock.password"] }, async ({ peer }) => {
  // About 200px are left above the keyboard: the card at the page's bottom covered the refocused password field and
  // the error line under it (r9e, iPhone Air Simulator).
  const SIDE = { width: 874, height: 402 }, KEYS = 200;
  const { page } = await peer("lock-side", { mobile: true, viewport: SIDE });
  await iosKeyboard(page);
  await page.goto("/#/settings/privacy");
  await page.getByRole("switch", { name: "Lock Screen" }).click();
  const field = page.getByTestId("settings-password-new");
  await field.fill("boo");
  await page.getByTestId("settings-password-confirm").fill("boo");
  await field.focus();
  await keyboard(page, KEYS);
  await page.getByRole("button", { name: "Set password" }).click();
  const card = page.getByTestId("settings-notice");
  await expect(card).toContainText("Password not set");
  await expect(field).toBeFocused();
  const error = page.getByTestId("settings-password-new-error");
  await expect(error).toBeVisible();

  const clear = async (visible: number) => {
    const [c, f, e] = await Promise.all([card, field, error].map((at) => at.boundingBox({ timeout: 500 }).catch(() => null)));
    if (!c || !f || !e) return "not drawn";
    const over = (b: typeof c) => c.x < b.x + b.width && b.x < c.x + c.width && c.y < b.y + b.height && b.y < c.y + c.height;
    if (over(f)) return "over the field";
    if (over(e)) return "over its error";
    if (c.y < 0 || c.y + c.height > visible + 1) return "out of the visible area";
    return "clear";
  };
  // Within the card's five seconds.
  await expect.poll(() => clear(SIDE.height - KEYS), { timeout: 4_000 }).toBe("clear");
  // With the keyboard down, refused again: a new card, clear of the field too.
  await keyboard(page, 0);
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(field).toBeFocused();
  await expect.poll(() => clear(SIDE.height), { timeout: 4_000 }).toBe("clear");
});

for (const phone of [{ width: 390, height: 844, keyboard: 336 }, { width: 375, height: 667, keyboard: 260 }]) {
  test(`on an iPhone ${phone.width}×${phone.height}: Apps → Add stands on the keyboard, its link field and Check in view`, { tag: ["@feature:app.mobile-layout", "@feature:apps.page"] }, async ({ peer }) => {
    // It stood on the page's bottom edge, which iOS keeps under the keyboard: the field typed into and Check were under it.
    const visible = phone.height - phone.keyboard;
    const { page } = await peer("add-app", { mobile: true, viewport: { width: phone.width, height: phone.height } });
    await iosKeyboard(page);
    await page.goto("/#/apps");
    await page.getByTestId("apps-add").click();
    await expect(page.getByTestId("apps-add-url")).toBeFocused();
    await keyboard(page, phone.keyboard);
    await within(page.getByTestId("apps-add-dialog"), visible);
    await within(page.getByTestId("apps-add-url"), visible);
    await within(page.getByTestId("apps-add-check"), visible);
    // On the bottom edge again once the keyboard goes.
    await keyboard(page, 0);
    await expect.poll(async () => { const box = (await page.getByTestId("apps-add-dialog").boundingBox())!; return Math.round(box.y + box.height); }).toBe(phone.height);
  });
}

test("on a phone, a sheet narrower than the screen stands in its middle", { tag: ["@feature:app.mobile-layout", "@feature:invite.qr.show"] }, async ({ peer }) => {
  // A sheet whose dialog caps its width sat on the left edge, the page showing in the gap on its right: the invite QR
  // (384px) on every upright phone from 390px, and on its side New wallet (576px), Add identity, Apps → Add.
  const { page } = await peer("sheet-middle", { mobile: true, viewport: { width: 430, height: 932 } });
  const centred = async (sheet: Locator, width: number) => {
    await expect(sheet).toBeVisible();
    await expect.poll(async () => { const box = (await sheet.boundingBox())!; return Math.abs(box.x - (width - box.x - box.width)) <= 1; }).toBe(true);
  };
  await page.getByTitle("New Chat").first().click();
  await page.getByTestId("chat-options").click();
  if (!(await page.getByTestId("chat-invite-qr").isVisible())) await page.getByTestId("chat-more-open").click();
  await page.getByTestId("chat-invite-qr").click();
  await centred(page.getByTestId("link-qr"), 430);
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 667, height: 375 });
  await page.goto("/#/");
  await page.getByTestId("mobile-tabs").getByRole("button", { name: "Wallets" }).click();
  await page.getByTestId("wallet-add").click();
  await centred(page.getByTestId("new-wallet"), 667);
});

test.describe("an iPhone held upright: a dialog that is not a <dialog>", () => {
  // From 768px its layer ends where the keyboard starts; upright it stayed centred on the whole screen, which iOS keeps
  // under the keyboard: Set status's Save (about 690px down) and Delete profile's Delete under a keyboard from 508px.
  const NOTCH = { top: 47, bottom: 34, left: 0, right: 0 };
  /** Where each one is: below the notch, above the keyboard, and a tap at its middle reaches it. */
  const reach = async (parts: Record<string, Locator>) => {
    const out: Record<string, string> = {};
    for (const [name, locator] of Object.entries(parts)) {
      out[name] = await locator.evaluate((element, [top, bottom]) => {
        const box = element.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        const tappable = !!hit && (hit === element || element.contains(hit));
        return box.top >= top - 1 && box.bottom <= bottom + 1 && tappable ? "in view" : `${Math.round(box.top)}..${Math.round(box.bottom)} of ${top}..${bottom}${tappable ? "" : ", not tappable"}`;
      }, [NOTCH.top, VISIBLE] as const);
    }
    return out;
  };

  test("Set status and Delete profile keep their field and their button above the keyboard", { tag: ["@feature:app.mobile-layout", "@feature:chat.status.picker", "@feature:profiles.delete"] }, async ({ peer }) => {
    const { page } = await peer("upright-dialogs", { mobile: true, viewport: PHONE });
    await (await page.context().newCDPSession(page)).send("Emulation.setSafeAreaInsetsOverride", { insets: NOTCH });
    await iosKeyboard(page);
    await expect(page.getByTitle("New Chat").first()).toBeVisible();

    // Set status: Settings → Switch profile → Set status, and its text typed with the keyboard up.
    await page.getByTestId("mobile-tab-settings").click();
    await page.getByTestId("settings-profile-switch").click();
    await page.getByTestId("profile-switcher-status").click();
    const status = page.getByTestId("status-picker");
    const words = status.getByLabel("Status text");
    await words.focus();
    await keyboard(page, KEYBOARD);
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    await words.fill("on the train");
    const save = status.getByRole("button", { name: "Save", exact: true });
    await save.scrollIntoViewIfNeeded();
    await expect.poll(() => reach({ panel: status, save, cancel: status.getByRole("button", { name: "Cancel", exact: true }) })).toEqual({ panel: "in view", save: "in view", cancel: "in view" });
    await words.scrollIntoViewIfNeeded();
    await expect.poll(() => reach({ words })).toEqual({ words: "in view" });
    await test.info().attach("Set status, keyboard up", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    // Back in the middle of the screen once the keyboard goes.
    await keyboard(page, 0);
    await expect.poll(async () => { const box = (await status.boundingBox())!; return box.y + box.height > VISIBLE; }).toBe(true);
    await keyboard(page, KEYBOARD);
    await save.scrollIntoViewIfNeeded();
    await expect.poll(() => reach({ save })).toEqual({ save: "in view" });
    await save.click();
    await expect(status).toHaveCount(0);
    await keyboard(page, 0);

    // Delete profile: a second profile, then back to the first, since the one in use can't be deleted.
    await page.getByTestId("settings-profile-switch").click();
    await page.getByTestId("profile-switcher").getByTestId("profile-switcher-add").click();
    await page.getByTestId("profile-new-name").fill("Work");
    await page.getByTestId("profile-create").click();
    await expect(page.getByTestId("profile-name")).toHaveValue("Work", { timeout: 30_000 });
    await expect(page.getByTestId("profile-switch-splash")).toHaveCount(0, { timeout: 15_000 });
    await page.goto("/#/profile");
    await page.getByTestId("profile-row").filter({ hasText: "Personal" }).getByTestId("profile-switch").click();
    await expect(page.getByTestId("mobile-tab-settings")).toHaveAccessibleName(/Personal/, { timeout: 30_000 });
    await expect(page.getByTestId("profile-switch-splash")).toHaveCount(0, { timeout: 15_000 });
    await page.goto("/#/profile");
    await page.getByTestId("profile-row").filter({ hasText: "Work" }).getByTestId("profile-delete").click();
    const dialog = page.getByTestId("delete-profile");
    const typed = dialog.getByTestId("delete-profile-confirm");
    await typed.focus();
    await keyboard(page, KEYBOARD);
    await expect(page.locator("html")).toHaveAttribute("data-keyboard", "true");
    await typed.fill("Work");
    const go = dialog.getByTestId("delete-profile-go");
    await expect(go).toBeEnabled();
    await go.scrollIntoViewIfNeeded();
    await expect.poll(() => reach({ typed, go })).toEqual({ typed: "in view", go: "in view" });
    await test.info().attach("Delete profile, keyboard up", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await go.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("profile-row")).toHaveCount(1);
  });
});

for (const language of ["en", "ar"] as const) {
  test(`a phone on its side (${language}) with the keyboard up: Forward and Apps → Open keep their chat rows in reach and clear of side cutouts`, { tag: ["@feature:app.mobile-layout", "@feature:chat.forward", "@feature:apps.page", "@feature:apps.built-in"] }, async ({ peer }) => {
    const [alice, bob] = await Promise.all([
      peer(`picker-side-a-${language}`, { mobile: true, viewport: { width: 390, height: 844 } }),
      peer(`picker-side-b-${language}`),
    ]);
    await Promise.all([alice, bob].map(async (p) => {
      await serveStore(p.context, { files: new Map() });
      await p.context.addInitScript(() => { try { localStorage.setItem("ghostly-test-built-in-apps", "on"); } catch { /* opaque origin */ } });
      await p.page.reload();
    }));
    await pair(alice, bob);
    const page = alice.page;
    const chatUrl = page.url();

    const extra = createLink().mine;
    await page.evaluate(({ extra, language }) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
      const id = "seedforward000000000000000000001";
      localStorage.setItem(`ghostly_${id}`, JSON.stringify({
        id, mySeedB64: extra.seedB64, peerPubKeyB64: extra.peerPubKeyZ32, encKeyB64: extra.encKeyB64,
        peerNick: "Zoe", messages: [{ id: "m0", sender: "me", timestamp: Date.now() - 5_000, text: "Pass me on", delivery: "delivered" }],
        createdAt: Date.now() - 10_000,
      }));
      localStorage.setItem(`ghostly_join_${id}`, "true");
    }, { extra, language });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
    await iosKeyboard(page);

    // Install Chess once so Apps → Open brings up AppChatPicker.
    await page.goto(chatUrl);
    await (await composerRow(page, "composer-apps")).click();
    await page.getByTestId("chat-apps").getByTestId("chat-built-in-app-open").click();
    await page.getByTestId("app-install").getByTestId("app-install-confirm").click();
    await expect(page.getByTestId("mini-app")).toBeVisible();
    await page.getByTestId("mini-app-close").click();
    await expect(page.getByTestId("mini-app")).toBeHidden();

    const cdp = await page.context().newCDPSession(page);
    const CUTOUTS = { top: 24, bottom: 21, left: 47, right: 62 };
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: CUTOUTS });

    // On 568×320 with a 62 px side cutout, Forward stays inside both horizontal safe areas.
    await page.setViewportSize({ width: 568, height: 320 });
    await page.goto("/#/chat/seedforward000000000000000000001");
    await page.getByTestId("message-options").first().click({ force: true });
    await page.getByTestId("message-forward").click();
    const fwd568 = (await page.getByTestId("forward-dialog").boundingBox())!;
    expect(fwd568.x).toBeGreaterThanOrEqual(CUTOUTS.left - 0.5);
    expect(fwd568.x + fwd568.width).toBeLessThanOrEqual(568 - CUTOUTS.right + 0.5);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("forward-dialog")).toHaveCount(0);

    for (const screen of [{ width: 667, height: 375, kb: 200 }, { width: 874, height: 402, kb: 200 }]) {
      const visible = screen.height - screen.kb;
      await page.setViewportSize({ width: screen.width, height: screen.height });
      await keyboard(page, 0);

      await page.goto("/#/chat/seedforward000000000000000000001");
      await page.getByTestId("message-options").first().click({ force: true });
      await page.getByTestId("message-forward").click();
      await expect(page.getByTestId("forward-search")).toBeFocused();
      await keyboard(page, screen.kb);
      await within(page.getByTestId("forward-dialog"), visible);
      const fwdRow = page.getByTestId("forward-target").first();
      await fwdRow.scrollIntoViewIfNeeded();
      await within(fwdRow, visible);
      await fwdRow.click();
      await expect(fwdRow).toHaveAttribute("aria-checked", "true");
      await page.getByTestId("forward-send").scrollIntoViewIfNeeded();
      await within(page.getByTestId("forward-send"), visible);
      await keyboard(page, 0);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("forward-dialog")).toHaveCount(0);

      await page.goto("/#/apps");
      await page.getByTestId("installed-app-open").first().click();
      const picker = page.getByTestId("app-chat-picker");
      await expect(page.getByTestId("app-chat-picker-search")).toBeFocused();
      await keyboard(page, screen.kb);
      expect(await picker.evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom))).toBe(20);
      await within(picker, visible);
      const pickRow = page.getByTestId("app-chat-picker-chat").first();
      await pickRow.scrollIntoViewIfNeeded();
      await within(pickRow, visible);
      await keyboard(page, 0);
      await page.keyboard.press("Escape");
      await expect(picker).toHaveCount(0);
    }
  });
}
