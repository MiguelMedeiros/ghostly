import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { STORE_URL, serveStore, testStore } from "../support/appStore";
import { composerRow } from "../support/composer";
import { type Peer, chat, expect, test } from "../support/fixtures";
import { pair } from "../support/paired";

/**
 * The main screens pass axe-core's WCAG 2.2 A and AA rules: no serious or critical finding (contrast, names, roles),
 * in every colour theme, light and dark, and left to right and right to left in the default one. The home screen, a
 * 1:1 chat with its ⋮ menu, a message's ⋮ and its delete confirmation, + menu and payment sheet, a group, the wallets
 * and New wallet, identities, settings, profile and services.
 * And the Apps screens on the suite's build (VITE_APPS_TEST), with the apps specs' test store: the Apps page, Add, the
 * install screen, the chat picker, + → Apps, the app's panel in a chat (beside it, and over it on a phone), the app card on
 * both sides, the app's details and Uninstall.
 */
test.describe.configure({ timeout: 6 * 60_000 });

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/**
 * Not checked yet: Label in Name (WCAG 2.5.3), which axe 4.14 turned from an experimental rule into a wcag21a one. The
 * brand link, the Profile place, the phone's Settings tab, the version link and the Apps page's app rows are named
 * otherwise than they read; it comes back on with their fix.
 */
const NOT_YET = ["label-content-name-mismatch"];

/** Language and light or dark as Settings keeps them, and a colour theme if given (else the default), the app reloaded in them. */
async function look(page: Page, language: string, scheme: "light" | "dark", colorTheme?: string): Promise<void> {
  await page.evaluate(([language, scheme, colorTheme]) => {
    const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language, colorScheme: scheme, theme: scheme, ...(colorTheme ? { colorTheme } : {}) }));
  }, [language, scheme, colorTheme]);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
  if (colorTheme) await expect(page.locator("html")).toHaveAttribute("data-color-theme", colorTheme);
  await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
}

/**
 * What axe finds serious or critical on the page as it is now, one line per rule and element. `frames: false` leaves
 * out what is inside the frames: an app's own page is its publisher's, not Ghostly's. axe still reads the frames (the
 * Playwright runner always goes into them, whatever its `iframes` option says), so the findings there are dropped
 * here: a node in a frame has one selector per document on its way, the frame's and then its own. The frame element
 * itself (its title) is in the top document, still checked.
 */
async function findings(page: Page, { frames = true }: { frames?: boolean } = {}): Promise<string[]> {
  // Past the colour transitions and the fade-ins, so contrast is read on the colours as they end: until a frame has
  // none running, since one may start while another ends. Not past the loops: those that end by themselves take half
  // a minute or more (a "connecting" dot, a spinner), and none is text. Never more than a second on one look nor ten
  // in all: an animation whose end is never told would hold the test until its timeout.
  await page.evaluate(async () => {
    const until = performance.now() + 10_000;
    while (performance.now() < until) {
      await new Promise(requestAnimationFrame);
      const running = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations === 1 && a.playState === "running");
      if (!running.length) return;
      await Promise.race([Promise.all(running.map((a) => a.finished.catch(() => {}))), new Promise((done) => setTimeout(done, 1000))]);
    }
  });
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).disableRules(NOT_YET).analyze();
  return violations.filter((v) => v.impact === "serious" || v.impact === "critical")
    .flatMap((v) => v.nodes.filter((n) => frames || n.target.length === 1).map((n) => `${v.id}: ${n.target.join(" ")} ${n.failureSummary?.split("\n").slice(1).join(" ").trim() ?? ""}`));
}

/** Alice paired with Bob, a message each way, and a group of hers: the chat's and the group's addresses on her page. */
async function chatAndGroup([alice, bob]: Peer[]): Promise<{ alice: Peer; chatUrl: string; groupUrl: string }> {
  await pair(alice, bob);
  const page = alice.page;
  const chatUrl = new URL(page.url()).hash;
  await page.getByPlaceholder("Message…").fill("hello there");
  await page.getByPlaceholder("Message…").press("Enter");
  await expect(bob.page.locator(".chat-wallpaper").getByText("hello there")).toBeVisible();
  await page.getByTestId("sidebar-new-more").click();
  await page.getByTestId("new-group").click();
  await page.getByTestId("new-group-name").fill("Ghosts");
  await page.getByTestId("new-group-create").click();
  await page.getByTestId("group-share-done").click();
  await expect(page.getByTestId("group-name")).toHaveText("Ghosts");
  return { alice, chatUrl, groupUrl: new URL(page.url()).hash };
}

