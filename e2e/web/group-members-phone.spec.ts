import { expect, say, test, type Peer } from "../support/fixtures";

/**
 * On a phone the admin's members list names each member beside Hand over admin and Remove. The key label kept its width
 * and the name gave way, down to nothing: the admin saw a key fragment next to Remove, not who it removes. Then the
 * two buttons still left the name ~7 characters ("Beatriz A…"): they go under it when the row is too narrow.
 */
async function setName(peer: Peer, name: string): Promise<void> {
  await peer.page.goto("/#/profile");
  await peer.page.getByTestId("account-nickname").fill(name);
  await expect(peer.page.getByTestId("account-nickname")).toHaveValue(name);
  await peer.page.goto("/#/");
  await expect(peer.page.getByTitle("New Chat")).toBeVisible();
}

/**
 * A long name and the member's key on a phone: both whole, the key going under the name, left to right in Arabic too.
 * The key gave way to the name and was cut: its end in English ("dmqaky...btoz…"), the part the @ list and the
 * buttons of two members with one name tell them apart by; its start in Arabic ("…qaky...btoz6y"), the part a contact
 * with no name goes by.
 */
test("on a phone the members list shows a member's long name and whole key, in English and Arabic", { tag: ["@feature:groups.remove-member", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  test.setTimeout(5 * 60_000);
  const [admin, member] = await Promise.all([peer("key-admin", { mobile: true, viewport: { width: 375, height: 812 } }), peer("key-member")]);
  await setName(member, "Bartolomeu Figueiredo");
  await admin.page.getByTestId("sidebar-new-more").click();
  await admin.page.getByTestId("new-group").click();
  await admin.page.getByTestId("new-group-name").fill("Book club");
  await admin.page.getByTestId("new-group-create").click();
  const share = admin.page.getByTestId("group-share-dialog");
  const url = await share.getByTestId("group-link-url").inputValue();
  await share.getByTestId("group-share-done").click();
  await member.page.goto(url);
  await expect(member.page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 180_000 });
  await say(member, "hi");
  await expect(admin.page.getByTestId("group-chat").getByText("hi", { exact: true })).toBeVisible({ timeout: 120_000 });

  for (const language of ["en", "ar"]) {
    if (language !== "en") {
      await admin.page.keyboard.press("Escape");
      await expect(admin.page.getByTestId("group-members-dialog")).toHaveCount(0);
      await admin.page.evaluate((language) => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
      }, language);
      await admin.page.reload();
      await expect(admin.page.locator("html")).toHaveAttribute("dir", "rtl");
    }
    await admin.page.getByTestId("group-members").click();
    const row = admin.page.getByTestId("group-member").filter({ hasText: "Bartolomeu Figueiredo" });
    const key = row.getByTestId("group-member-key");
    const memberKey = (await row.getAttribute("data-key"))!;
    await expect(key).toHaveText(`${memberKey.slice(0, 6)}...${memberKey.slice(-6)}`);
    // Drawn whole, its first letter on the left, and the name beside or above it whole too.
    const drawn = (el: HTMLElement) => {
      const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 1);
      const first = range.getBoundingClientRect(), box = el.getBoundingClientRect();
      return { whole: el.scrollWidth <= el.clientWidth + 1, firstOnLeft: first.left <= box.left + 1 };
    };
    await expect.poll(() => key.evaluate(drawn), { message: `${language}: the key` }).toEqual({ whole: true, firstOnLeft: true });
    await expect.poll(() => row.getByTestId("group-member-name").evaluate(el => el.scrollWidth <= el.clientWidth + 1), { message: `${language}: the name` }).toBe(true);
    const [keyBox, dialogBox] = await Promise.all([key.boundingBox(), admin.page.getByTestId("group-members-dialog").boundingBox()]);
    expect(keyBox!.x).toBeGreaterThanOrEqual(dialogBox!.x);
    expect(keyBox!.x + keyBox!.width).toBeLessThanOrEqual(dialogBox!.x + dialogBox!.width);
  }
});

