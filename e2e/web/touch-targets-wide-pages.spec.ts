import { expect, test } from "../support/fixtures";
import { smallTargets } from "../support/touchTargets";

/**
 * A touch screen 768 px or wider: a phone on its side, a tablet on its side and upright. Settings' and the pages' own
 * controls grew to a thumb's 44 px only under `max-md` (a screen under 768 px), so here the theme colours and a sound's
 * ▶ took taps on 32 px, a row's ⓘ on 41 and the page headers' New and Add were 36 px tall.
 */
const PAGES = [
  { route: "#/settings/appearance", controls: ["[data-testid^=settings-theme-]", "[data-testid=row-info]", "[data-testid^=settings-cues-][data-testid$=-preview]"] },
  { route: "#/profile", controls: ["[data-testid^=profile-theme-]", "[data-testid=row-info]"] },
  { route: "#/wallet", controls: ["[data-testid=wallet-add]"] },
  { route: "#/identities", controls: ["[data-testid=identities-new]"] },
  { route: "#/apps", controls: ["[data-testid=apps-add]"] },
];

for (const screen of [{ name: "a phone on its side", width: 874, height: 402 }, { name: "a tablet on its side", width: 1024, height: 768 }, { name: "a tablet upright", width: 820, height: 1180 }]) {
  test(`on ${screen.name} Settings' theme colours, sound previews and ⓘ, and the pages' New and Add are 44 px targets`, { tag: ["@feature:app.mobile-layout", "@feature:settings.sections", "@feature:app.theme", "@feature:apps.page", "@feature:proofs.page"] }, async ({ peer }, testInfo) => {
    test.setTimeout(2 * 60_000);
    const { page } = await peer(`wide-touch-pages-${screen.width}`, { mobile: true, viewport: { width: screen.width, height: screen.height } });
    const small = new Set<string>();
    for (const { route, controls } of PAGES) {
      await page.goto(`/${route}`);
      for (const selector of controls) {
        const all = page.locator(selector);
        await expect(all.first()).toBeVisible();
        // One at a time in the middle of the screen, where nothing else (a header, the tab bar) is drawn over it: the
        // others on screen may sit under the header or at the screen's edge.
        for (let i = 0; i < await all.count(); i++) {
          await all.nth(i).evaluate((element) => { element.scrollIntoView({ block: "center" }); element.setAttribute("data-measured", ""); });
          for (const target of await smallTargets(page, 44, "[data-measured]")) small.add(`${route}: ${target.name} ${target.width}×${target.height} (${target.stops})`);
          await all.nth(i).evaluate((element) => element.removeAttribute("data-measured"));
        }
      }
      await page.screenshot({ path: testInfo.outputPath(`${route.replace(/\W+/g, "-")}.png`) });
    }
    expect([...small], `Settings' and the pages' controls under 44 × 44 px on ${screen.name}`).toEqual([]);
  });
}