/**
 * The main screens, each checked as it shows: the home screen, the chat with its ⋮, a message's ⋮ and its delete
 * confirmation, + and the payment sheet, the group, the wallets and New wallet, identities, settings, profile and
 * services. What axe finds, by screen.
 */
async function mainScreens(alice: Peer, chatUrl: string, groupUrl: string): Promise<Record<string, string[]>> {
  const page = alice.page;
  const found: Record<string, string[]> = {};
  const check = async (screen: string) => { const f = await findings(page); if (f.length) found[screen] = f; };

  await page.goto("/#/");
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await check("home");
  await page.goto(`/${chatUrl}`);
  await expect(page.getByTestId("connection-options")).toHaveAccessibleName(/ · /);
  await check("chat");
  await page.getByTestId("chat-options").click();
  await check("chat ⋮");
  await page.keyboard.press("Escape");
  // A message's ⋮ and its delete confirmation, its Delete at rest and hovered (red on a pink fill: 3.98:1 in light).
  const mine = chat(alice).locator("[data-message-row]").filter({ hasText: "hello there" }).last();
  await mine.hover();
  await mine.getByTestId("message-options").click();
  await check("message ⋮");
  // Its red Delete under the pointer: danger's own red read 3.8:1 on the Cyan dark row (#ea4335 on #142840).
  await page.getByTestId("message-delete-everyone").hover();
  await check("message ⋮, Delete hovered");
  await page.getByTestId("message-delete-everyone").click();
  await expect(page.getByTestId("message-delete-confirm")).toBeVisible();
  await check("delete confirmation");
  await page.getByTestId("message-delete-confirm").hover();
  await check("delete confirmation, hovered");
  await page.keyboard.press("Escape");
  await composerRow(page, "payment-button");
  await check("composer +");
  await (await composerRow(page, "payment-button")).click();
  await expect(page.getByTestId("payment-composer")).toBeVisible();
  await check("payment sheet");
  await page.keyboard.press("Escape");
  await page.goto(`/${groupUrl}`);
  await expect(page.getByTestId("group-name")).toHaveText("Ghosts");
  await check("group");
  for (const [path, ready] of [["wallet", "wallet"], ["identities", "identities-page"], ["settings", "settings-reduce-motion"], ["profile", "account-nickname"], ["services", "your-apps"]] as const) {
    await page.goto(`/#/${path}`);
    await expect(page.getByTestId(ready).first()).toBeVisible();
    await check(path);
    if (path === "wallet") {
      // Wallets → New: Mainnet and Testnet, each named in words ("Test money" in yellow, which a light page needs darker).
      await page.getByTestId("wallet-add").click();
      await expect(page.getByTestId("new-wallet")).toBeVisible();
      await check("new wallet");
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("new-wallet")).toHaveCount(0);
    }
  }
  return found;
}

for (const [language, scheme] of [["en", "light"], ["ar", "dark"]] as const) {
  test(`the main screens pass axe in ${scheme}, ${language}`, { tag: ["@feature:app.accessibility", "@feature:app.theme", "@feature:app.i18n"] }, async ({ peer }) => {
    const { alice, chatUrl, groupUrl } = await chatAndGroup(await Promise.all([peer(`axe-${language}-a`), peer(`axe-${language}-b`)]));
    await look(alice.page, language, scheme);
    expect(await mainScreens(alice, chatUrl, groupUrl)).toEqual({});
  });
}

// The other colour themes (Settings → Appearance), light and dark: their own greys, muted and secondary words and accents.
for (const colorTheme of ["classic", "purple", "monochrome"]) {
  test(`the main screens pass axe in the ${colorTheme} theme, light and dark`, { tag: ["@feature:app.accessibility", "@feature:app.theme"] }, async ({ peer }) => {
    const { alice, chatUrl, groupUrl } = await chatAndGroup(await Promise.all([peer(`axe-${colorTheme}-a`), peer(`axe-${colorTheme}-b`)]));
    const found: Record<string, Record<string, string[]>> = {};
    for (const scheme of ["light", "dark"] as const) {
      await look(alice.page, "en", scheme, colorTheme);
      const screens = await mainScreens(alice, chatUrl, groupUrl);
      if (Object.keys(screens).length) found[scheme] = screens;
    }
    expect(found).toEqual({});
  });
}

/**
 * A group's Mute menu, the popover at 1280 and the sheet on a 375 × 667 touch phone, with its "Still notify me when I'm
 * mentioned" row (only a group's has it): that row claimed `menuitemcheckbox`, a role valid only inside a `role=menu`,
 * which none of the app's menus is (aria-required-parent).
 */