test("on a phone the admin's members list shows each member's name",{ tag: ["@feature:groups.remove-member", "@feature:app.mobile-layout"] }, async ({ peer }, testInfo) => {
  test.setTimeout(5 * 60_000);
  const [admin, member] = await Promise.all([peer("names-admin", { mobile: true, viewport: { width: 375, height: 812 } }), peer("names-member")]);
  await setName(member, "Beatriz Albuquerque");
  await admin.page.getByTestId("sidebar-new-more").click();
  await admin.page.getByTestId("new-group").click();
  await admin.page.getByTestId("new-group-name").fill("Book club");
  await admin.page.getByTestId("new-group-create").click();
  const share = admin.page.getByTestId("group-share-dialog");
  const url = await share.getByTestId("group-link-url").inputValue();
  await share.getByTestId("group-share-done").click();
  await member.page.goto(url);
  await expect(member.page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 180_000 });
  await say(member, "hi");
  await expect(admin.page.getByTestId("group-chat").getByText("hi", { exact: true })).toBeVisible({ timeout: 120_000 });

  await admin.page.getByTestId("group-members").click();
  const row = admin.page.getByTestId("group-member").filter({ hasText: "Beatriz Albuquerque" });
  await expect(row.getByTestId("group-remove-member")).toBeVisible();
  await expect(row.getByTestId("group-make-admin")).toBeVisible();
  // The whole name shows: it is not cut short to make room for the buttons.
  const name = row.getByText("Beatriz Albuquerque", { exact: true });
  await expect.poll(() => name.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().width >= 100)).toBe(true);
  // The buttons are under it, inside the dialog, and still in reach.
  const [nameBox, removeBox, dialogBox] = await Promise.all([name.boundingBox(), row.getByTestId("group-remove-member").boundingBox(), admin.page.getByTestId("group-members-dialog").boundingBox()]);
  expect(removeBox!.y).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height - 1);
  expect(removeBox!.x + removeBox!.width).toBeLessThanOrEqual(dialogBox!.x + dialogBox!.width);

  // New link and Turn off end the shared link: a thumb's height each, on a row of their own under Share, Copy and Show QR.
  const link = admin.page.getByTestId("group-members-dialog").getByTestId("group-link");
  const [resetBox, disableBox, ...above] = await Promise.all(["group-link-reset", "group-link-disable", "group-link-share", "group-link-copy", "group-link-qr-toggle"].map(id => link.getByTestId(id).boundingBox()));
  for (const box of [resetBox, disableBox]) {
    expect(box!.height).toBeGreaterThanOrEqual(44);
    for (const other of above) expect(box!.y).toBeGreaterThanOrEqual(other!.y + other!.height);
  }
  expect(disableBox!.x - (resetBox!.x + resetBox!.width)).toBeGreaterThanOrEqual(8);
  // Share, Copy and Show QR are a thumb's height too (they were 24 to 28 px), and stay inside the dialog.
  for (const box of above) {
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x).toBeGreaterThanOrEqual(dialogBox!.x);
    expect(box!.x + box!.width).toBeLessThanOrEqual(dialogBox!.x + dialogBox!.width);
  }
  // Hand over admin, Remove and the close button are a thumb's height too (24 and 30 px), apart, and inside the dialog.
  const [promoteBox, removeTall, closeBox] = await Promise.all([row.getByTestId("group-make-admin").boundingBox(), row.getByTestId("group-remove-member").boundingBox(), admin.page.getByTestId("group-members-dialog").getByRole("button", { name: "Close" }).boundingBox()]);
  for (const box of [promoteBox, removeTall, closeBox]) {
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x + box!.width).toBeLessThanOrEqual(dialogBox!.x + dialogBox!.width);
  }
  expect(closeBox!.width).toBeGreaterThanOrEqual(44);
  expect(removeTall!.x - (promoteBox!.x + promoteBox!.width)).toBeGreaterThanOrEqual(8);
  await testInfo.attach("members-link-panel-375", { body: await admin.page.screenshot(), contentType: "image/png" });

  // Remove and Hand over admin, from the keyboard: closed, each question gives the focus back to the button that asked,
  // and to the list once the removed member's row is gone. It fell to the page.
  const remove = row.getByTestId("group-remove-member"), promote = row.getByTestId("group-make-admin");
  await remove.focus();
  await admin.page.keyboard.press("Enter");
  await expect(admin.page.getByTestId("group-remove-dialog")).toBeVisible();
  await admin.page.keyboard.press("Escape");
  await expect(admin.page.getByTestId("group-remove-dialog")).toHaveCount(0);
  await expect(remove).toBeFocused();
  await promote.focus();
  await admin.page.keyboard.press("Enter");
  await expect(admin.page.getByTestId("group-make-admin-dialog")).toBeVisible();
  await admin.page.keyboard.press("Escape");
  await expect(promote).toBeFocused();
  await remove.focus();
  await admin.page.keyboard.press("Enter");
  await admin.page.getByTestId("group-remove-confirm").click();
  await expect(row).toHaveCount(0, { timeout: 60_000 });
  await expect(admin.page.getByTestId("group-member-list")).toBeFocused();
  await expect(admin.page.getByTestId("group-members-dialog")).toBeVisible();
});
