import AxeBuilder from "@axe-core/playwright";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { LAST_UPDATED_APPS } from "../app/privacy/updated";
import { PERMISSIONS, apps, clientLabel } from "../content/apps";
import { APPS_RELEASE, versionAtLeast } from "../lib/appsGate";
import { VERSION } from "../lib/release";

/**
 * The store pages, /apps and /apps/<name>.<publisher prefix> (app/apps/), and the release gate they sit behind
 * (lib/appsGate.ts). The build under test is served twice more, once as if the released Ghostly were 1.1 and once as if
 * it were 1.2 (GHOSTLY_SITE_RELEASE, honoured only beside GHOSTLY_STORE_FIXTURE): on 1.1 nothing of Apps exists, not
 * the pages, not a link, not a line of the privacy policy; on 1.2 they show the test store (e2e/fixtures/store), which
 * the build reads when GHOSTLY_STORE_FIXTURE is set (CI sets it).
 *
 * Only the pages rendered per visit (/apps, /privacy, the sitemap) follow the release a server is started with. The
 * prerendered ones (/, /developers, /wisps/...) keep the gate the build saw until they are revalidated: in production
 * that is the delay between a release and their Apps link (up to about 2 hours: the hourly page revalidation plus the
 * hourly cache of GitHub's answer, lib/latestRelease.ts). A test build reads VERSION (lib/release.ts).
 */

const site = join(__dirname, "..");
const snapshot = JSON.parse(readFileSync(join(site, "lib", "store-snapshot.json"), "utf8")) as { source: string };
const fixture = JSON.parse(readFileSync(join(site, "e2e", "fixtures", "store", "fixture.json"), "utf8")) as { key: string };
const PREFIX = { a: "jmbfdj6xdr6mp3op", b: "nsuz5d3mxqozm68b" };
const CHESS = `chess.${PREFIX.a}`;
const NOTES = `notes.${PREFIX.b}`;

/** Whether the build itself had the gate open: what its prerendered pages show, whichever release a server says. */
const BUILT_OPEN = versionAtLeast((process.env.GHOSTLY_STORE_FIXTURE && process.env.GHOSTLY_SITE_RELEASE) || VERSION, APPS_RELEASE);
/** A prerendered page that carries the nav and the footer. */
const PRERENDERED = "/developers";

/** A prerendered page links to Apps (nav and footer) exactly when the build had the gate open. */
async function expectBuildGate(page: Page, url: string) {
  await page.goto(url);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const links = await page.locator('a[href^="/apps"]').count();
  if (BUILT_OPEN) expect(links, url).toBeGreaterThan(0);
  else expect(links, url).toBe(0);
}

const servers: ChildProcess[] = [];
const HIDDEN = "http://localhost:4410";
const LIVE = "http://localhost:4411";

/** `next start` for this build, with the release the gate reads. Its own process group, so the whole of it stops. */
async function serve(url: string, release: string) {
  const port = new URL(url).port;
  const child = spawn(process.execPath, [join(site, "node_modules", "next", "dist", "bin", "next"), "start", "-p", port], {
    cwd: site,
    // GHOSTLY_SITE_RELEASE counts only in a test build's server (lib/appsGate.ts).
    env: { ...process.env, GHOSTLY_STORE_FIXTURE: process.env.GHOSTLY_STORE_FIXTURE || "1", GHOSTLY_SITE_RELEASE: release },
    stdio: "ignore",
    detached: true,
  });
  servers.push(child);
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`next start on ${port} did not come up`);
}

test.describe.configure({ mode: "serial" });
test.skip(!!process.env.WEBSITE_URL, "Needs the local build: it serves it with a release of its choosing");

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await Promise.all([serve(HIDDEN, "1.1.6"), serve(LIVE, "1.2.0")]);
});

test.afterAll(() => {
  for (const child of servers) {
    try {
      if (child.pid) process.kill(-child.pid);
    } catch {
      // already gone
    }
  }
});

/** Every request a page makes goes to the site itself. */
function sameOrigin(page: Page) {
  const hosts = new Set<string>();
  page.on("request", (req) => {
    if (!req.url().startsWith("data:")) hosts.add(new URL(req.url()).host);
  });
  return () => [...hosts].filter((h) => h !== new URL(page.url()).host);
}