for (const [language, scheme] of [["en", "light"], ["ar", "dark"]] as const) {
  test(`a group's Mute menu passes axe at 1280 and on a 375 phone in ${scheme}, ${language}`, { tag: ["@feature:app.accessibility", "@feature:groups.mentions.notify", "@feature:app.mobile-layout"] }, async ({ peer }) => {
    const found: Record<string, string[]> = {};
    for (const phone of [false, true]) {
      const { page } = await peer(`axe-mute-${language}-${phone ? "phone" : "wide"}`, phone ? { mobile: true, viewport: { width: 375, height: 667 } } : {});
      await page.getByTestId("sidebar-new-more").click();
      await page.getByTestId("new-group").click();
      await page.getByTestId("new-group-name").fill("Ghosts");
      await page.getByTestId("new-group-create").click();
      await page.getByTestId("group-share-dialog").getByTestId("group-share-done").click();
      await expect(page.getByTestId("group-name")).toHaveText("Ghosts");
      await look(page, language, scheme);
      await expect(page.getByTestId("group-name")).toHaveText("Ghosts");
      await page.getByTestId("group-options").click();
      await page.getByTestId("chat-mute-open").click();
      const menu = page.getByTestId("mute-menu");
      await expect(menu).toHaveAttribute("data-menu", phone ? "sheet" : "popover");
      await expect(menu.getByTestId("mute-mentions")).toHaveAttribute("aria-checked", "true");
      const f = await findings(page);
      if (f.length) found[phone ? "mute menu, 375 phone" : "mute menu, 1280"] = f;
    }
    expect(found).toEqual({});
  });
}

for (const [language, scheme] of [["en", "light"], ["ar", "dark"]] as const) {
  test(`the Apps screens pass axe in ${scheme}, ${language}`, { tag: ["@feature:app.accessibility", "@feature:apps.page", "@feature:apps.chat.card", "@feature:apps.view"] }, async ({ peer }) => {
    const store = await testStore();
    const [ana, bob] = await Promise.all([peer(`axe-apps-${language}-a`), peer(`axe-apps-${language}-b`)]);
    await Promise.all([serveStore(ana.context, store), serveStore(bob.context, store)]);
    await pair(ana, bob);
    const page = ana.page;
    const chatUrl = new URL(page.url()).hash;
    // One page reloads into its look at a time, and the chat is live again on both sides before the next and before Ana
    // opens the app: a card goes as a card only on the live link (on the DHT its text goes, and the card once the link
    // is back), so Bob's would read as its text. Both pages reloading at once once left WebRTC down for over a minute.
    for (const one of [ana, bob]) {
      await look(one.page, language, scheme);
      for (const p of [ana, bob]) await expect(p.page.getByTestId("connection-options")).toHaveAttribute("data-state", "connected", { timeout: 90_000 });
    }

    const found: Record<string, string[]> = {};
    const check = async (screen: string, on: Page = page, options?: { frames?: boolean }) => {
      const f = await findings(on, options);
      if (f.length) found[screen] = f;
    };

    // The Apps page with nothing yet, Add, the store it found, the store's listing.
    await page.goto("/#/apps");
    await expect(page.getByTestId("apps-none")).toBeVisible();
    await check("apps");
    await page.getByTestId("apps-add").click();
    await expect(page.getByTestId("apps-add-url")).toBeFocused();
    await check("add");
    await page.getByTestId("apps-add-url").fill(STORE_URL);
    await page.getByTestId("apps-add-check").click();
    await expect(page.getByTestId("apps-add-store")).toContainText(store.storeName);
    await check("add, a store");
    await page.getByTestId("apps-add-store-confirm").click();
    const listed = page.getByTestId("app-store").filter({ hasText: store.storeName });
    await expect(listed.getByTestId("app-listing-install")).toBeVisible();
    await check("apps, a store");

    // The install screen, its ⓘ open, then the app installed and the chat picker its Open shows.
    await listed.getByTestId("app-listing-install").click();
    const install = page.getByTestId("app-install");
    await expect(install.getByTestId("app-install-confirm")).toBeVisible();
    await check("install");
    await install.getByTestId("app-ip-line-info").click();
    await expect(install.getByTestId("app-ip-line-text")).toBeVisible();
    await check("install ⓘ");
    await install.getByTestId("app-install-confirm").click();
    await expect(page.getByTestId("installed-app")).toContainText(store.title);
    await check("apps, installed");
    await page.getByTestId("installed-app").getByTestId("installed-app-open").click();
    await expect(page.getByTestId("app-chat-picker")).toBeVisible();
    await check("chat picker");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("app-chat-picker")).toHaveCount(0);

    // + → Apps in the chat, the app's panel beside it, then the card it left.
    await page.goto(`/${chatUrl}`);
    await (await composerRow(page, "composer-apps")).click();
    await expect(page.getByTestId("chat-apps").getByTestId("chat-app-open")).toBeVisible();
    await check("+ → Apps");
    await page.getByTestId("chat-apps").getByTestId("chat-app-open").click();
    const app = page.getByTestId("mini-app");
    await expect(app.locator("iframe")).toBeVisible();
    // The card comes a moment after the panel, fading in, and + → Apps closes once it is sent: axe reads the chat at rest.
    await expect(chat(ana).getByTestId("app-card").getByTestId("app-card-open")).toBeVisible();
    await expect(page.getByTestId("chat-apps")).toHaveCount(0);
    await check("app panel", page, { frames: false });
    await app.getByTestId("mini-app-close").click();
    await expect(app).toBeHidden();
    await expect(chat(ana).getByTestId("app-card").getByTestId("app-card-open")).toBeVisible();
    await check("app card");

    // Bob's card, not checked yet, and the install screen it opens: sent by Ana, in none of his stores.
    const card = chat(bob).getByTestId("app-card");
    await expect(card.getByTestId("app-card-install")).toBeVisible();
    await check("contact's app card", bob.page);
    await card.getByTestId("app-card-install").click();
    await expect(bob.page.getByTestId("app-install").getByTestId("app-install-confirm")).toBeVisible();
    await check("install from a card", bob.page);

    // On a phone the panel covers the chat, a dialog; then the app's details and Uninstall, after which Add has the focus.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/${chatUrl}`);
    await chat(ana).getByTestId("app-card").getByTestId("app-card-open").click();
    await expect(app).toHaveAttribute("data-place", "phone");
    await expect(app.getByTestId("mini-app-back")).toBeFocused();
    await check("app panel, phone", page, { frames: false });
    await app.getByTestId("mini-app-close").click();
    await expect(app).toBeHidden();
    await page.goto("/#/apps");
    await page.getByTestId("installed-app").getByRole("button").first().click();
    await expect(page.getByTestId("app-details")).toBeVisible();
    await check("details");
    await page.getByTestId("app-uninstall-open").click();
    await expect(page.getByTestId("app-uninstall-confirm")).toBeVisible();
    await check("uninstall");
    await page.getByTestId("app-uninstall-confirm").click();
    await expect(page.getByTestId("installed-app")).toHaveCount(0);
    await expect(page.getByTestId("apps-add")).toBeFocused();
    expect(found).toEqual({});
  });
}

