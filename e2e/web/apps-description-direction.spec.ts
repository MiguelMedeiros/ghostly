import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { STORE_URL, serveStore, testStore } from "../support/appStore";

/*
 * A publisher's or a store's own description, and the store's name Add found, read in their own direction but line up
 * with the page, as an app's title does (apps-title-direction.spec.ts). With `dir="auto"` alone a Latin description in
 * the Arabic app sat at the far left of its block, away from its caption ("From the publisher") and the rule beside it
 * on the right; an Arabic one in the English app sat at the far right.
 */
const PHONE = { width: 375, height: 812 };

async function useLanguage(page: Page, language: string): Promise<void> {
  await page.evaluate((language) => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
  }, language);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
}

/** How far a line's letters start from its box's start (the right in Arabic, the left in English), in px. */
async function fromStart(line: Locator, rtl: boolean): Promise<number> {
  await line.scrollIntoViewIfNeeded();
  return line.evaluate((element, rtl) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect(), box = element.getBoundingClientRect();
    return Math.round(rtl ? box.right - text.right : text.left - box.left);
  }, rtl);
}

for (const [language, description] of [["ar", "Chess for two, move by move, in your chat."], ["en", "شطرنج لاثنين، نقلة بنقلة، في دردشتك."]] as const) {
  test(`${language}: a description in the other direction, and Add's store name, start beside their caption`, { tag: ["@feature:apps.page", "@feature:app.i18n"] }, async ({ peer }) => {
    const rtl = language === "ar";
    const store = await testStore({ description });
    const ana = await peer("ana", { mobile: true, viewport: PHONE });
    await serveStore(ana.context, store);
    await ana.page.goto("/#/apps");
    await useLanguage(ana.page, language);

    // Add, a store found: its name and its own description.
    await ana.page.getByTestId("apps-add").click();
    await ana.page.getByTestId("apps-add-url").fill(STORE_URL);
    await ana.page.getByTestId("apps-add-check").click();
    const dialog = ana.page.getByRole("dialog");
    await expect(dialog.getByTestId("apps-add-store-confirm")).toBeVisible();
    const name = dialog.getByText(store.storeName, { exact: true });
    expect.soft(await fromStart(name, rtl), "Add: the store's name").toBeLessThanOrEqual(1);
    const storeText = dialog.getByText(description, { exact: true });
    expect.soft(await fromStart(storeText, rtl), "Add: the store's description").toBeLessThanOrEqual(1);

    // The install screen of its app: the publisher's description.
    await dialog.getByTestId("apps-add-store-confirm").click();
    const added = ana.page.getByTestId("app-store").filter({ hasText: store.storeName });
    const storeName = added.getByRole("button", { name: new RegExp(`^${store.storeName}`) });
    if (await storeName.getAttribute("aria-expanded") === "false") await storeName.click();
    await added.getByTestId("app-listing").filter({ hasText: store.title }).getByTestId("app-listing-install").click();
    const install = ana.page.getByTestId("app-install");
    await expect(install.getByTestId("app-install-confirm")).toBeVisible();
    const appText = install.getByText(description, { exact: true });
    expect.soft(await fromStart(appText, rtl), "install: the publisher's description").toBeLessThanOrEqual(1);
  });
}

/**
 * Where a line's last character sits against its first: "end" when after it in the line's reading order, "start" when
 * drawn on the side a reader starts from (the line read in the other direction).
 */
async function endMarkSide(text: Locator, line: number, rtl: boolean): Promise<"end" | "start"> {
  await text.scrollIntoViewIfNeeded();
  return text.evaluate((element, [line, rtl]) => {
    const node = element.firstChild!;
    const all = node.textContent!;
    const from = all.split("\n").slice(0, line).reduce((at, l) => at + l.length + 1, 0);
    const to = from + all.split("\n")[line]!.length;
    const box = (a: number) => { const range = document.createRange(); range.setStart(node, a); range.setEnd(node, a + 1); return range.getBoundingClientRect(); };
    const first = box(from), last = box(to - 1);
    return (rtl ? last.left < first.left : last.left > first.left) ? "end" : "start";
  }, [line, rtl] as const);
}

for (const language of ["en", "ar"] as const) {
  test(`${language}: a description with a line in each direction reads each line in its own`, { tag: ["@feature:apps.page", "@feature:app.i18n"] }, async ({ peer }) => {
    // English then Arabic, each line ending with "!": with `dir="auto"` alone the whole text took its first line's
    // direction, and the other line's "!" sat at that line's start.
    const description = "Chess for two, move by move!\nشطرنج لاثنين، نقلة بنقلة!";
    const store = await testStore({ description });
    const ana = await peer("ana", { mobile: true, viewport: PHONE });
    await serveStore(ana.context, store);
    await ana.page.goto("/#/apps");
    await useLanguage(ana.page, language);

    await ana.page.getByTestId("apps-add").click();
    await ana.page.getByTestId("apps-add-url").fill(STORE_URL);
    await ana.page.getByTestId("apps-add-check").click();
    const dialog = ana.page.getByRole("dialog");
    await expect(dialog.getByTestId("apps-add-store-confirm")).toBeVisible();
    const text = dialog.getByTestId("apps-add-store-description").locator("p[dir]");
    await expect(text).toHaveText(description, { useInnerText: false });
    expect.soft(await endMarkSide(text, 0, false), "the English line's ! at its end").toBe("end");
    expect.soft(await endMarkSide(text, 1, true), "the Arabic line's ! at its end").toBe("end");
    // Both still start beside the caption, at the page's start.
    expect.soft(await fromStart(text, language === "ar"), "the description at the caption's side").toBeLessThanOrEqual(1);
  });
}