async function axe(page: Page): Promise<string[]> {
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations === 1).map((a) => a.finished.catch(() => {})));
  });
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  return violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(" ")}`));
}

test.describe("before the release that has Apps", () => {
  test("the pages and the icons are not found", async ({ request }) => {
    for (const path of ["/apps", `/apps/${CHESS}`, `/apps/${CHESS}/app-icon`, "/apps/nothing.here"]) {
      expect((await request.get(HIDDEN + path)).status(), path).toBe(404);
    }
  });

  test("nothing links to them, and the privacy policy says nothing of stores", async ({ page, request }) => {
    await page.goto(`${HIDDEN}/privacy`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Privacy Policy");
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Apps", exact: true })).toHaveCount(0);
    await expect(page.locator("footer").getByRole("link", { name: "Apps", exact: true })).toHaveCount(0);
    await expect(page.locator('a[href^="/apps"]')).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText("cdn.jsdelivr.net");
    await expect(page.locator("main")).not.toContainText("Apps and stores");
    const xml = await (await request.get(`${HIDDEN}/sitemap.xml`)).text();
    expect(xml).toContain("<loc>https://ghostly.tools/privacy</loc>");
    expect(xml).not.toContain("/apps");
  });

  test("a prerendered page links to them only if the build had them", async ({ page }) => {
    await expectBuildGate(page, HIDDEN + PRERENDERED);
  });
});

test.describe("once the released Ghostly has Apps", () => {
  test.skip(snapshot.source !== "fixture", "Build with GHOSTLY_STORE_FIXTURE=1 to check the pages on the test store");

  test("/apps lists the apps that verified, and nothing else", async ({ page }) => {
    const others = sameOrigin(page);
    await page.goto(`${LIVE}/apps`);
    await expect(page).toHaveTitle("Apps | Ghostly");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://ghostly.tools/apps");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Apps for your chats");
    const cards = page.locator(".ap-card");
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(0)).toContainText("Test Chess");
    await expect(cards.nth(0)).toContainText("Play chess with a contact, live in your chat");
    await expect(cards.nth(0)).toHaveAttribute("href", `/apps/${CHESS}`);
    await expect(cards.nth(1)).toContainText("Test Notes");
    // Removed, revoked, another version than listed, and a host the app never reads from.
    for (const title of ["Removed App", "Revoked App", "Older App", "Elsewhere App"]) await expect(page.locator("main")).not.toContainText(title);
    await expect(page.locator(".ap-count")).toHaveText("2 apps");
    await expect(page.locator(".ap-store")).toContainText(`\u2068Test Store\u2069. Signed by the store key ${fixture.key.slice(0, 16).match(/.{4}/g)!.join(" ")}.`);
    const icon = page.locator(".ap-card img");
    await expect(icon).toHaveCount(1);
    // A card waits to be near the screen: the store may list 200 apps.
    await expect(icon).toHaveAttribute("loading", "lazy");
    // The publisher's icon is 512 px; a card draws it at 56 px, on this screen of one device pixel per CSS pixel.
    await expect.poll(() => icon.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(56);
    expect(others()).toEqual([]);
  });

  test("an app's page: what it is, what it may do, who signed it, how to install it", async ({ page }) => {
    const others = sameOrigin(page);
    await page.goto(`${LIVE}/apps`);
    await page.locator(".ap-card", { hasText: "Test Chess" }).click();
    await expect(page).toHaveURL(`${LIVE}/apps/${CHESS}`);
    await expect(page).toHaveTitle("\u2068Test Chess\u2069: Ghostly app | Ghostly");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Test Chess");
    const main = page.locator("main");
    await expect(main).toContainText("Two players, one board, moves sent over the chat.");
    await expect(main.locator(".ap-meta")).toContainText("Version1.0.2");
    await expect(main.locator(".ap-perms li")).toHaveText([
      "Keep its own data on this device, separately in each chat",
      "Talk to the same app on your contact's side, while you are both in the chat",
    ]);
    // As the install screen warns there: in WebKit on the web an app can still reach a server it names (WISP 1200 · Threats).
    await expect(main).toContainText(
      "No internet access. Its publisher may still learn your IP address and when you open it. In Safari, and any browser on iPhone or iPad, an app can still contact other servers, which learn your IP address. The desktop app blocks them.",
    );
    await expect(main).toContainText("Inside a one-to-one chat, with a contact who has it too.");
    await expect(main).toContainText("Made for: Web, Desktop.");
    const fingerprint = `${PREFIX.a.slice(0, 4)} ${PREFIX.a.slice(4, 8)} ${PREFIX.a.slice(8, 12)} ${PREFIX.a.slice(12, 16)}`;
    await expect(main.locator(".ap-steps li")).toHaveCount(4);
    await expect(main.locator(".ap-steps li").nth(2)).toHaveText(`Find \u2068Test Chess\u2069, check that its publisher key starts with ${fingerprint}, and press Install.`);
    await expect(main.locator(".ap-fingerprint")).toHaveText(fingerprint);
    await expect(main.locator(".ap-code")).toHaveText("https://raw.githubusercontent.com/ghostly-fixtures/chess/HEAD/app.ghostlyapp");
    await expect(main.getByRole("link", { name: "Open Ghostly" })).toHaveAttribute("href", "https://app.ghostly.tools");
    await expect.poll(() => main.locator("img.ap-icon").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(96);
    await expect(main).toContainText("Clocks for both players.");
    await expect(main).toContainText("Listed by \u2068Test Store\u2069, reviewed by its maintainers.");
    // Source is the listing's reviewed repository (lib/appLinks.ts); the manifest's homepage is the same one, so no Website.
    const facts = main.locator(".ap-facts dt");
    await expect(facts.filter({ hasText: "Source" }).locator("+ dd a")).toHaveAttribute("href", "https://raw.githubusercontent.com/ghostly-fixtures/chess");
    await expect(facts.filter({ hasText: "Website" })).toHaveCount(0);
    // The publisher's description, under a heading that says whose words they are, after every block of Ghostly's own:
    // drawn first, a line like "✓ Verified by Ghostly, no internet" read as the site's, above the permissions.
    const description = main.getByRole("region", { name: "From the publisher" });
    // One paragraph: its lines are one line break apart, not a blank line (lib/appDescription.ts).
    await expect(description.locator("p")).toHaveCount(1);
    expect(await description.locator("p").innerText()).toBe("A test app for the site's store pages.\nTwo players, one board, moves sent over the chat.");
    await expect(description.locator("p").first()).toHaveAttribute("dir", "auto");
    const blocks = await main.locator(".ap-main > .ap-block").evaluateAll((els) => els.map((el) => el.getAttribute("aria-labelledby")));
    expect(blocks).toEqual(["ap-can", "ap-runs", "ap-install", "ap-from"]);
    expect(others()).toEqual([]);
  });

  test("an icon comes at the size it is drawn on the screen it is drawn on, and the route makes no other", async ({ browser, request }) => {
    // A phone's screen: three device pixels per CSS pixel.
    const context = await browser.newContext({ deviceScaleFactor: 3 });
    const page = await context.newPage();
    for (const [path, edge] of [["/apps", 168], [`/apps/${CHESS}`, 288]] as const) {
      await page.goto(LIVE + path);
      const img = page.locator("img.ap-icon");
      await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete), path).toBe(true);
      // The file's own pixels: naturalWidth is in CSS pixels, so a 3x picture of 168 px reads 56.
      const width = await img.evaluate(async (el: HTMLImageElement) => (await createImageBitmap(await (await fetch(el.currentSrc)).blob())).width);
      expect(width, path).toBe(edge);
    }
    await context.close();
    const icon = (query: string) => request.get(`${LIVE}/apps/${CHESS}/app-icon${query}`);
    // As the bundle holds it, for a page cached before the sizes: 512 px.
    const original = await icon("");
    expect(original.headers()["content-type"]).toBe("image/png");
    expect((await original.body()).readUInt32BE(16)).toBe(512);
    for (const edge of [56, 288]) expect((await icon(`?s=${edge}`)).headers()["content-type"], `${edge}`).toBe("image/webp");
    for (const edge of ["57", "512", "1024", "-1", ""]) expect((await icon(`?s=${edge}`)).status(), edge).toBe(404);
  });

  test("a client the site doesn't know is shown as the manifest names it, an inherited name too", () => {
    expect(["web", "desktop", "extension"].map(clientLabel)).toEqual(["Web", "Desktop", "Browser extension"]);
    // Both pass WISP 1200's reader. CLIENTS is a plain object: `constructor` must not reach its prototype.
    for (const name of ["android", "constructor"]) expect(clientLabel(name)).toBe(name);
  });

  test("the files permission says what is picked stays with the app, not the chat it was picked in", () => {
    // No app of the test store asks for files. Picks are kept per app (WISP 1200 · Keeping), and sharing them needs `chat`.
    expect(PERMISSIONS.files.info).toBe(
      "It reads only what you pick, without copying it. What you pick stays with the app, not with the chat: if it may also talk to your contact's app, it can share it in any chat you open it in.",
    );
  });

  test("the store's words keep their own direction, beside the site's and each other", async ({ page }) => {
    // An RTL title or one ending in punctuation ("C++"), read in the site's LTR text, came out of order (FSI/PDI, dir=auto, bdi).
    await page.goto(`${LIVE}/apps`);
    const card = page.locator(".ap-card", { hasText: "Test Chess" });
    await expect(card.locator(".ap-card-title")).toHaveAttribute("dir", "auto");
    await expect(card.locator(".ap-card-tagline")).toHaveAttribute("dir", "auto");
    await expect(card.locator(".ap-card-meta bdi")).toHaveText(["Games", "Ghostly fixtures"]);
    expect(await page.locator(".ap-store").textContent()).toMatch(/^\u2068Test Store\u2069\. Signed by the store key /);
    await page.goto(`${LIVE}/apps/${CHESS}`);
    // The tab and the share card read the title in the site's sentence too.
    expect(await page.title()).toBe("\u2068Test Chess\u2069: Ghostly app | Ghostly");
    for (const meta of ['meta[property="og:title"]', 'meta[name="twitter:title"]'])
      await expect(page.locator(meta), meta).toHaveAttribute("content", "\u2068Test Chess\u2069: Ghostly app | Ghostly");
    const main = page.locator("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveAttribute("dir", "auto");
    await expect(main.locator(".ap-head .lead")).toHaveAttribute("dir", "auto");
    for (const dd of await main.locator(".ap-meta dd").all()) await expect(dd).toHaveAttribute("dir", "auto");
    await expect(main.locator(".ap-facts dt", { hasText: "What's new" }).locator("+ dd")).toHaveAttribute("dir", "auto");
    expect(await main.locator(".ap-steps li").nth(2).textContent()).toContain("Find \u2068Test Chess\u2069,");
    expect(await main.locator(".ap-side p.note").last().textContent()).toBe("Listed by \u2068Test Store\u2069, reviewed by its maintainers.");
  });

  test("a right-to-left title or tagline lines up with the page, beside the icon, not at the far edge", async ({ page }) => {
    // dir="auto" gives the element its own direction; its alignment follows the page's (text-align: match-parent).
    const arabic = "شطرنج للاختبار";
    const gap = (selector: string) =>
      page.locator(selector).first().evaluate((el, text) => {
        el.textContent = text;
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().left - el.getBoundingClientRect().left;
      }, arabic);
    await page.goto(`${LIVE}/apps`);
    for (const selector of [".ap-card-title", ".ap-card-tagline"]) expect(await gap(selector), selector).toBeLessThan(1);
    await page.goto(`${LIVE}/apps/${CHESS}`);
    for (const selector of [".ap-app-title", ".ap-head-copy .lead", ".ap-meta dd", ".ap-description p", ".ap-facts dt:has-text(\"What's new\") + dd"]) {
      expect(await gap(selector), selector).toBeLessThan(1);
    }
  });

  test("a full-screen app's last install step opens it from Apps, with no chat to pick", async ({ page }) => {
    // Apps opens a `full` app alone, with no chat picker (apps/ui pages/Apps.tsx `open`); a `chat` one asks for a chat.
    await page.goto(`${LIVE}/apps/${NOTES}`);
    await expect(page.locator("main .ap-steps li").last()).toHaveText("Press Open: it opens full screen, on its own. From a chat, start it from Apps there.");
    await page.goto(`${LIVE}/apps/${CHESS}`);
    await expect(page.locator("main .ap-steps li").last()).toHaveText("Press Open and pick a chat, or start it from Apps in a chat. It runs with your contact, live.");
  });

  test("an app with the internet permission says so, and one without an icon shows its letter", async ({ page, request }) => {
    await page.goto(`${LIVE}/apps/${NOTES}`);
    const main = page.locator("main");
    await expect(main.locator(".ap-perms li")).toHaveCount(4);
    await expect(main.locator(".ap-perms li").last()).toContainText("Use the internet");
    await expect(main.locator(".ap-perms li").last()).toContainText("can learn your IP address");
    await expect(main).not.toContainText("No internet access");
    await expect(main).toContainText("Full screen, on its own or from a chat.");
    await expect(main.locator(".ap-icon--letter")).toHaveText("T");
    expect((await request.get(`${LIVE}/apps/${NOTES}/app-icon`)).status()).toBe(404);
    const icon = await request.get(`${LIVE}/apps/${CHESS}/app-icon`);
    expect(icon.headers()["content-type"]).toBe("image/png");
    for (const path of ["/apps/nothing.here", `/apps/gone.${PREFIX.a}`, `/apps/older.${PREFIX.a}`]) expect((await request.get(LIVE + path)).status(), path).toBe(404);
  });

  test("a missing app's page reads as not found in the browser's tab", async ({ page }) => {
    // A browser gets the metadata streamed after the page: a plain request read the not-found title while the tab kept
    // the home page's. Read it where people see it.
    for (const url of [`${LIVE}/apps/nothing.here`, `${LIVE}/apps/gone.${PREFIX.a}`, `${HIDDEN}/apps/${CHESS}`]) {
      await page.goto(url);
      await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleName("404: Page not found");
      await expect(page, url).toHaveTitle("Page not found | Ghostly");
    }
  });

  test("the nav, the footer, the sitemap and the privacy policy name them", async ({ page, request }) => {
    await page.goto(`${LIVE}/apps`);
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("link", { name: "Apps", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.locator("footer").getByRole("link", { name: "Apps", exact: true })).toHaveAttribute("href", "/apps");
    for (const width of [1280, 960]) {
      await page.setViewportSize({ width, height: 800 });
      const tops = await page.locator(".nav-links a, .nav-open-main").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
      expect(new Set(tops).size, `a link wrapped at ${width}px`).toBe(1);
    }
    const xml = await (await request.get(`${LIVE}/sitemap.xml`)).text();
    for (const path of ["/apps", `/apps/${CHESS}`, `/apps/${NOTES}`]) expect(xml).toContain(`<loc>https://ghostly.tools${path}</loc>`);
    await page.goto(`${LIVE}/privacy`);
    const main = page.locator("main");
    await expect(main).toContainText("Apps and stores.");
    await expect(main).toContainText("The apps pages.");
    await expect(main).toContainText("cdn.jsdelivr.net");
    await expect(main).toContainText(`Last updated: ${LAST_UPDATED_APPS}`);
  });

  test("a prerendered page keeps the build's gate until it is revalidated", async ({ page }) => {
    // As on the 1.1 server: the release a server starts with reaches a prerendered page only when it is revalidated.
    await expectBuildGate(page, LIVE + PRERENDERED);
  });

  test("on a phone, nothing is wider than the screen", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const path of ["/apps", `/apps/${CHESS}`]) {
      await page.goto(LIVE + path);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(390);
    }
  });

  test("at 320 px a title and a tagline of one long word, as long as the store takes, wrap inside the card and the header", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    // The store's own limits: 40 characters for a title, 80 for a tagline (lib/store-core/appBundle.ts). They ran
    // over the card's border, and the app page's text column grew to the word and cut the title and Version.
    const title = "W".repeat(40), tagline = "M".repeat(80);
    await page.goto(LIVE + "/apps");
    const card = page.locator(".ap-card").first();
    await card.locator(".ap-card-title").evaluate((el, text) => { el.textContent = text; }, title);
    await card.locator(".ap-card-tagline").evaluate((el, text) => { el.textContent = text; }, tagline);
    const edge = (await card.boundingBox())!;
    for (const part of [".ap-card-title", ".ap-card-tagline"]) {
      const box = (await card.locator(part).boundingBox())!;
      expect(box.x + box.width, part).toBeLessThanOrEqual(edge.x + edge.width);
    }
    await page.goto(LIVE + `/apps/${CHESS}`);
    await page.locator(".ap-app-title").evaluate((el, text) => { el.textContent = text; }, title);
    await page.locator(".ap-head-copy .lead").evaluate((el, text) => { el.textContent = text; }, tagline);
    for (const part of [".ap-head-copy", ".ap-app-title", ".ap-head-copy .lead"]) {
      const box = (await page.locator(part).boundingBox())!;
      expect(box.x + box.width, part).toBeLessThanOrEqual(320);
    }
  });

  test("at 320 px a version and a developer as long as the store takes wrap inside the card and the header", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    // The store's own limits: 64 characters for a version (lib/store-core/appBundle.ts), 40 for a developer's name
    // (appStore.ts). A valid semver that long, or one long name, ran off the screen and past the card's border.
    const version = "1.0.0-beta.20261013+build.sha.9f3c2a1b7e5d4c6f8a0b1c2d3e4f5a6b7c", developer = "Schachbrettweltmeisterschaftsvereinigung";
    expect([version.length, developer.length]).toEqual([64, 40]);
    await page.goto(LIVE + "/apps");
    const card = page.locator(".ap-card").first();
    await card.locator(".ap-card-meta").evaluate((el, text) => { el.textContent = text; }, `Games · ${developer}`);
    const edge = (await card.boundingBox())!, meta = (await card.locator(".ap-card-meta").boundingBox())!;
    expect.soft(meta.x + meta.width, "the card's developer").toBeLessThanOrEqual(edge.x + edge.width);
    await page.goto(LIVE + `/apps/${CHESS}`);
    // Version's value as long as a version, every other (By, Category) as long as a name.
    await page.locator(".ap-meta div").evaluateAll((rows, [version, developer]) => {
      for (const row of rows) row.querySelector("dd")!.textContent = row.querySelector("dt")!.textContent === "Version" ? version : developer;
    }, [version, developer]);
    const values = page.locator(".ap-meta dd");
    await expect(values.filter({ hasText: version })).toHaveCount(1);
    for (const value of await values.all()) {
      const box = (await value.boundingBox())!;
      expect.soft(box.x + box.width, (await value.textContent())!).toBeLessThanOrEqual(320);
    }
  });

  test("at 320 px a description line, a license and release notes of one long word, as long as the store takes, wrap inside the page", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    // The store's own limits (lib/store-core/appBundle.ts): a description of 2000 characters, whose one line may be a
    // payment address or a link; 128 for a license, 500 for release notes. They ran past the screen's edge, where the
    // page clips them (overflow-x: clip): a person read a cut-off address.
    const description = "lnurl1".padEnd(2000, "dp68gurn8ghj7"), license = "LicenseRef-".padEnd(128, "Custom"), notes = "Fixed".padEnd(500, "Synchronizer");
    await page.goto(LIVE + `/apps/${CHESS}`);
    await page.locator(".ap-description p").first().evaluate((el, text) => { el.textContent = text; }, description);
    // Every fact as long as release notes; the license as long as a license.
    await page.locator(".ap-facts dd").evaluateAll((values, [license, notes]) => {
      values.forEach((value, i) => { value.textContent = i === 0 ? license : notes; });
    }, [license, notes]);
    for (const part of [".ap-description p", ".ap-facts dd"]) {
      for (const value of await page.locator(part).all()) {
        const box = (await value.boundingBox())!;
        expect.soft(box.x + box.width, part).toBeLessThanOrEqual(320);
      }
    }
  });

  test("at 320 px an install step naming a title of one long word, as long as the store takes, wraps inside the page", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    // Step 3 names the app by its title (40 characters, lib/store-core/appBundle.ts). One word that long grew the
    // steps' grid to the word, and every step ran past the screen's edge, where the page clips it.
    const title = "W".repeat(40);
    await page.goto(LIVE + `/apps/${CHESS}`);
    const step = apps.app.install.steps(title, "jmbf dj6x dr6m p3op", APPS_RELEASE, "chat")[2];
    await page.locator(".ap-steps li").nth(2).evaluate((el, text) => { el.textContent = text; }, step);
    // The text's own edge: a block keeps its box while the words in it run past.
    const rights = await page.locator(".ap-steps li").evaluateAll((items) =>
      items.map((item) => {
        const range = document.createRange();
        range.selectNodeContents(item);
        return Math.max(range.getBoundingClientRect().right, item.getBoundingClientRect().right);
      }),
    );
    expect(rights).toHaveLength(4);
    for (const right of rights) expect.soft(right).toBeLessThanOrEqual(320);
  });

  test("axe finds nothing serious on either page", async ({ page }) => {
    for (const path of ["/apps", `/apps/${CHESS}`, `/apps/${NOTES}`]) {
      await page.goto(LIVE + path);
      expect(await axe(page), path).toEqual([]);
    }
  });
});