/**
 * Red words on Monochrome dark's #1a1a1a (its dialogs, panels and page): Add's refusal of a link and an app's Uninstall,
 * at rest and hovered. Danger's own red read 4.44:1 there, under the 4.5:1 small text needs.
 */
test("Add's refusal and an app's Uninstall pass axe in Monochrome dark", { tag: ["@feature:app.accessibility", "@feature:app.theme", "@feature:apps.page"] }, async ({ peer }) => {
  const store = await testStore();
  const { page, context } = await peer("axe-apps-monochrome");
  await serveStore(context, store);
  await look(page, "en", "dark", "monochrome");
  const found: Record<string, string[]> = {};
  const check = async (screen: string) => { const f = await findings(page); if (f.length) found[screen] = f; };

  await page.goto("/#/apps");
  await page.getByTestId("apps-add").click();
  await page.getByTestId("apps-add-url").fill("https://example.com/app.ghostlyapp");
  await page.getByTestId("apps-add-check").click();
  await expect(page.getByTestId("apps-add-error-title")).toHaveText("Apps come only from GitHub (raw.githubusercontent.com) or jsDelivr at a commit.");
  await check("add, a refused link");
  await page.getByTestId("apps-add-url").fill(STORE_URL);
  await page.getByTestId("apps-add-check").click();
  await page.getByTestId("apps-add-store-confirm").click();
  const listed = page.getByTestId("app-store").filter({ hasText: store.storeName });
  await listed.getByTestId("app-listing-install").click();
  await page.getByTestId("app-install-confirm").click();
  await page.getByTestId("installed-app").getByRole("button").first().click();
  await expect(page.getByTestId("app-details")).toBeVisible();
  await check("details");
  await page.getByTestId("app-uninstall-open").hover();
  await check("details, Uninstall hovered");
  expect(found).toEqual({});
});
